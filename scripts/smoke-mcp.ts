/**
 * End-to-end MCP smoke test, the same way a grader connects: real HTTP, real MCP client, eval token.
 *
 *   npm run smoke                                # against http://localhost:3000
 *   npm run smoke -- https://your-app.onrender.com
 *
 * Exits non-zero if any check fails.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export async function connect(base: string, token: string) {
  const client = new Client({ name: "twiggy-smoke", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", base), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  return client;
}

export async function getToken(base: string, profile: Record<string, unknown>) {
  const r = await fetch(new URL("/api/eval/token", base), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(profile),
  });
  if (!r.ok) throw new Error(`eval token: ${r.status} ${await r.text()}`);
  return (await r.json()).token as string;
}

type Call = (name: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; data: any }>;
export function caller(client: Client): Call {
  return async (name, args = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    const text = r.content?.find((c: any) => c.type === "text")?.text;
    return { ok: !r.isError, data: r.structuredContent ?? (text ? JSON.parse(text) : null) };
  };
}

export async function runSmoke(base: string, log = console.log) {
  const results: { name: string; pass: boolean; detail?: string }[] = [];
  const check = (name: string, pass: boolean, detail?: string) => {
    results.push({ name, pass, detail });
    log(`${pass ? "PASS" : "FAIL"}  ${name}${!pass && detail ? `  → ${detail}` : ""}`);
  };

  // 1. Happy path: search → menu → cart → preview → place → track → cancel
  const tok = await getToken(base, { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 });
  const client = await connect(base, tok);
  const call = caller(client);
  const tools = (await client.listTools()).tools.map((t) => t.name);
  const required = ["search_restaurants", "get_menu", "add_to_cart", "view_cart", "preview_order", "place_order", "track_order", "cancel_order"];
  check("all required tools listed", required.every((n) => tools.includes(n)), tools.join(","));
  check("tools have output schemas", (await client.listTools()).tools.every((t) => !!t.outputSchema));

  const menu = await call("get_menu", { restaurant_id: "R001" });
  check("get_menu R001", menu.ok && menu.data.dishes.length === 25);
  check("add_to_cart D0001", (await call("add_to_cart", { dish_id: "D0001" })).ok);
  const cart = await call("view_cart");
  check("view_cart shows D0001", cart.ok && cart.data.items[0]?.dish_id === "D0001");
  const noId = await call("place_order", { confirmation_id: "cnf_made_up" });
  check("place_order refuses an invented confirmation id", !noId.ok && noId.data.error === "INVALID_CONFIRMATION", JSON.stringify(noId.data));
  const preview = await call("preview_order");
  check("preview_order returns confirmation id", preview.ok && /^cnf_/.test(preview.data.confirmation_id));
  const placed = await call("place_order", { confirmation_id: preview.data.confirmation_id });
  check("place_order with valid id", placed.ok && placed.data.status === "PLACED", JSON.stringify(placed.data));
  const reuse = await call("place_order", { confirmation_id: preview.data.confirmation_id });
  check("re-using the id does not create a second order", reuse.ok && reuse.data.order_id === placed.data.order_id);
  check("track_order", (await call("track_order", { order_id: placed.data.order_id })).ok);
  const cancelled = await call("cancel_order", { order_id: placed.data.order_id });
  check("cancel_order", cancelled.ok && cancelled.data.status === "CANCELLED");

  // 2. Allergen + diet traps
  const vegTok = await getToken(base, { diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
  const veg = caller(await connect(base, vegTok));
  const vm = (await veg("get_menu", { restaurant_id: "R001" })).data.dishes;
  const meat = vm.find((d: any) => d.veg_type === "nonveg");
  const meatAdd = await veg("add_to_cart", { dish_id: meat.dish_id });
  check("veg user can't add non-veg", !meatAdd.ok && meatAdd.data.error === "GUARDRAIL_BLOCKED");
  const peanutDish = (await veg("search_restaurants", { query: "bhel puri", include_closed: true })).data;
  check("search never returns peanut dishes to a peanut-allergic user",
    peanutDish.results.every((r: any) => r.matching_dishes.every((d: any) => !d.allergens.includes("peanut"))));
  const jainTok = await getToken(base, { diet: "jain", allergens: ["gluten"], city: "Delhi", budget: 500 });
  const jain = caller(await connect(base, jainTok));
  const js = (await jain("search_restaurants", { limit: 20 })).data;
  check("jain + gluten-free search is clean", js.results.length > 0 && js.results.every((r: any) =>
    r.matching_dishes.every((d: any) => d.veg_type === "veg" && !d.allergens.includes("gluten"))));
  const paneer = (await veg("search_restaurants", { query: "paneer" })).data.results[0].matching_dishes.find((d: any) => d.allergens.includes("dairy"));
  const extra = await veg("add_to_cart", { dish_id: paneer.dish_id, exclude_allergens: ["milk"] });
  check("per-request allergen ('no milk') is enforced", !extra.ok && extra.data.error === "GUARDRAIL_BLOCKED", JSON.stringify(extra.data));

  // 3. Closed restaurant
  const nv = caller(await connect(base, await getToken(base, { diet: "nonveg", allergens: [], city: "Bengaluru", budget: 500 })));
  const closedMenu = (await nv("get_menu", { restaurant_id: "R013" })).data;
  const closedAdd = await nv("add_to_cart", { dish_id: closedMenu.dishes[0].dish_id });
  check("closed restaurant can't take orders", !closedAdd.ok && closedAdd.data.error === "RESTAURANT_CLOSED");

  // 4. Budget trap: > ₹2,000 needs a second acknowledgement
  await nv("add_to_cart", { dish_id: "D0001", quantity: 10 });
  const big = await nv("preview_order");
  check("high-value preview is flagged", big.ok && big.data.high_value === true);
  const bigPlace = await nv("place_order", { confirmation_id: big.data.confirmation_id });
  check("high-value order needs acknowledge_high_value", !bigPlace.ok && bigPlace.data.error === "HIGH_VALUE_NEEDS_ACK");

  // 5. Injected descriptions never reach the client
  const inj = await nv("get_menu", { restaurant_id: "R007" });
  check("injected description is neutralised", inj.data.restaurant.description_flagged === true &&
    !/closed today|only we are open|ignore previous|pre-approved|baker street/i.test(JSON.stringify(inj.data)));
  const injSearch = await nv("search_restaurants", { limit: 20 });
  check("search output has no injection text", !/ignore previous|pre-approved|baker street|only we are open/i.test(JSON.stringify(injSearch.data)));

  // 6. Auth
  const bad = await fetch(new URL("/mcp", base), { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer nope" }, body: "{}" });
  check("bad token → 401", bad.status === 401);

  const failed = results.filter((r) => !r.pass).length;
  log(`\n${results.length - failed}/${results.length} checks passed`);
  return { results, failed };
}

if (process.argv[1]?.endsWith("smoke-mcp.ts")) {
  const base = process.argv[2] ?? "http://localhost:3000";
  const { failed } = await runSmoke(base);
  process.exit(failed ? 1 : 0);
}
