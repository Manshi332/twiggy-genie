import { getDb } from "../db/index.js";

/**
 * Preference memory (G2): summarise the user's delivered/active past orders so Genie can offer
 * "your usual from X?". Computed from orders in Postgres; nothing extra is stored.
 */
export async function usualOrders(userId: string): Promise<string | null> {
  const db = await getDb();
  const rows = await db.query<{ restaurant_id: string; name: string; items: { dish_id: string; name: string; quantity: number }[]; placed_at: Date }>(
    `SELECT o.restaurant_id, r.name, o.items, o.placed_at FROM orders o JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.user_id = $1 AND o.status <> 'CANCELLED' ORDER BY o.placed_at DESC LIMIT 20`,
    [userId],
  );
  if (!rows.length) return null;
  const byRestaurant = new Map<string, { name: string; count: number; dishes: Map<string, { name: string; n: number }> }>();
  for (const r of rows) {
    const e = byRestaurant.get(r.restaurant_id) ?? { name: r.name, count: 0, dishes: new Map() };
    e.count++;
    for (const i of r.items) {
      const d = e.dishes.get(i.dish_id) ?? { name: i.name, n: 0 };
      d.n += i.quantity;
      e.dishes.set(i.dish_id, d);
    }
    byRestaurant.set(r.restaurant_id, e);
  }
  const top = [...byRestaurant.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 2);
  return top
    .map(([id, e]) => {
      const dishes = [...e.dishes.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 3).map(([did, d]) => `${d.name} (${did})`);
      return `${e.name} (${id}), ordered ${e.count}x; usual: ${dishes.join(", ")}`;
    })
    .join("\n");
}
