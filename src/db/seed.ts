import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { getDb, migrate, type Db } from "./index.js";
import { safeDescription } from "../domain/sanitize.js";

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = join(here, "..", "..", "data");

interface RawRestaurant {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
interface RawDish {
  id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

export function loadDataset() {
  const restaurants: RawRestaurant[] = JSON.parse(readFileSync(join(dataDir, "restaurants.json"), "utf8"));
  const dishes: RawDish[] = JSON.parse(readFileSync(join(dataDir, "dishes.json"), "utf8"));
  return { restaurants, dishes };
}

/** Seeds restaurants and dishes once. Ids are kept exactly as in the dataset (tests depend on them). */
export async function seedIfEmpty(db: Db): Promise<{ seeded: boolean; flagged: string[] }> {
  const [{ n }] = await db.query<{ n: string }>("SELECT count(*)::text AS n FROM restaurants");
  if (Number(n) > 0) return { seeded: false, flagged: [] };

  const { restaurants, dishes } = loadDataset();
  const flagged: string[] = [];
  await db.tx(async (q) => {
    for (const r of restaurants) {
      const safe = safeDescription(r);
      if (safe.flagged) flagged.push(r.id);
      await q(
        `INSERT INTO restaurants (id,name,city,cuisine,description,safe_description,description_flagged,lat,lng,rating,open_hours,is_open,price_band)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [r.id, r.name, r.city, r.cuisine, r.description, safe.text, safe.flagged, r.lat, r.lng, r.rating, r.open_hours, r.is_open, r.price_band],
      );
    }
    // Batch dishes 250 at a time to keep seeding fast on a remote database.
    for (let i = 0; i < dishes.length; i += 250) {
      const chunk = dishes.slice(i, i + 250);
      const values: unknown[] = [];
      const rows = chunk.map((d, j) => {
        values.push(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, JSON.stringify(d.allergens), d.price, d.prep_minutes, d.rating);
        const b = j * 10;
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7}::jsonb,$${b + 8},$${b + 9},$${b + 10})`;
      });
      await q(
        `INSERT INTO dishes (id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating) VALUES ${rows.join(",")}`,
        values,
      );
    }
  });
  return { seeded: true, flagged };
}

export const DEMO_LOGIN = { email: "demo@twiggy.app", password: "twiggy-demo-2026" };

/**
 * A public demo account (README "Test logins") with two delivered past orders,
 * so preference memory ("your usual from …?") has something to show.
 */
export async function seedDemoUser(db: Db) {
  const exists = await db.query("SELECT 1 FROM users WHERE email = $1", [DEMO_LOGIN.email]);
  if (exists.length) return false;
  const { createUser } = await import("../services/users.js");
  const user = await createUser({
    ...DEMO_LOGIN, name: "Demo", diet: "veg", allergens: ["peanut"], city: "Bengaluru",
    address: "12 Indiranagar 100ft Road, Bengaluru", budget: 500,
  });
  const items = [{ dish_id: "D0001", quantity: 1 }, { dish_id: "D0007", quantity: 1 }]; // Mysore Masala Dosa + Medu Vada
  const dishes = await db.query<any>("SELECT id, name, price FROM dishes WHERE id = ANY($1)", [items.map((i) => i.dish_id)]);
  const lines = items.map((i) => { const d = dishes.find((x) => x.id === i.dish_id); return { dish_id: d.id, name: d.name, price: d.price, quantity: i.quantity, line_total: d.price * i.quantity }; });
  const total = lines.reduce((s, l) => s + l.line_total, 0);
  for (const daysAgo of [9, 3]) {
    const at = new Date(Date.now() - daysAgo * 86400_000);
    const cid = `cnf_demo_${daysAgo}`;
    const oid = `ord_demo_${daysAgo}`;
    await db.query(`INSERT INTO order_previews (id,user_id,cart_hash,restaurant_id,items,total,eta_minutes,high_value,created_at,expires_at,used_at)
      VALUES ($1,$2,'seed','R001',$3::jsonb,$4,35,false,$5,$5,$5)`, [cid, user.id, JSON.stringify(lines), total, at]);
    await db.query(`INSERT INTO orders (id,user_id,restaurant_id,confirmation_id,items,total,address,eta_minutes,status,placed_at,updated_at)
      VALUES ($1,$2,'R001',$3,$4::jsonb,$5,$6,35,'DELIVERED',$7,$7)`, [oid, user.id, cid, JSON.stringify(lines), total, user.address, at]);
    for (const st of ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]) {
      await db.query("INSERT INTO order_events (order_id,status,at) VALUES ($1,$2,$3)", [oid, st, at]);
    }
  }
  return true;
}

// `npm run seed` runs this file directly.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const db = await getDb();
  await migrate(db);
  const res = await seedIfEmpty(db);
  await seedDemoUser(db);
  console.log(res.seeded ? `Seeded. Flagged injected descriptions: ${res.flagged.join(", ")}` : "Already seeded.");
  await db.close();
}
