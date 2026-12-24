import express from "express";
import { getDb, migrate } from "./db/index.js";
import { seedDemoUser, seedIfEmpty } from "./db/seed.js";
import { api } from "./routes/api.js";
import { genie } from "./routes/genie.js";
import { fileURLToPath } from "node:url";
import { errorHandler } from "./routes/middleware.js";
import { startSimulator } from "./services/simulator.js";
import { mountMcp } from "./mcp/http.js";

export async function createApp(opts: { simulator?: boolean } = {}) {
  const db = await getDb();
  await migrate(db);
  const seed = await seedIfEmpty(db);
  if (seed.seeded) console.log(`[seed] loaded dataset; flagged descriptions: ${seed.flagged.join(", ")}`);
  if (process.env.NODE_ENV !== "test") await seedDemoUser(db);
  if (opts.simulator !== false) startSimulator();

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1); // behind Render/Vercel proxies, so req.ip is the client
  app.use(express.json({ limit: "100kb" }));

  app.get("/api/health", async (_req, res) => {
    const [{ n }] = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM dishes");
    res.json({ ok: true, dishes: Number(n) });
  });
  mountMcp(app);
  app.use("/api", genie);
  app.use("/api", api);
  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url)), { extensions: ["html"] }));
  app.use(errorHandler);
  return app;
}
