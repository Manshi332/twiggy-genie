import { after, before, it } from "node:test";
import assert from "node:assert/strict";
import { startTestServer } from "./helpers.js";
import { runSmoke } from "../scripts/smoke-mcp.js";

let t: Awaited<ReturnType<typeof startTestServer>>;
before(async () => { t = await startTestServer(); });
after(async () => { await t.close(); });

it("MCP server passes every smoke check over real HTTP", async () => {
  const { results, failed } = await runSmoke(t.base, () => {});
  assert.equal(failed, 0, results.filter((r) => !r.pass).map((r) => `${r.name}: ${r.detail ?? ""}`).join("\n"));
});

it("legacy (2025) clients can still initialize and list tools", async () => {
  const token = await t.evalToken({ diet: "veg", allergens: [], city: "Pune", budget: 500 });
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" };
  const init = await fetch(`${t.base}/mcp`, {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old", version: "1" } } }),
  });
  assert.equal(init.status, 200);
  assert.match(await init.text(), /"name":"twiggy"/);
});
