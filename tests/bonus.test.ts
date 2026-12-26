import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { startTestServer } from "./helpers.js";
import { config } from "../src/config.js";
import { setWeatherFetcher } from "../src/services/weather.js";
import { moodFor } from "../src/services/suggestions.js";

let t: Awaited<ReturnType<typeof startTestServer>>;
before(async () => { t = await startTestServer(); });
after(async () => { await t.close(); });

describe("weather-aware suggestions", () => {
  it("picks comfort food in rain and light food in heat", () => {
    const noon = new Date("2026-12-22T07:00:00Z"); // 12:30 IST
    assert.equal(moodFor({ city: "Pune", temperature_c: 24, condition: "rain", is_raining: true, summary: "" }, noon).key, "something hot and comforting");
    assert.equal(moodFor({ city: "Pune", temperature_c: 38, condition: "clear", is_raining: false, summary: "" }, noon).key, "something light and cool");
    assert.equal(moodFor(null, noon).key, "lunch"); // no weather → time of day only
  });

  it("suggests safe dishes using live weather, and works when weather is down", async () => {
    const tok = await t.evalToken({ diet: "veg", allergens: ["peanut"], city: "Mumbai", budget: 500 });
    config.weatherEnabled = true;
    setWeatherFetcher(async () => ({ temperature_2m: 27, weather_code: 63, precipitation: 2.1 })); // moderate rain
    const rainy = (await t.call("GET", "/api/suggestions", undefined, tok)).body;
    assert.equal(rainy.weather.is_raining, true);
    assert.match(rainy.reason, /raining/);
    assert.ok(rainy.dishes.length > 0);
    for (const d of rainy.dishes) assert.ok(d.veg_type === "veg" && !d.allergens.includes("peanut"));

    setWeatherFetcher(async () => { throw new Error("offline"); });
    const offline = (await t.call("GET", "/api/suggestions", undefined, tok)).body;
    assert.equal(offline.weather, null);
    assert.ok(offline.mood);
    config.weatherEnabled = false;
  });
});

describe("group orders", () => {
  async function user(profile: Record<string, unknown>) {
    const token = await t.evalToken({ budget: 500, city: "Bengaluru", allergens: [], ...profile });
    return { token, call: (m: string, p: string, b?: unknown) => t.call(m, p, b, token) };
  }

  it("friends join by code; each item is checked against its own member; only the host places", async () => {
    const host = await user({ diet: "veg", allergens: ["peanut"] });
    const friend = await user({ diet: "nonveg" });
    const stranger = await user({ diet: "nonveg" });

    const g = (await host.call("POST", "/api/groups")).body.group;
    assert.match(g.share_url, /\?join=/);
    assert.equal((await friend.call("POST", "/api/groups/join", { code: g.share_code })).status, 200);

    // Strangers can't see it
    assert.equal((await stranger.call("GET", `/api/groups/${g.group_id}`)).status, 404);

    // Host adds a safe veg dish from R001
    const menu = (await host.call("GET", "/api/restaurants/R001/menu")).body.dishes;
    const safe = menu.find((d: any) => d.safe_for_you);
    await host.call("POST", "/api/cart/items", { dish_id: safe.dish_id });
    assert.equal((await host.call("POST", `/api/groups/${g.group_id}/contribute`)).status, 200);
    assert.equal((await host.call("GET", "/api/cart")).body.empty, true, "host cart moved into the group");

    // Friend (no restrictions) adds a non-veg dish with peanut: fine for THEM, even though the host is veg + peanut-allergic
    const friendMenu = (await friend.call("GET", "/api/restaurants/R001/menu")).body.dishes;
    const meaty = friendMenu.find((d: any) => d.veg_type === "nonveg");
    await friend.call("POST", "/api/cart/items", { dish_id: meaty.dish_id });
    const after = (await friend.call("POST", `/api/groups/${g.group_id}/contribute`)).body.group;
    assert.equal(after.members.length, 2);
    assert.equal(after.item_count, 2);

    // Friend from a different restaurant is refused
    const elsewhere = (await friend.call("GET", "/api/restaurants?limit=20")).body.results.find((r: any) => r.restaurant_id !== "R001");
    const other = elsewhere.matching_dishes[0];
    await friend.call("POST", "/api/cart/items", { dish_id: other.dish_id });
    assert.equal((await friend.call("POST", `/api/groups/${g.group_id}/contribute`)).body.error.code, "WRONG_RESTAURANT");
    await friend.call("DELETE", "/api/cart");

    // Only the host can preview / place
    assert.equal((await friend.call("POST", `/api/groups/${g.group_id}/preview`)).body.error.code, "HOST_ONLY");
    const p = (await host.call("POST", `/api/groups/${g.group_id}/preview`)).body;
    assert.match(p.confirmation_id, /^cnf_/);
    assert.equal(p.items.length, 2);

    // A group confirmation id can't be used through the normal place_order path
    assert.equal((await host.call("POST", "/api/orders", { confirmation_id: p.confirmation_id })).body.error.code, "INVALID_CONFIRMATION");

    // Someone changes the group after the preview → stale
    await friend.call("POST", "/api/cart/items", { dish_id: meaty.dish_id, quantity: 2 });
    await friend.call("POST", `/api/groups/${g.group_id}/contribute`);
    assert.equal((await host.call("POST", `/api/groups/${g.group_id}/place`, { confirmation_id: p.confirmation_id })).body.error.code, "CART_CHANGED");

    const p2 = (await host.call("POST", `/api/groups/${g.group_id}/preview`)).body;
    const placed = await host.call("POST", `/api/groups/${g.group_id}/place`, { confirmation_id: p2.confirmation_id });
    assert.equal(placed.status, 201);
    assert.equal(placed.body.status, "PLACED");
    const done = (await friend.call("GET", `/api/groups/${g.group_id}`)).body.group;
    assert.equal(done.status, "PLACED");
    assert.equal((await friend.call("POST", `/api/groups/${g.group_id}/contribute`)).body.error.code, "GROUP_CLOSED");
  });

  it("a member can't sneak in a dish unsafe for themselves, and big group orders need a second confirmation", async () => {
    const host = await user({ diet: "nonveg" });
    const vegFriend = await user({ diet: "veg" });
    const g = (await host.call("POST", "/api/groups")).body.group;
    await vegFriend.call("POST", "/api/groups/join", { code: g.share_code });
    // Veg friend can't even put meat in their cart (add_to_cart guardrail), so nothing unsafe reaches the group
    const meat = (await vegFriend.call("GET", "/api/restaurants/R001/menu")).body.dishes.find((d: any) => d.veg_type === "nonveg");
    assert.equal((await vegFriend.call("POST", "/api/cart/items", { dish_id: meat.dish_id })).body.error.code, "GUARDRAIL_BLOCKED");

    await host.call("POST", "/api/cart/items", { dish_id: "D0001", quantity: 10 });
    await host.call("POST", `/api/groups/${g.group_id}/contribute`);
    const p = (await host.call("POST", `/api/groups/${g.group_id}/preview`)).body;
    assert.equal(p.high_value, true);
    assert.equal((await host.call("POST", `/api/groups/${g.group_id}/place`, { confirmation_id: p.confirmation_id })).body.error.code, "HIGH_VALUE_NEEDS_ACK");
    assert.equal((await host.call("POST", `/api/groups/${g.group_id}/place`, { confirmation_id: p.confirmation_id, acknowledge_high_value: true })).status, 201);
  });

  it("joining needs the same city, and members can leave", async () => {
    const host = await user({ diet: "veg" });
    const far = await user({ diet: "veg", city: "Delhi" });
    const near = await user({ diet: "veg" });
    const g = (await host.call("POST", "/api/groups")).body.group;
    assert.equal((await far.call("POST", "/api/groups/join", { code: g.share_code })).body.error.code, "OUT_OF_AREA");
    assert.equal((await near.call("POST", "/api/groups/join", { code: "NOPE00" })).status, 404);
    await near.call("POST", "/api/groups/join", { code: g.share_code });
    assert.equal((await near.call("POST", `/api/groups/${g.group_id}/leave`)).body.left, true);
    assert.equal((await host.call("POST", `/api/groups/${g.group_id}/leave`)).body.error.code, "HOST_CANNOT_LEAVE");
  });
});
