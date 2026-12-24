import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { config } from "../config.js";
import type { ToolDef } from "./llm.js";

/**
 * Genie is an ordinary MCP client of our own /mcp endpoint, authenticated with the signed-in
 * user's token. So Genie, Claude Desktop and the graders' tests all hit exactly the same tools
 * and the same server-side guardrails.
 */
export async function connectMcp(token: string, baseUrl = config.internalBaseUrl) {
  const client = new Client({ name: "genie", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", baseUrl), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  return client;
}

/** JSON Schema → the subset every OpenAI-compatible provider (incl. Gemini) accepts. */
function cleanSchema(s: any): any {
  if (Array.isArray(s)) return s.map(cleanSchema);
  if (!s || typeof s !== "object") return s;
  const out: any = {};
  for (const [k, v] of Object.entries(s)) {
    if (["$schema", "additionalProperties", "pattern", "$id", "default"].includes(k)) continue;
    if (k === "exclusiveMinimum" && typeof v === "number") { out.minimum = v; continue; }
    if (k === "exclusiveMaximum" && typeof v === "number") { out.maximum = v; continue; }
    out[k] = k === "properties" ? Object.fromEntries(Object.entries(v as object).map(([pk, pv]) => [pk, cleanSchema(pv)])) : cleanSchema(v);
  }
  if (out.type === "object" && !out.properties) out.properties = {};
  return out;
}

export async function toolDefs(client: Client, exclude: string[] = []): Promise<ToolDef[]> {
  const { tools } = await client.listTools();
  return tools
    .filter((t) => !exclude.includes(t.name))
    .map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: cleanSchema(t.inputSchema) } }));
}

export async function callTool(client: Client, name: string, args: Record<string, unknown>) {
  const r: any = await client.callTool({ name, arguments: args });
  const text = r.content?.find((c: any) => c.type === "text")?.text ?? "null";
  let data: any;
  try { data = r.structuredContent ?? JSON.parse(text); } catch { data = { message: text }; }
  return { ok: !r.isError, data };
}
