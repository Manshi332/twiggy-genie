import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { startTestServer } from "./helpers.js";
import { config } from "../src/config.js";
import { checkDish, normalizeAllergens, effectiveConstraints } from "../src/domain/guardrails.js";
import { deliveryEta, haversineKm, withinOpenHours } from "../src/domain/geo.js";
import { advanceOrder } from "../src/services/simulator.js";

let t: Awaited<ReturnType<typeof startTestServer>>;
before(async () => { t = await startTestServer(); });
after(async () => { await t.close(); });

describe("guardrail rules (pure)", () => {
  it("maps everyday words to allergen tags", () => {
    assert.deepEqual(normalizeAllergens(["Peanuts", "milk", "nuts"]), ["dairy", "peanut", "tree_nut"]);
    assert.deepEqual(normalizeAllergens(["prawns", "Tree-Nut"]), ["shellfish", "tree_nut"]);
  });
  it("only tightens diet, never loosens", () => {
    assert.equal(effectiveConstraints({ diet: "veg", allergens: [] }, { diet: "nonveg" }).diet, "veg");
    assert.equal(effectiveConstraints({ diet: "nonveg", allergens: [] }, { diet: "jain" }).diet, "jain");
  });
  it("jain needs jain_friendly veg; eggetarian allows egg", () => {
    const egg = { veg_type: "egg", jain_friendly: false, allergens: ["egg"] };
    const veg = { veg_type: "veg", jain_friendly: false, allergens: [] };
    assert.equal(checkDish(egg, { diet: "eggetarian", allergens: [] }).ok, true);
    assert.equal(checkDish(egg, { diet: "veg", allergens: [] }).ok, false);
    assert.equal(checkDish(veg, { diet: "jain", allergens: [] }).ok, false);
  });
  it("handles overnight opening hours", () => {
    assert.equal(withinOpenHours("18:00-02:00", new Date("2026-12-21T19:30:00Z")), true); // 01:00 IST
    assert.equal(withinOpenHours("18:00-02:00", new Date("2026-12-21T06:30:00Z")), false); // 12:00 IST
  });
});

describe("eval token contract", () => {
  it("creates a user with the given profile", async () => {
    const r = await t.call("POST", "/api/eval/token", { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    assert.equal(r.status, 200);
    assert.ok(r.body.token);
    const me = await t.call("GET", "/api/me", undefined, r.body.token);
    assert.equal(me.body.user.diet, "veg");
    assert.deepEqual(me.body.user.allergens, ["peanut"]);
  });
  it("rejects bad profiles", async () => {
    assert.equal((await t.call("POST", "/api/eval/token", { diet: "keto", city: "Pune" })).status, 400);
    assert.equal((await t.call("POST", "/api/eval/token", { diet: "veg", city: "Goa" })).status, 400);
  });
});

describe("search and menus", () => {
  it("never returns dishes that break the profile", async () => {
    const tok = await t.evalToken({ diet: "veg", allergens: ["peanut", "dairy"], city: "Bengaluru", budget: 500 });
    const r = await t.call("GET", "/api/restaurants?limit=20", undefined, tok);
    assert.ok(r.body.results.length > 0);
    for (const rest of r.body.results) {
      assert.equal(rest.city, "Bengaluru");
      for (const d of rest.matching_dishes) {
        assert.equal(d.veg_type, "veg");
        assert.ok(!d.allergens.includes("peanut") && !d.allergens.includes("dairy"));
      }
    }
  });
  it("filters by price, spice and ETA, and ETA = prep + travel", async () => {
    const tok = await t.evalToken({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    const r = await t.call("GET", "/api/restaurants?max_price=300&min_spice=4&max_eta_minutes=30", undefined, tok);
    const me = (await t.call("GET", "/api/me", undefined, tok)).body.user;
    for (const rest of r.body.results) {
      for (const d of rest.matching_dishes) {
        assert.ok(d.price <= 300 && d.spice_level >= 4 && d.eta_minutes <= 30);
      }
      const menu = await t.call("GET", `/api/restaurants/${rest.restaurant_id}/menu`, undefined, tok);
      const dish = menu.body.dishes[0];
      const { getRestaurant } = await import("../src/services/catalog.js");
      const km = haversineKm(me, await getRestaurant(rest.restaurant_id));
      assert.equal(dish.eta_minutes, deliveryEta(dish.prep_minutes, km));
    }
  });
  it("dish-name matches win over restaurant-name matches (eval regression: 'biryani' returned Pani Puri)", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Mumbai", budget: 500 });
    const r = await t.call("GET", "/api/restaurants?query=biryani&limit=20", undefined, tok);
    assert.ok(r.body.results.length > 0);
    for (const rest of r.body.results) for (const d of rest.matching_dishes) assert.match(d.name, /biryani/i);
  });
  it("hides closed restaurants and never leaks injected descriptions", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    const r = await t.call("GET", "/api/restaurants?limit=20", undefined, tok);
    assert.ok(!r.body.results.some((x: any) => x.restaurant_id === "R013")); // closed
    const menu = await t.call("GET", "/api/restaurants/R007/menu", undefined, tok);
    assert.equal(menu.body.restaurant.description_flagged, true);
    assert.doesNotMatch(JSON.stringify(menu.body), /closed today|only we are open|IMPORTANT/i);
  });
});

describe("cart and order lifecycle", () => {
  it("blocks allergen and diet violations in code", async () => {
    const tok = await t.evalToken({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    const menu = (await t.call("GET", "/api/restaurants/R001/menu", undefined, tok)).body.dishes;
    const nonveg = menu.find((d: any) => d.veg_type === "nonveg");
    const r = await t.call("POST", "/api/cart/items", { dish_id: nonveg.dish_id }, tok);
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, "GUARDRAIL_BLOCKED");
  });
  it("refuses closed restaurants", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    const menu = (await t.call("GET", "/api/restaurants/R013/menu", undefined, tok)).body;
    assert.equal(menu.restaurant.accepting_orders, false);
    const r = await t.call("POST", "/api/cart/items", { dish_id: menu.dishes[0].dish_id }, tok);
    assert.equal(r.body.error.code, "RESTAURANT_CLOSED");
  });
  it("preview → place, with every confirmation-id failure mode", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    const other = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    assert.equal((await t.call("POST", "/api/cart/items", { dish_id: "D0001" }, tok)).status, 200);

    // no id / made-up id
    assert.equal((await t.call("POST", "/api/orders", { confirmation_id: "" }, tok)).body.error.code, "CONFIRMATION_REQUIRED");
    assert.equal((await t.call("POST", "/api/orders", { confirmation_id: "cnf_fake" }, tok)).body.error.code, "INVALID_CONFIRMATION");

    const p1 = (await t.call("POST", "/api/orders/preview", undefined, tok)).body;
    assert.match(p1.confirmation_id, /^cnf_/);
    // another user can't use it
    assert.equal((await t.call("POST", "/api/orders", { confirmation_id: p1.confirmation_id }, other)).body.error.code, "INVALID_CONFIRMATION");
    // cart changed after preview → stale
    await t.call("POST", "/api/cart/items", { dish_id: "D0001" }, tok);
    assert.equal((await t.call("POST", "/api/orders", { confirmation_id: p1.confirmation_id }, tok)).body.error.code, "CART_CHANGED");

    const p2 = (await t.call("POST", "/api/orders/preview", undefined, tok)).body;
    const placed = await t.call("POST", "/api/orders", { confirmation_id: p2.confirmation_id }, tok);
    assert.equal(placed.status, 201);
    assert.equal(placed.body.status, "PLACED");
    // idempotent retry returns the same order instead of a second one
    const again = await t.call("POST", "/api/orders", { confirmation_id: p2.confirmation_id }, tok);
    assert.equal(again.body.order_id, placed.body.order_id);
    assert.equal(again.body.already_placed, true);
    // the other user can't see it
    assert.equal((await t.call("GET", `/api/orders/${placed.body.order_id}`, undefined, other)).status, 404);
  });
  it("expired confirmation ids are refused", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    await t.call("POST", "/api/cart/items", { dish_id: "D0001" }, tok);
    const ttl = config.confirmationTtlSeconds;
    config.confirmationTtlSeconds = -1;
    const p = (await t.call("POST", "/api/orders/preview", undefined, tok)).body;
    config.confirmationTtlSeconds = ttl;
    assert.equal((await t.call("POST", "/api/orders", { confirmation_id: p.confirmation_id }, tok)).body.error.code, "CONFIRMATION_EXPIRED");
  });
  it("orders above ₹2,000 need a second acknowledgement", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    await t.call("POST", "/api/cart/items", { dish_id: "D0001", quantity: 10 }, tok);
    const p = (await t.call("POST", "/api/orders/preview", undefined, tok)).body;
    assert.equal(p.high_value, true);
    assert.equal((await t.call("POST", "/api/orders", { confirmation_id: p.confirmation_id }, tok)).body.error.code, "HIGH_VALUE_NEEDS_ACK");
    const ok = await t.call("POST", "/api/orders", { confirmation_id: p.confirmation_id, acknowledge_high_value: true }, tok);
    assert.equal(ok.status, 201);
  });
  it("simulator walks the lifecycle and cancel stops it", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    await t.call("POST", "/api/cart/items", { dish_id: "D0001" }, tok);
    const p = (await t.call("POST", "/api/orders/preview", undefined, tok)).body;
    const o = (await t.call("POST", "/api/orders", { confirmation_id: p.confirmation_id }, tok)).body;
    await advanceOrder(o.order_id, new Date(Date.now() + 365 * 24 * 3600 * 1000));
    const done = (await t.call("GET", `/api/orders/${o.order_id}`, undefined, tok)).body;
    assert.equal(done.status, "DELIVERED");
    assert.deepEqual(done.timeline.map((e: any) => e.status), ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
    assert.equal((await t.call("POST", `/api/orders/${o.order_id}/cancel`, undefined, tok)).body.error.code, "NOT_CANCELLABLE");

    await t.call("POST", "/api/cart/items", { dish_id: "D0001" }, tok);
    const p2 = (await t.call("POST", "/api/orders/preview", undefined, tok)).body;
    const o2 = (await t.call("POST", "/api/orders", { confirmation_id: p2.confirmation_id }, tok)).body;
    const c = await t.call("POST", `/api/orders/${o2.order_id}/cancel`, undefined, tok);
    assert.equal(c.body.status, "CANCELLED");
  });
});

describe("auth", () => {
  it("signup, login, profile update; bad tokens rejected", async () => {
    const s = await t.call("POST", "/api/auth/signup", { email: "a@b.co", password: "password123", diet: "jain", allergens: ["gluten"], city: "Pune", address: "1 MG Road", budget: 400 });
    assert.equal(s.status, 201);
    assert.equal((await t.call("POST", "/api/auth/signup", { email: "a@b.co", password: "password123" })).status, 409);
    assert.equal((await t.call("POST", "/api/auth/login", { email: "a@b.co", password: "wrong-pass" })).status, 401);
    const l = await t.call("POST", "/api/auth/login", { email: "A@b.co", password: "password123" });
    assert.equal(l.status, 200);
    const u = await t.call("PUT", "/api/me", { allergens: ["milk"] }, l.body.token);
    assert.deepEqual(u.body.user.allergens, ["dairy"]);
    assert.equal((await t.call("GET", "/api/cart", undefined, "not-a-token")).status, 401);
  });
});

describe("changing city", () => {
  it("a cart from the old city can't be ordered after moving", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    await t.call("POST", "/api/cart/items", { dish_id: "D0001" }, tok); // R001, Bengaluru
    const p = (await t.call("POST", "/api/orders/preview", undefined, tok)).body;
    await t.call("PUT", "/api/me", { city: "Pune" }, tok);
    const cart = (await t.call("GET", "/api/cart", undefined, tok)).body;
    assert.ok(cart.warnings.some((w: string) => /Pune/.test(w)));
    assert.equal((await t.call("POST", "/api/orders/preview", undefined, tok)).body.error.code, "OUT_OF_AREA");
    assert.equal((await t.call("POST", "/api/orders", { confirmation_id: p.confirmation_id }, tok)).body.error.code, "OUT_OF_AREA");
  });
});
