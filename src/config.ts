import { readFileSync, existsSync } from "node:fs";

// Tiny .env loader so we don't need the dotenv package.
function loadDotEnv(path = ".env") {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    const [, key, raw] = m;
    if (process.env[key] === undefined) process.env[key] = raw.replace(/^["']|["']$/g, "");
  }
}
loadDotEnv();

const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  port: num(process.env.PORT, 3000),
  // Genie calls our own /mcp over loopback, exactly like an external MCP client would.
  internalBaseUrl: process.env.INTERNAL_BASE_URL || `http://127.0.0.1:${num(process.env.PORT, 3000)}`,
  publicUrl: process.env.PUBLIC_URL || `http://localhost:${num(process.env.PORT, 3000)}`,
  databaseUrl: process.env.DATABASE_URL || "",
  jwtSecret: process.env.JWT_SECRET || "dev-only-secret-change-me",
  llm: {
    baseUrl: (process.env.LLM_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/$/, ""),
    apiKey: process.env.LLM_API_KEY || "",
    model: process.env.LLM_MODEL || "gemini-2.5-flash",
    // "auto": use the LLM if a key is set, fall back to the offline planner if it fails. "offline": never call an LLM.
    mode: (process.env.LLM_MODE || "auto") as "auto" | "llm" | "offline",
    priceInPerM: num(process.env.LLM_PRICE_IN_PER_M, 0),
    priceOutPerM: num(process.env.LLM_PRICE_OUT_PER_M, 0),
  },
  simSecondsPerMinute: num(process.env.SIM_SECONDS_PER_MINUTE, 5),
  enforceOpenHours: process.env.ENFORCE_OPEN_HOURS === "true",
  weatherEnabled: process.env.WEATHER_ENABLED !== "false",
  // Business rules
  highValueThreshold: 2000, // ₹ — orders above this need a second explicit confirmation
  confirmationTtlSeconds: 10 * 60, // preview_order confirmation ids expire after 10 minutes
  courierSpeedKmh: 20, // travel time = distance / speed
};

if (config.jwtSecret === "dev-only-secret-change-me" && process.env.NODE_ENV === "production") {
  throw new Error("JWT_SECRET must be set in production");
}
