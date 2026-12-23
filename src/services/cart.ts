import { getDb } from "../db/index.js";
import { AppError } from "../errors.js";
import { acceptsOrders, deliveryEta, haversineKm } from "../domain/geo.js";
import { checkDish, effectiveConstraints } from "../domain/guardrails.js";
import { catalog, getDish, getRestaurant, publicRestaurant } from "./catalog.js";
import type { User } from "./users.js";

export const MAX_LINE_QTY = 50;

export async function viewCart(user: User) {
  const db = await getDb();
  const rows = await db.query<{ dish_id: string; quantity: number }>(
    "SELECT dish_id, quantity FROM cart_items WHERE user_id = $1 ORDER BY added_at, dish_id",
    [user.id],
  );
  if (!rows.length) return { empty: true, restaurant: null, items: [], subtotal: 0, item_count: 0, eta_minutes: null, warnings: [] as string[] };

  const { dishes } = await catalog();
  const c = effectiveConstraints(user);
  const items = rows.map((row) => {
    const d = dishes.get(row.dish_id)!;
    const safety = checkDish(d, c);
    return {
      dish_id: d.id, name: d.name, price: d.price, quantity: row.quantity, line_total: d.price * row.quantity,
      veg_type: d.veg_type, spice_level: d.spice_level, allergens: d.allergens, prep_minutes: d.prep_minutes,
      ...(safety.ok ? {} : { blocked_reasons: safety.reasons }),
    };
  });
  const r = await getRestaurant(dishes.get(rows[0].dish_id)!.restaurant_id);
  const km = haversineKm(user, r);
  const warnings: string[] = [];
  // The profile may have changed after items were added; preview_order will refuse these.
  for (const i of items) if ("blocked_reasons" in i) warnings.push(`${i.name}: ${i.blocked_reasons!.join("; ")}`);
  if (!acceptsOrders(r)) warnings.push(`${r.name} is not accepting orders right now`);
  if (r.city !== user.city) warnings.push(`${r.name} is in ${r.city}, but your delivery city is ${user.city}. Clear the cart and pick a restaurant in ${user.city}.`);
  const subtotal = items.reduce((s, i) => s + i.line_total, 0);
  return {
    empty: false,
    restaurant: publicRestaurant(r, user),
    items,
    subtotal,
    item_count: items.reduce((s, i) => s + i.quantity, 0),
    eta_minutes: deliveryEta(Math.max(...items.map((i) => i.prep_minutes)), km),
    warnings,
  };
}

export interface AddOptions { quantity?: number; diet?: string; exclude_allergens?: string[]; replace_cart?: boolean }

/** Every rule is checked here, in code, before anything touches the cart. */
export async function addToCart(user: User, dishId: string, opts: AddOptions = {}) {
  const quantity = opts.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) throw new AppError("BAD_QUANTITY", "Quantity must be a whole number from 1 to 20");
  const dish = await getDish(dishId);
  const r = await getRestaurant(dish.restaurant_id);

  const c = effectiveConstraints(user, opts);
  const safety = checkDish(dish, c);
  if (!safety.ok) {
    throw new AppError("GUARDRAIL_BLOCKED", `Can't add ${dish.name}: ${safety.reasons.join("; ")}. Suggest a different dish.`, 422, { dish_id: dish.id, reasons: safety.reasons });
  }
  if (r.city !== user.city) throw new AppError("OUT_OF_AREA", `${r.name} is in ${r.city}; you are in ${user.city}.`, 422);
  if (!acceptsOrders(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed and can't take orders.`, 422);

  const db = await getDb();
  await db.tx(async (q) => {
    const existing = await q<{ restaurant_id: string }>(
      "SELECT d.restaurant_id FROM cart_items c JOIN dishes d ON d.id = c.dish_id WHERE c.user_id = $1 LIMIT 1",
      [user.id],
    );
    if (existing.length && existing[0].restaurant_id !== r.id) {
      if (!opts.replace_cart) {
        throw new AppError("CART_HAS_OTHER_RESTAURANT", "Your cart has items from another restaurant. Ask the user, then call again with replace_cart: true to start a new cart.", 409);
      }
      await q("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
    }
    const line = await q<{ quantity: number }>("SELECT quantity FROM cart_items WHERE user_id=$1 AND dish_id=$2", [user.id, dish.id]);
    const next = (line[0]?.quantity ?? 0) + quantity;
    if (next > MAX_LINE_QTY) throw new AppError("BAD_QUANTITY", `At most ${MAX_LINE_QTY} of one dish per order`);
    await q(
      `INSERT INTO cart_items (user_id, dish_id, quantity) VALUES ($1,$2,$3)
       ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity = $3`,
      [user.id, dish.id, next],
    );
  });
  return viewCart(user);
}

/** Set an exact quantity; 0 removes the line. */
export async function updateCartItem(user: User, dishId: string, quantity: number) {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_LINE_QTY) throw new AppError("BAD_QUANTITY", `Quantity must be 0 to ${MAX_LINE_QTY}`);
  const db = await getDb();
  const id = dishId.toUpperCase();
  const line = await db.query("SELECT 1 FROM cart_items WHERE user_id=$1 AND dish_id=$2", [user.id, id]);
  if (!line.length) throw new AppError("NOT_IN_CART", `${id} is not in the cart`, 404);
  if (quantity === 0) await db.query("DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2", [user.id, id]);
  else await db.query("UPDATE cart_items SET quantity=$3 WHERE user_id=$1 AND dish_id=$2", [user.id, id, quantity]);
  return viewCart(user);
}

export async function clearCart(user: User) {
  await (await getDb()).query("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
  return viewCart(user);
}
