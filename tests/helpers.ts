import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

process.env.NODE_ENV = "test";

export async function startTestServer() {
  const { useInMemoryDb } = await import("../src/db/index.js");
  const { resetCatalogCache } = await import("../src/services/catalog.js");
  const { createApp } = await import("../src/app.js");
  await useInMemoryDb();
  resetCatalogCache();
  const app = await createApp({ simulator: false });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { config } = await import("../src/config.js");
  config.internalBaseUrl = base; // Genie's MCP client talks to this test server
  config.weatherEnabled = false;   // no network in tests; weather tests inject a fake fetcher

  async function call(method: string, path: string, body?: unknown, token?: string) {
    const res = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  async function evalToken(profile: Record<string, unknown>) {
    const r = await call("POST", "/api/eval/token", profile);
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    return r.body.token as string;
  }

  return { base, call, evalToken, close: () => new Promise<void>((r) => server.close(() => r())) };
}
