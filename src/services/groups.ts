import { createHash, randomBytes } from "node:crypto";
import { config } from "../config.js";
import { getDb } from "../db/index.js";
import { AppError, notFound } from "../errors.js";
import { acceptsOrders, deliveryEta, haversineKm } from "../domain/geo.js";
import { checkDish, effectiveConstraints } from "../domain/guardrails.js";
import { catalog, getRestaurant } from "./catalog.js";
import { newId, orderView } from "./orders.js";
import { getUser, type User } from "./users.js";

/**
 * Group orders (bonus): "friends add items from a shared link".
 *
 *  - The host opens a group and gets a share link (/?join=CODE).
 *  - Friends sign in (or use Quick demo), open the link and join.
 *  - Everyone builds their own cart with Genie as usual, then "adds my cart to the group".
 *  - Every item stays tagged with the member who added it and is checked against THAT member's
 *    diet and allergens, so a friend can have peanuts even if the host can't, but nobody gets a dish unsafe for them.
 *  - Only the host can preview and place. Placing uses the same confirmation-id rules as a normal
 *    order (single use, expires, tied to the exact group cart, ₹2,000 needs a second confirmation).
 *  - The delivery address is the host's.
 */

const GROUP_TTL_HOURS = 3; // an open group expires after this long
const shareCode = () => randomBytes(5).toString("base64url").replace(/[-_]/g, "x").slice(0, 6).toUpperCase();
const displayName = (u: { name: string; id: string }) => (u.name && u.name !== "Eval user" ? u.name : `Guest ${u.id.slice(-4)}`);

async function groupRow(groupId: string) {
  const [g] = await (await getDb()).query<any>("SELECT * FROM group_orders WHERE id = $1", [groupId]);
  return g ?? null;
}

async function isMember(groupId: string, userId: string) {
  const r = await (await getDb()).query("SELECT 1 FROM group_members WHERE group_id=$1 AND user_id=$2", [groupId, userId]);
  return r.length > 0;
}

/** Group as one member sees it. Non-members get the same "not found" as a missing group. */
export async function viewGroup(user: User, groupId: string) {
  const g = await groupRow(groupId);
  if (!g || !(await isMember(groupId, user.id))) throw notFound("Group order");
  const db = await getDb();
  const members = await db.query<any>(
    "SELECT u.id, u.name FROM group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = $1 ORDER BY m.joined_at", [groupId],
  );
  const rows = await db.query<any>("SELECT user_id, dish_id, quantity FROM group_items WHERE group_id = $1 ORDER BY user_id, dish_id", [groupId]);
  const { dishes } = await catalog();
  const host = await getUser(g.host_user_id);
  const restaurant = g.restaurant_id ? await getRestaurant(g.restaurant_id) : null;

  const byMember = await Promise.all(members.map(async (m) => {
    const memberUser = await getUser(m.id);
    const c = effectiveConstraints(memberUser);
    const items = rows.filter((r) => r.user_id === m.id).map((r) => {
      const d = dishes.get(r.dish_id)!;
      const safety = checkDish(d, c);
      return { dish_id: d.id, name: d.name, price: d.price, quantity: r.quantity, line_total: d.price * r.quantity, ...(safety.ok ? {} : { blocked_reasons: safety.reasons }) };
    });
    return { user_id: m.id, name: displayName(m), is_host: m.id === g.host_user_id, is_you: m.id === user.id, items, subtotal: items.reduce((s, i) => s + i.line_total, 0) };
  }));
  const all = byMember.flatMap((m) => m.items.map((i) => ({ ...i, prep: dishes.get(i.dish_id)!.prep_minutes })));
  const total = all.reduce((s, i) => s + i.line_total, 0);
  return {
    group_id: g.id,
    share_code: g.share_code,
    share_url: `${config.publicUrl}/?join=${g.share_code}`,
    status: g.status,
    order_id: g.order_id,
    expires_at: new Date(g.expires_at).toISOString(),
    you_are_host: g.host_user_id === user.id,
    host: displayName(host),
    restaurant: restaurant ? { restaurant_id: restaurant.id, name: restaurant.name, accepting_orders: acceptsOrders(restaurant) } : null,
    members: byMember,
    total,
    item_count: all.reduce((s, i) => s + i.quantity, 0),
    eta_minutes: restaurant && all.length ? deliveryEta(Math.max(...all.map((i) => i.prep)), haversineKm(host, restaurant)) : null,
  };
}

/** The open group this user belongs to, if any. */
export async function currentGroup(user: User) {
  const [g] = await (await getDb()).query<{ id: string }>(
    `SELECT g.id FROM group_orders g JOIN group_members m ON m.group_id = g.id
     WHERE m.user_id = $1 AND g.status = 'OPEN' AND g.expires_at > now() ORDER BY g.created_at DESC LIMIT 1`, [user.id],
  );
  return g ? viewGroup(user, g.id) : null;
}

export async function createGroup(user: User) {
  const existing = await currentGroup(user);
  if (existing) return existing; // one open group at a time
  const id = newId("grp_");
  const db = await getDb();
  await db.tx(async (q) => {
    await q("INSERT INTO group_orders (id, share_code, host_user_id, expires_at) VALUES ($1,$2,$3,$4)", [id, shareCode(), user.id, new Date(Date.now() + GROUP_TTL_HOURS * 3600_000)]);
    await q("INSERT INTO group_members (group_id, user_id) VALUES ($1,$2)", [id, user.id]);
  });
  return viewGroup(user, id);
}

export async function joinGroup(user: User, code: string) {
  const db = await getDb();
  const [g] = await db.query<any>("SELECT * FROM group_orders WHERE share_code = $1", [String(code).trim().toUpperCase()]);
  if (!g) throw new AppError("BAD_CODE", "No group order with that code", 404);
  if (g.status !== "OPEN" || new Date(g.expires_at) < new Date()) throw new AppError("GROUP_CLOSED", "This group order is closed", 409);
  const host = await getUser(g.host_user_id);
  if (host.city !== user.city) throw new AppError("OUT_OF_AREA", `This group order delivers in ${host.city}; your profile is set to ${user.city}.`, 422);
  const other = await currentGroup(user);
  if (other && other.group_id !== g.id) throw new AppError("ALREADY_IN_GROUP", "Leave your current group order first", 409);
  await db.query("INSERT INTO group_members (group_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [g.id, user.id]);
  return viewGroup(user, g.id);
}

async function requireOpenMember(user: User, groupId: string) {
  const g = await groupRow(groupId);
  if (!g || !(await isMember(groupId, user.id))) throw notFound("Group order");
  if (g.status !== "OPEN") throw new AppError("GROUP_CLOSED", "This group order is closed", 409);
  if (new Date(g.expires_at) < new Date()) throw new AppError("GROUP_CLOSED", "This group order has expired", 409);
  return g;
}

/**
 * Move the member's own cart into the group (replacing what they added before).
 * Items were already checked when they went into the cart; we check again here, against
 * this member's profile, because the profile may have changed.
 */
export async function contributeCart(user: User, groupId: string) {
  const g = await requireOpenMember(user, groupId);
  const db = await getDb();
  const cart = await db.query<{ dish_id: string; quantity: number }>("SELECT dish_id, quantity FROM cart_items WHERE user_id = $1", [user.id]);
  if (!cart.length) throw new AppError("CART_EMPTY", "Your cart is empty. Ask Genie to add something first.");
  const { dishes } = await catalog();
  const c = effectiveConstraints(user);
  const restaurantId = dishes.get(cart[0].dish_id)!.restaurant_id;
  if (g.restaurant_id && g.restaurant_id !== restaurantId) {
    const r = await getRestaurant(g.restaurant_id);
    throw new AppError("WRONG_RESTAURANT", `This group is ordering from ${r.name}. Add dishes from there.`, 409);
  }
  const r = await getRestaurant(restaurantId);
  if (!acceptsOrders(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed`, 422);
  for (const line of cart) {
    const safety = checkDish(dishes.get(line.dish_id)!, c);
    if (!safety.ok) throw new AppError("GUARDRAIL_BLOCKED", `${dishes.get(line.dish_id)!.name}: ${safety.reasons.join("; ")}`, 422);
  }
  await db.tx(async (q) => {
    // The first contribution locks the restaurant for everyone (race-safe: only sets it when still null).
    await q("UPDATE group_orders SET restaurant_id = COALESCE(restaurant_id, $2) WHERE id = $1", [groupId, restaurantId]);
    const [locked] = await q<{ restaurant_id: string }>("SELECT restaurant_id FROM group_orders WHERE id=$1", [groupId]);
    if (locked.restaurant_id !== restaurantId) throw new AppError("WRONG_RESTAURANT", "Another member just picked a different restaurant", 409);
    await q("DELETE FROM group_items WHERE group_id = $1 AND user_id = $2", [groupId, user.id]);
    for (const line of cart) {
      await q("INSERT INTO group_items (group_id, user_id, dish_id, quantity) VALUES ($1,$2,$3,$4)", [groupId, user.id, line.dish_id, line.quantity]);
    }
    await q("DELETE FROM cart_items WHERE user_id = $1", [user.id]);
  });
  return viewGroup(user, groupId);
}

export async function removeMyItems(user: User, groupId: string) {
  await requireOpenMember(user, groupId);
  const db = await getDb();
  await db.query("DELETE FROM group_items WHERE group_id = $1 AND user_id = $2", [groupId, user.id]);
  // Nothing left: unlock the restaurant so the group can pick again.
  await db.query("UPDATE group_orders SET restaurant_id = NULL WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM group_items WHERE group_id = $1)", [groupId]);
  return viewGroup(user, groupId);
}

export async function leaveGroup(user: User, groupId: string) {
  const g = await requireOpenMember(user, groupId);
  if (g.host_user_id === user.id) throw new AppError("HOST_CANNOT_LEAVE", "The host can cancel the group instead", 409);
  const db = await getDb();
  await db.query("DELETE FROM group_items WHERE group_id=$1 AND user_id=$2", [groupId, user.id]);
  await db.query("DELETE FROM group_members WHERE group_id=$1 AND user_id=$2", [groupId, user.id]);
  return { left: true };
}

export async function cancelGroup(user: User, groupId: string) {
  const g = await requireOpenMember(user, groupId);
  if (g.host_user_id !== user.id) throw new AppError("HOST_ONLY", "Only the host can cancel the group order", 403);
  await (await getDb()).query("UPDATE group_orders SET status='CANCELLED' WHERE id=$1", [groupId]);
  return viewGroup(user, groupId);
}

function groupHash(items: { user_id: string; dish_id: string; quantity: number }[]) {
  const canonical = items.map((i) => `${i.user_id}:${i.dish_id}x${i.quantity}`).sort().join(",");
  return createHash("sha256").update(canonical).digest("hex");
}

async function validatedItems(groupId: string) {
  const db = await getDb();
  const rows = await db.query<{ user_id: string; dish_id: string; quantity: number }>("SELECT user_id, dish_id, quantity FROM group_items WHERE group_id=$1", [groupId]);
  const { dishes } = await catalog();
  for (const row of rows) {
    const member = await getUser(row.user_id);
    const safety = checkDish(dishes.get(row.dish_id)!, effectiveConstraints(member));
    if (!safety.ok) throw new AppError("GUARDRAIL_BLOCKED", `${dishes.get(row.dish_id)!.name} (added by ${displayName(member)}): ${safety.reasons.join("; ")}`, 422);
  }
  return rows;
}

/** Host only. Same idea as preview_order: freeze the group cart and hand out a confirmation id. */
export async function previewGroupOrder(user: User, groupId: string) {
  const g = await requireOpenMember(user, groupId);
  if (g.host_user_id !== user.id) throw new AppError("HOST_ONLY", "Only the host can place the group order", 403);
  const rows = await validatedItems(groupId);
  if (!rows.length) throw new AppError("CART_EMPTY", "Nobody has added anything yet");
  const r = await getRestaurant(g.restaurant_id);
  if (!acceptsOrders(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed`, 422);
  const view = await viewGroup(user, groupId);
  const items = view.members.flatMap((m) => m.items.map((i) => ({ dish_id: i.dish_id, name: i.name, price: i.price, quantity: i.quantity, line_total: i.line_total, for: m.name })));
  const id = newId("cnf_");
  const highValue = view.total > config.highValueThreshold;
  const expiresAt = new Date(Date.now() + config.confirmationTtlSeconds * 1000);
  await (await getDb()).query(
    `INSERT INTO order_previews (id, user_id, cart_hash, restaurant_id, items, total, eta_minutes, high_value, expires_at, group_id)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10)`,
    [id, user.id, groupHash(rows), r.id, JSON.stringify(items), view.total, view.eta_minutes, highValue, expiresAt, groupId],
  );
  return {
    confirmation_id: id, expires_at: expiresAt.toISOString(), restaurant: { restaurant_id: r.id, name: r.name },
    items, total: view.total, eta_minutes: view.eta_minutes, delivery_address: user.address,
    high_value: highValue, requires_high_value_ack: highValue, members: view.members.length,
  };
}

/** Host only, with the confirmation id from previewGroupOrder. Mirrors placeOrder's checks. */
export async function placeGroupOrder(user: User, groupId: string, confirmationId: string, acknowledgeHighValue = false) {
  const g = await requireOpenMember(user, groupId);
  if (g.host_user_id !== user.id) throw new AppError("HOST_ONLY", "Only the host can place the group order", 403);
  if (!confirmationId) throw new AppError("CONFIRMATION_REQUIRED", "Preview the group order first");
  const rows = await validatedItems(groupId);
  const db = await getDb();
  const orderId = await db.tx(async (q) => {
    const [p] = await q<any>("SELECT * FROM order_previews WHERE id=$1 AND user_id=$2 AND group_id=$3 FOR UPDATE", [confirmationId, user.id, groupId]);
    if (!p) throw new AppError("INVALID_CONFIRMATION", "Unknown confirmation_id. Preview again.", 400);
    if (p.used_at) throw new AppError("CONFIRMATION_USED", "This confirmation_id was already used", 409);
    if (new Date(p.expires_at).getTime() < Date.now()) throw new AppError("CONFIRMATION_EXPIRED", "The preview expired. Preview again.", 410);
    if (groupHash(rows) !== p.cart_hash) throw new AppError("CART_CHANGED", "Someone changed the group cart after the preview. Preview again.", 409);
    if (p.high_value && !acknowledgeHighValue) {
      throw new AppError("HIGH_VALUE_NEEDS_ACK", `Total ₹${p.total} is above ₹${config.highValueThreshold}. Confirm the amount again.`, 428);
    }
    const r = await getRestaurant(p.restaurant_id);
    if (!acceptsOrders(r)) throw new AppError("RESTAURANT_CLOSED", `${r.name} is closed`, 422);
    const id = newId("ord_");
    await q("UPDATE order_previews SET used_at = now() WHERE id=$1", [p.id]);
    await q(
      `INSERT INTO orders (id, user_id, restaurant_id, confirmation_id, items, total, address, eta_minutes, status, group_id)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,'PLACED',$9)`,
      [id, user.id, p.restaurant_id, p.id, JSON.stringify(p.items), p.total, user.address, p.eta_minutes, groupId],
    );
    await q("INSERT INTO order_events (order_id, status) VALUES ($1,'PLACED')", [id]);
    await q("UPDATE group_orders SET status='PLACED', order_id=$2 WHERE id=$1", [groupId, id]);
    return id;
  });
  return orderView(user, orderId);
}
