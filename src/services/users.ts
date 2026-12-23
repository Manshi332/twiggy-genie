import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { AppError } from "../errors.js";
import { CITY_CENTRES, normalizeCity } from "../domain/geo.js";
import { DIETS, normalizeAllergens, type Diet } from "../domain/guardrails.js";

export interface User {
  id: string;
  email: string | null;
  name: string;
  diet: Diet;
  allergens: string[];
  address: string;
  city: string;
  lat: number;
  lng: number;
  budget: number;
  is_eval: boolean;
}

const COLS = "id, email, name, diet, allergens, address, city, lat, lng, budget, is_eval";

export const profileSchema = z.object({
  name: z.string().trim().max(80).optional(),
  diet: z.enum(DIETS).optional(),
  allergens: z.array(z.string().max(40)).max(20).optional(),
  address: z.string().trim().max(300).optional(),
  city: z.string().trim().max(40).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  budget: z.number().int().min(50).max(100000).optional(),
});
export type ProfileInput = z.infer<typeof profileSchema>;

function resolveCity(city: string | undefined, fallback = "Bengaluru") {
  if (city === undefined) return fallback;
  const c = normalizeCity(city);
  if (!c) throw new AppError("BAD_CITY", `Twiggy delivers in ${Object.keys(CITY_CENTRES).join(", ")}`, 400);
  return c;
}

const newId = () => "u_" + randomBytes(9).toString("base64url");

export async function createUser(input: ProfileInput & { email?: string; password?: string; is_eval?: boolean }): Promise<User> {
  const db = await getDb();
  const city = resolveCity(input.city);
  const centre = CITY_CENTRES[city];
  const email = input.email?.trim().toLowerCase() || null;
  if (email) {
    const exists = await db.query("SELECT 1 FROM users WHERE email = $1", [email]);
    if (exists.length) throw new AppError("EMAIL_TAKEN", "An account with this email already exists", 409);
  }
  const hash = input.password ? await bcrypt.hash(input.password, 10) : null;
  const rows = await db.query<User>(
    `INSERT INTO users (id, email, password_hash, name, diet, allergens, address, city, lat, lng, budget, is_eval)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12) RETURNING ${COLS}`,
    [
      newId(), email, hash, input.name ?? "", input.diet ?? "veg",
      JSON.stringify(normalizeAllergens(input.allergens)),
      input.address || `${city} city centre`, city,
      input.lat ?? centre.lat, input.lng ?? centre.lng, input.budget ?? 500, input.is_eval ?? false,
    ],
  );
  return rows[0];
}

export async function updateProfile(userId: string, input: ProfileInput): Promise<User> {
  const current = await getUser(userId);
  const city = input.city !== undefined ? resolveCity(input.city) : current.city;
  const cityChanged = city !== current.city;
  const centre = CITY_CENTRES[city];
  const rows = await (await getDb()).query<User>(
    `UPDATE users SET name=$2, diet=$3, allergens=$4::jsonb, address=$5, city=$6, lat=$7, lng=$8, budget=$9
     WHERE id=$1 RETURNING ${COLS}`,
    [
      userId, input.name ?? current.name, input.diet ?? current.diet,
      JSON.stringify(input.allergens !== undefined ? normalizeAllergens(input.allergens) : current.allergens),
      input.address ?? current.address, city,
      input.lat ?? (cityChanged ? centre.lat : current.lat), input.lng ?? (cityChanged ? centre.lng : current.lng),
      input.budget ?? current.budget,
    ],
  );
  return rows[0];
}

export async function getUser(userId: string): Promise<User> {
  const rows = await (await getDb()).query<User>(`SELECT ${COLS} FROM users WHERE id = $1`, [userId]);
  if (!rows.length) throw new AppError("UNAUTHORIZED", "User not found", 401);
  return rows[0];
}

export async function login(email: string, password: string): Promise<User> {
  const rows = await (await getDb()).query<User & { password_hash: string | null }>(
    `SELECT ${COLS}, password_hash FROM users WHERE email = $1`, [email.trim().toLowerCase()],
  );
  const row = rows[0];
  // Same error for "no such user" and "wrong password", so emails can't be enumerated.
  if (!row?.password_hash || !(await bcrypt.compare(password, row.password_hash))) {
    throw new AppError("BAD_CREDENTIALS", "Email or password is incorrect", 401);
  }
  const { password_hash: _ignored, ...user } = row;
  return user;
}

// ---- tokens: one JWT format for the web app and for MCP clients ----

export function issueToken(userId: string, ttl: jwt.SignOptions["expiresIn"] = "30d"): string {
  return jwt.sign({ sub: userId, aud: "twiggy" }, config.jwtSecret, { expiresIn: ttl, algorithm: "HS256" });
}

export function verifyToken(token: string): { userId: string; expiresAt: number } {
  try {
    const p = jwt.verify(token, config.jwtSecret, { audience: "twiggy", algorithms: ["HS256"] }) as jwt.JwtPayload;
    if (!p.sub) throw new Error("no sub");
    return { userId: p.sub, expiresAt: p.exp ?? Math.floor(Date.now() / 1000) + 3600 };
  } catch {
    throw new AppError("UNAUTHORIZED", "Invalid or expired token", 401);
  }
}
