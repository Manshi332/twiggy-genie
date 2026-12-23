import { config } from "../config.js";
import { getDb } from "../db/index.js";

/**
 * Order-status simulator: PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED.
 *
 * Status is a pure function of (placed_at, prep, eta, now), measured in "simulated minutes"
 * (SIM_SECONDS_PER_MINUTE real seconds each). `advanceOrder` writes any transitions that are due.
 * It runs on every read AND on a background tick, so the lifecycle stays correct even if the
 * server slept (free hosting tiers) and comes back later.
 */
export const LIFECYCLE = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;

export function statusTimeline(o: { placed_at: Date | string; eta_minutes: number; items: { dish_id: string }[] }) {
  const placed = new Date(o.placed_at).getTime();
  const min = config.simSecondsPerMinute * 1000;
  const eta = Math.max(o.eta_minutes, 8);
  // Restaurant accepts after 1 min, starts cooking at 3, hands over when prep is done, delivers at ETA.
  const prepDone = Math.max(4, Math.round(eta * 0.55));
  const marks: [string, number][] = [
    ["PLACED", 0], ["ACCEPTED", 1], ["PREPARING", 3], ["OUT_FOR_DELIVERY", prepDone], ["DELIVERED", eta + 3],
  ];
  return marks.map(([status, m]) => ({ status, at: new Date(placed + m * min) }));
}

export async function advanceOrder(orderId: string, now = new Date()) {
  const db = await getDb();
  const [o] = await db.query<any>("SELECT id, status, placed_at, eta_minutes, items FROM orders WHERE id = $1", [orderId]);
  if (!o || o.status === "CANCELLED" || o.status === "DELIVERED") return o?.status;
  const due = statusTimeline(o).filter((s) => s.at <= now);
  const target = due[due.length - 1].status;
  if (target === o.status) return o.status;
  await db.tx(async (q) => {
    // Re-check inside the transaction so a concurrent cancel always wins.
    const [cur] = await q<any>("SELECT status FROM orders WHERE id=$1 FOR UPDATE", [orderId]);
    if (cur.status === "CANCELLED") return;
    for (const s of due) {
      await q("INSERT INTO order_events (order_id, status, at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [orderId, s.status, s.at]);
    }
    await q("UPDATE orders SET status=$2, updated_at=now() WHERE id=$1", [orderId, target]);
  });
  return target;
}

let timer: NodeJS.Timeout | null = null;
export function startSimulator(intervalMs = 3000) {
  if (timer) return;
  timer = setInterval(async () => {
    try {
      const db = await getDb();
      const active = await db.query<{ id: string }>("SELECT id FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')");
      for (const { id } of active) await advanceOrder(id);
    } catch (e) {
      console.error("[simulator]", (e as Error).message);
    }
  }, intervalMs);
  timer.unref();
}
export function stopSimulator() { if (timer) clearInterval(timer); timer = null; }
