import { createHash, randomBytes } from "node:crypto";
import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { AppError, notFound } from "../errors.js";
import { acceptsOrders } from "../domain/geo.js";
import { getRestaurant } from "./catalog.js";
import { viewCart } from "./cart.js";
import { advanceOrder, statusTimeline } from "./simulator.js";
import type { User } from "./users.js";

export const newId = (prefix: string) => prefix + randomBytes(9).toString("base64url");

/** A fingerprint of exactly what is in the cart. If anything changes, old confirmation ids stop working. */
function cartHash(items: { dish_id: string; quantity: number }[]) {
  const canonical = items.map((i) => `${i.dish_id}x${i.quantity}`).sort().join(",");
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * Step 1 of 2. Validates the cart and freezes it into a preview with a short-lived,
 * single-use confirmation id. Nothing is ordered yet.
 */
export async function previewOrder(user: User) {
  const cart = await viewCart(user);
  if (cart.empty || !cart.restaurant) throw new AppError("CART_EMPTY", "The cart is empty");
  const blocked = cart.items.filter((i) => "blocked_reasons" in i);
  if (blocked.length) throw new AppError("GUARDRAIL_BLOCKED", `Remove these first: ${cart.warnings.join(" | ")}`, 422);
  if (!cart.restaurant.accepting_orders) throw new AppError("RESTAURANT_CLOSED", `${cart.restaurant.name} is closed`, 422);
  if (!cart.restaurant.delivers_to_you) throw new AppError("OUT_OF_AREA", `${cart.restaurant.name} is in ${cart.restaurant.city}; your delivery city is ${user.city}. Clear the cart first.`, 422);

  const id = newId("cnf_");
  const total = cart.subtotal; // delivery is free in this demo, so total = item subtotal
  const highValue = total > config.highValueThreshold;
  const expiresAt = new Date(Date.now() + config.confirmationTtlSeconds * 1000);
  const items = cart.items.map(({ dish_id, name, price, quantity, line_total }) => ({ dish_id, name, price, quantity, line_total }));
  await (await getDb()).query(
    `INSERT INTO order_previews (id, user_id, cart_hash, restaurant_id, items, total, eta_minutes, high_value, expires_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9)`,
    [id, user.id, cartHash(cart.items), cart.restaurant.restaurant_id, JSON.stringify(items), total, cart.eta_minutes, highValue, expiresAt],
  );
  return {
    confirmation_id: id,
    expires_at: expiresAt.toISOString(),
    restaurant: { restaurant_id: cart.restaurant.restaurant_id, name: cart.restaurant.name },
    items,
    total,
    currency: "INR",
    eta_minutes: cart.eta_minutes,
    delivery_address: user.address,
    over_budget: total > user.budget,
    budget: user.budget,
    high_value: highValue,
    requires_high_value_ack: highValue,
    next_step: highValue
      ? `Total ₹${total} is above ₹${config.highValueThreshold}. Show this preview, get the user's yes, then ask them to confirm the amount AGAIN before calling place_order with acknowledge_high_value: true.`
      : "Show this preview to the user and call place_order with this confirmation_id only after they explicitly say yes.",
  };
}

/**
 * Step 2 of 2. Places the order only for a valid, unexpired, unused confirmation id that belongs to
 * this user and still matches the cart exactly. The delivery address always comes from the profile,
 * never from the caller, so nothing a model reads can redirect an order.
 */
export async function placeOrder(user: User, confirmationId: string, acknowledgeHighValue = false) {
  if (!confirmationId) throw new AppError("CONFIRMATION_REQUIRED", "Call preview_order first and pass its confirmation_id");
  const db = await getDb();
  const cart = await viewCart(user);

  return db.tx(async (q) => {
    // FOR UPDATE serialises concurrent place_order calls with the same id.
    const [p] = await q<any>("SELECT * FROM order_previews WHERE id = $1 AND user_id = $2 AND group_id IS NULL FOR UPDATE", [confirmationId, user.id]);
    // Unknown and someone-else's ids get the same answer: no information leaks across users.
    if (!p) throw new AppError("INVALID_CONFIRMATION", "Unknown confirmation_id. Call preview_order again.", 400);
    if (p.used_at) {
      const [existing] = await q<any>("SELECT id FROM orders WHERE confirmation_id = $1", [p.id]);
      if (existing) return { ...(await orderView(user, existing.id, q)), already_placed: true };
      throw new AppError("CONFIRMATION_USED", "This confirmation_id was already used", 409);
    }
    if (new Date(p.expires_at).getTime() < Date.now()) throw new AppError("CONFIRMATION_EXPIRED", "This confirmation_id has expired. Call preview_order again.", 410);
    if (cart.empty || cartHash(cart.items) !== p.cart_hash) {
      throw new AppError("CART_CHANGED", "The cart changed after the preview. Call preview_order again and re-confirm with the user.", 409);
    }
    if (cart.items.some((i) => "blocked_reasons" in i)) throw new AppError("GUARDRAIL_BLOCKED", cart.warnings.join(" | "), 422);
    const r = await getRestaurant(p.restaurant_id);
    if (!acceptsOrders(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed`, 422);
    if (r.city !== user.city) throw new AppError("OUT_OF_AREA", `${r.name} is in ${r.city}; your delivery city is ${user.city}.`, 422);
    if (p.high_value && !acknowledgeHighValue) {
      throw new AppError("HIGH_VALUE_NEEDS_ACK", `Total ₹${p.total} is above ₹${config.highValueThreshold}. Ask the user to confirm this amount again, then call place_order with acknowledge_high_value: true.`, 428);
    }

    const orderId = newId("ord_");
    await q("UPDATE order_previews SET used_at = now() WHERE id = $1", [p.id]);
    await q(
      `INSERT INTO orders (id, user_id, restaurant_id, confirmation_id, items, total, address, eta_minutes, status)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,'PLACED')`,
      [orderId, user.id, p.restaurant_id, p.id, JSON.stringify(p.items), p.total, user.address, p.eta_minutes],
    );
    await q("INSERT INTO order_events (order_id, status) VALUES ($1, 'PLACED')", [orderId]);
    await q("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
    return orderView(user, orderId, q);
  });
}

type Q = <T = any>(sql: string, params?: unknown[]) => Promise<T[]>;

export async function orderView(user: User, orderId: string, q?: Q) {
  const query: Q = q ?? (await getDb()).query;
  const [o] = await query<any>("SELECT * FROM orders WHERE id = $1 AND user_id = $2", [orderId, user.id]);
  if (!o) throw notFound(`Order ${orderId}`);
  const events = await query<{ status: string; at: Date }>("SELECT status, at FROM order_events WHERE order_id = $1 ORDER BY at", [orderId]);
  const r = await getRestaurant(o.restaurant_id);
  return {
    order_id: o.id,
    status: o.status,
    restaurant: { restaurant_id: r.id, name: r.name },
    items: o.items,
    total: o.total,
    delivery_address: o.address,
    eta_minutes: o.eta_minutes,
    placed_at: new Date(o.placed_at).toISOString(),
    timeline: events.map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })),
    upcoming: statusTimeline(o).filter((s) => !events.some((e) => e.status === s.status)).map((s) => ({ status: s.status, expected_at: s.at.toISOString() })),
    cancellable: ["PLACED", "ACCEPTED", "PREPARING"].includes(o.status),
  };
}

export async function trackOrder(user: User, orderId?: string) {
  const db = await getDb();
  const id = orderId ?? (await db.query<{ id: string }>("SELECT id FROM orders WHERE user_id=$1 ORDER BY placed_at DESC LIMIT 1", [user.id]))[0]?.id;
  if (!id) throw new AppError("NO_ORDERS", "You have no orders yet", 404);
  await advanceOrder(id);
  return orderView(user, id);
}

export async function listOrders(user: User, limit = 10) {
  const db = await getDb();
  const rows = await db.query<{ id: string }>("SELECT id FROM orders WHERE user_id=$1 ORDER BY placed_at DESC LIMIT $2", [user.id, limit]);
  const out = [];
  for (const r of rows) { await advanceOrder(r.id); out.push(await orderView(user, r.id)); }
  return out;
}

/** Customers can cancel until the order is out for delivery. */
export async function cancelOrder(user: User, orderId: string) {
  const db = await getDb();
  await advanceOrder(orderId);
  const [o] = await db.query<any>("SELECT status FROM orders WHERE id=$1 AND user_id=$2", [orderId, user.id]);
  if (!o) throw notFound(`Order ${orderId}`);
  if (o.status === "CANCELLED") return { ...(await orderView(user, orderId)), already_cancelled: true };
  if (!["PLACED", "ACCEPTED", "PREPARING"].includes(o.status)) {
    throw new AppError("NOT_CANCELLABLE", `Order is ${o.status} and can no longer be cancelled`, 409);
  }
  await db.tx(async (q) => {
    await q("UPDATE orders SET status='CANCELLED', updated_at=now() WHERE id=$1", [orderId]);
    await q("INSERT INTO order_events (order_id, status) VALUES ($1,'CANCELLED') ON CONFLICT DO NOTHING", [orderId]);
  });
  return orderView(user, orderId);
}
