import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { config } from "../config.js";

/**
 * One tiny query interface over two engines:
 *  - Postgres (pg) when DATABASE_URL is set: production (Neon/Supabase).
 *  - PGlite (Postgres compiled to WASM) otherwise: zero-setup local dev and tests.
 * Both speak the same SQL, so the rest of the app never knows which one it is using.
 */
export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  tx<T>(fn: (q: Db["query"]) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

let instance: Db | null = null;

async function createPgDb(url: string): Promise<Db> {
  const pg = (await import("pg")).default;
  const pool = new pg.Pool({ connectionString: url, max: 5, ssl: url.includes("sslmode=disable") ? false : { rejectUnauthorized: false } });
  return {
    async query(sql, params = []) {
      return (await pool.query(sql, params as any[])).rows;
    },
    async exec(sql) {
      await pool.query(sql);
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const out = await fn(async (sql, params = []) => (await client.query(sql, params as any[])).rows);
        await client.query("COMMIT");
        return out;
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function createPglite(dataDir?: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = dataDir ? new PGlite(dataDir) : new PGlite();
  // PGlite runs queries one at a time, so a simple JS mutex gives us real transactions.
  let chain: Promise<unknown> = Promise.resolve();
  const lock = <T>(fn: () => Promise<T>) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };
  const rawQuery = async (sql: string, params: unknown[] = []) => (await db.query(sql, params as any[])).rows as any[];
  return {
    query: (sql, params) => lock(() => rawQuery(sql, params)),
    exec: (sql) => lock(async () => void (await db.exec(sql))),
    tx: (fn) =>
      lock(async () => {
        await db.exec("BEGIN");
        try {
          const out = await fn(rawQuery as Db["query"]);
          await db.exec("COMMIT");
          return out;
        } catch (e) {
          await db.exec("ROLLBACK");
          throw e;
        }
      }),
    close: () => db.close(),
  };
}

export async function getDb(): Promise<Db> {
  if (instance) return instance;
  instance = config.databaseUrl
    ? await createPgDb(config.databaseUrl)
    : await createPglite(process.env.NODE_ENV === "test" ? undefined : ".pglite");
  return instance;
}

/** Tests use a fresh in-memory database. */
export async function useInMemoryDb(): Promise<Db> {
  instance = await createPglite();
  return instance;
}

export async function migrate(db: Db) {
  const here = dirname(fileURLToPath(import.meta.url));
  await db.exec(readFileSync(join(here, "schema.sql"), "utf8"));
}
