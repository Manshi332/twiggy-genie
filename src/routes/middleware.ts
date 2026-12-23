import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { AppError } from "../errors.js";
import { getUser, verifyToken, type User } from "../services/users.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request { user?: User }
  }
}

export function bearer(req: Request): string | null {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) return h.slice(7).trim();
  return null;
}

/** Requires a valid token. `allowQueryToken` is only for SSE (EventSource can't send headers). */
export function requireUser(opts: { allowQueryToken?: boolean } = {}) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const token = bearer(req) ?? (opts.allowQueryToken && typeof req.query.token === "string" ? req.query.token : null);
      if (!token) throw new AppError("UNAUTHORIZED", "Missing bearer token", 401);
      req.user = await getUser(verifyToken(token).userId);
      next();
    } catch (e) {
      next(e);
    }
  };
}

/** Wraps an async handler so thrown errors reach the error middleware. */
export const ah =
  (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    fn(req, res).catch(next);

/** Simple fixed-window limiter per IP; enough to stop brute force on a free-tier demo. */
export function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? "unknown";
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) return res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many requests, slow down" } });
    if (hits.size > 10_000) hits.clear();
    next();
  };
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.details } });
  if (err instanceof ZodError) return res.status(400).json({ error: { code: "BAD_REQUEST", message: "Invalid input", issues: err.issues } });
  if ((err as any)?.type === "entity.parse.failed") return res.status(400).json({ error: { code: "BAD_JSON", message: "Body is not valid JSON" } });
  console.error(err);
  res.status(500).json({ error: { code: "INTERNAL", message: "Something went wrong" } });
}
