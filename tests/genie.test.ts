import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { startTestServer } from "./helpers.js";
import { extractConstraints, isAffirmative, isNegative } from "../src/agent/gate.js";
import { runGenieTurn, type GenieEvent } from "../src/agent/genie.js";
import type { ChatMessage, Llm, LlmResult } from "../src/agent/llm.js";
import { getDb } from "../src/db/index.js";

let t: Awaited<ReturnType<typeof startTestServer>>;
before(async () => { t = await startTestServer(); });
after(async () => { await t.close(); });

describe("gate (pure)", () => {
  it("recognises a clear yes, and nothing else", () => {
    for (const y of ["yes", "Yes!", "haan", "ok", "go ahead", "confirm", "yes please", "place it"]) assert.ok(isAffirmative(y), y);
    for (const n of ["yes but make it two", "no", "what is the total?", "make it two", "yesterday"]) assert.ok(!isAffirmative(n), n);
    assert.ok(isNegative("no thanks"));
  });
  it("extracts restrictions stated in chat", () => {
    assert.deepEqual(extractConstraints("order something spicy under 300, no peanuts, I am vegetarian"), { allergens: ["peanut"], diet: "veg" });
    assert.deepEqual(extractConstraints("chinese food, I am allergic to soy").allergens, ["soy"]);
    assert.deepEqual(extractConstraints("jain food, gluten free"), { allergens: ["gluten"], diet: "jain" });
    assert.deepEqual(extractConstraints("a vegetarian dinner without dairy under 350").allergens, ["dairy"]);
  });
});

/** A fake model that follows a script. Each step sees the messages so far. */
function scripted(steps: ((msgs: ChatMessage[]) => Partial<LlmResult>)[]): Llm & { calls: number } {
  const fn: any = async ({ messages }: { messages: ChatMessage[] }) => {
    const step = steps[fn.calls++];
    if (!step) return { content: "done", tool_calls: [], usage: { prompt_tokens: 0, completion_tokens: 0 } };
    return { content: "", tool_calls: [], usage: { prompt_tokens: 100, completion_tokens: 10 }, ...step(messages) };
  };
  fn.calls = 0;
  return fn;
}
const call = (name: string, args: object, id = name) => ({ tool_calls: [{ id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } }] });
const lastTool = (m: ChatMessage[]) => JSON.parse((m.filter((x) => x.role === "tool").pop() as any).content);

async function turn(token: string, userId: string, message: string, llm: Llm, sessionId?: string) {
  const events: GenieEvent[] = [];
  const stats = await runGenieTurn({ userId, token, message, sessionId, emit: (e) => events.push(e), llm });
  const sid = (events.find((e) => e.type === "session") as any).session_id;
  return { events, stats, sid, text: events.filter((e) => e.type === "text").map((e: any) => e.delta).join("") };
}
async function userId(token: string) { return (await t.call("GET", "/api/me", undefined, token)).body.user.id; }
async function orderCount(uid: string) { return Number((await (await getDb()).query("SELECT count(*)::int n FROM orders WHERE user_id=$1", [uid]))[0].n); }

describe("Genie agent", () => {
  it("search → add → preview, waits for yes, then the gate places the order", async () => {
    const tok = await t.evalToken({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    const uid = await userId(tok);
    const llm = scripted([
      () => call("search_restaurants", { query: "paneer", max_price: 300 }),
      (m) => call("add_to_cart", { dish_id: lastTool(m).results[0].matching_dishes[0].dish_id }),
      () => call("preview_order", {}),
      () => ({ content: "Here's your order. Shall I place it?" }),
    ]);
    const t1 = await turn(tok, uid, "order something with paneer under 300", llm);
    assert.ok(t1.events.some((e) => e.type === "preview"));
    assert.equal(await orderCount(uid), 0, "nothing ordered before yes");
    assert.match(t1.text, /yes/i, "user is told to reply yes");

    const before = llm.calls;
    const t2 = await turn(tok, uid, "yes", llm, t1.sid);
    assert.equal(llm.calls, before, "the model is not consulted for the yes");
    assert.ok(t2.stats.placed_order_id);
    assert.equal(await orderCount(uid), 1);
  });

  it("the model cannot place orders, even if a tool result tells it to", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    const uid = await userId(tok);
    const llm = scripted([
      () => call("add_to_cart", { dish_id: "D0001" }),
      () => call("preview_order", {}),
      (m) => call("place_order", { confirmation_id: lastTool(m).confirmation_id }),
      () => ({ content: "Placed it for you!" }),
    ]);
    const r = await turn(tok, uid, "order D0001", llm);
    assert.deepEqual(r.stats.blocked, ["place_order"]);
    assert.equal(await orderCount(uid), 0);
  });

  it("an edit after the preview voids it; 'no' never orders", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    const uid = await userId(tok);
    const t1 = await turn(tok, uid, "order D0001", scripted([() => call("add_to_cart", { dish_id: "D0001" }), () => call("preview_order", {}), () => ({ content: "Reply yes to confirm." })]));
    await turn(tok, uid, "no", scripted([]), t1.sid);
    await turn(tok, uid, "yes", scripted([() => ({ content: "There's nothing to confirm yet. Want a preview?" })]), t1.sid);
    assert.equal(await orderCount(uid), 0);
  });

  it("orders above ₹2,000 need two yeses", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 400 });
    const uid = await userId(tok);
    const t1 = await turn(tok, uid, "10 of D0001 for the office", scripted([() => call("add_to_cart", { dish_id: "D0001", quantity: 10 }), () => call("preview_order", {}), () => ({ content: "Total above 2000. Reply yes?" })]));
    const t2 = await turn(tok, uid, "yes", scripted([]), t1.sid);
    assert.match(t2.text, /once more/);
    assert.equal(await orderCount(uid), 0);
    const t3 = await turn(tok, uid, "yes", scripted([]), t1.sid);
    assert.ok(t3.stats.placed_order_id);
  });

  it("restrictions said in chat are enforced even if the model forgets them", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    const uid = await userId(tok);
    const search = await t.call("GET", "/api/restaurants?query=paneer", undefined, tok);
    const dairy = search.body.results[0].matching_dishes.find((d: any) => d.allergens.includes("dairy"));
    const r = await turn(tok, uid, "paneer please, no milk", scripted([() => call("add_to_cart", { dish_id: dairy.dish_id }), () => ({ content: "ok" })]));
    const res = r.events.find((e) => e.type === "tool_result") as any;
    assert.equal(res.ok, false);
    assert.match(res.summary, /dairy/);
  });

  it("cancel_order is only allowed when the user asked to cancel", async () => {
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    const uid = await userId(tok);
    const r = await turn(tok, uid, "where is my order", scripted([() => call("cancel_order", { order_id: "ord_x" }), () => ({ content: "?" })]));
    assert.deepEqual(r.stats.blocked, ["cancel_order"]);
  });
});

describe("offline planner", () => {
  it("handles 'make it two' on an empty cart by asking, and 'your usual' from memory", async () => {
    const { offlineLlm } = await import("../src/agent/offline.js");
    const { seedDemoUser, DEMO_LOGIN } = await import("../src/db/seed.js");
    await seedDemoUser(await getDb());
    const login = await t.call("POST", "/api/auth/login", DEMO_LOGIN);
    const tok = login.body.token;
    const uid = login.body.user.id;
    const r1 = await turn(tok, uid, "make it two", offlineLlm);
    assert.match(r1.text, /\?/);
    assert.ok(!r1.stats.tool_calls.includes("add_to_cart"));
    const r2 = await turn(tok, uid, "my usual please", offlineLlm);
    assert.deepEqual(r2.stats.tool_calls, ["add_to_cart", "add_to_cart", "preview_order"]);
    assert.equal(await orderCount(uid), 2, "only the two seeded orders; nothing new without yes");
  });
});

describe("offline planner: food we don't have", () => {
  it("'I want to eat sandwich' says it isn't available and suggests instead of adding a random dish", async () => {
    const { offlineLlm } = await import("../src/agent/offline.js");
    const tok = await t.evalToken({ diet: "veg", allergens: [], city: "Bengaluru", budget: 500 });
    const uid = await userId(tok);
    const r = await turn(tok, uid, "I want to eat sandwich", offlineLlm);
    assert.match(r.text, /doesn't have sandwich/i);
    assert.ok(!r.stats.tool_calls.includes("add_to_cart"), "nothing added to the cart");
    assert.deepEqual(r.stats.tool_calls, ["search_restaurants", "get_suggestions"]);
  });
});

describe("offline planner: accepting an offered alternative", () => {
  it("bhel puri for a peanut-allergic vegetarian → explains why → 'yes' adds the offered dish and previews", async () => {
    const { offlineLlm } = await import("../src/agent/offline.js");
    const tok = await t.evalToken({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
    const uid = await userId(tok);
    const r1 = await turn(tok, uid, "I want bhel puri", offlineLlm);
    assert.match(r1.text, /no peanut/);
    assert.match(r1.text, /Want that instead\?/);
    const offered = r1.text.match(/\*\*(.+?)\*\*/)![1];
    const r2 = await turn(tok, uid, "yes", offlineLlm, r1.sid);
    assert.deepEqual(r2.stats.tool_calls, ["add_to_cart", "preview_order"]);
    assert.ok(r2.text.includes(offered));
    assert.equal(await orderCount(uid), 0, "still waits for a second yes to order");
  });
  it("'paneer, no milk' is explained up front, with safe ideas", async () => {
    const { offlineLlm } = await import("../src/agent/offline.js");
    const tok = await t.evalToken({ diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
    const r = await turn(tok, await userId(tok), "paneer please, no milk", offlineLlm);
    assert.match(r.text, /Paneer isn't safe for you: it contains dairy/);
    assert.ok(!r.stats.tool_calls.includes("add_to_cart"));
  });
});

describe("offline planner: food that's unsafe by nature", () => {
  it("prawn curry for a vegetarian with a shellfish allergy is explained, not searched", async () => {
    const { offlineLlm } = await import("../src/agent/offline.js");
    const tok = await t.evalToken({ diet: "veg", allergens: ["shellfish"], city: "Bengaluru", budget: 500 });
    const uid = await userId(tok);
    const r = await turn(tok, uid, "prawn curry please", offlineLlm);
    assert.match(r.text, /Prawn curry isn't safe for you: it contains shellfish, which you avoid, and it isn't vegetarian/);
    assert.ok(!r.stats.tool_calls.includes("add_to_cart"));
  });
});

describe("offline planner: suggestions mention the real city", () => {
  it("never says 'undefined'", async () => {
    const { offlineLlm } = await import("../src/agent/offline.js");
    const { config } = await import("../src/config.js");
    const { setWeatherFetcher } = await import("../src/services/weather.js");
    config.weatherEnabled = true;
    setWeatherFetcher(async () => ({ temperature_2m: 15, weather_code: 0, precipitation: 0 }));
    const tok = await t.evalToken({ diet: "veg", allergens: ["shellfish"], city: "Delhi", budget: 500 });
    const r = await turn(tok, await userId(tok), "I want to eat sandwich", offlineLlm);
    config.weatherEnabled = false;
    assert.match(r.text, /15°C, clear in Delhi/);
    assert.doesNotMatch(r.text, /undefined/);
  });
});
