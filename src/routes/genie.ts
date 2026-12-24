import { Router, type Response } from "express";
import { z } from "zod";
import { getDb } from "../db/index.js";
import { runGenieTurn } from "../agent/genie.js";
import { trackOrder } from "../services/orders.js";
import { ah, bearer, rateLimit, requireUser } from "./middleware.js";

export const genie = Router();

function sse(res: Response) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  return (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
}

/** One chat turn, streamed as server-sent events: text deltas, tool calls, cart, preview, order. */
genie.post("/genie/chat", rateLimit(30, 60_000), requireUser(), ah(async (req, res) => {
  const body = z.object({ message: z.string().min(1).max(2000), session_id: z.string().max(64).optional() }).parse(req.body);
  const send = sse(res);
  await runGenieTurn({ userId: req.user!.id, token: bearer(req)!, message: body.message, sessionId: body.session_id, emit: send });
  res.end();
}));

/** Chat history for a session (user + assistant text only), so the UI can restore after a reload. */
genie.get("/genie/sessions/:id", requireUser(), ah(async (req, res) => {
  const [row] = await (await getDb()).query<{ messages: any[]; state: any }>(
    "SELECT messages, state FROM chat_sessions WHERE id=$1 AND user_id=$2", [req.params.id, req.user!.id],
  );
  const messages = (row?.messages ?? []).filter((m) => (m.role === "user" || m.role === "assistant") && m.content).map((m) => ({ role: m.role, content: m.content }));
  res.json({ messages, pending: row?.state?.pending ?? null });
}));

/** Live order tracking (G3): pushes every status change until the order is delivered or cancelled. */
genie.get("/orders/:id/stream", requireUser(), ah(async (req, res) => {
  const user = req.user!;
  const id = String(req.params.id);
  let order = await trackOrder(user, id); // 404s for someone else's order
  const send = sse(res);
  send({ type: "status", order });
  let last = order.status;
  const timer = setInterval(async () => {
    try {
      order = await trackOrder(user, id);
      if (order.status !== last) { last = order.status; send({ type: "status", order }); }
      else res.write(": keep-alive\n\n");
      if (["DELIVERED", "CANCELLED"].includes(order.status)) { clearInterval(timer); res.end(); }
    } catch { clearInterval(timer); res.end(); }
  }, 2000);
  req.on("close", () => clearInterval(timer));
}));
