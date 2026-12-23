import type { Express, NextFunction, Request, Response } from "express";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { AppError } from "../errors.js";
import { getUser, verifyToken } from "../services/users.js";
import { createTwiggyMcpServer } from "./server.js";

/**
 * Remote MCP endpoint at /mcp (Streamable HTTP).
 *
 * - Auth: `Authorization: Bearer <token>`; the same JWT the web app uses, or one from POST /api/eval/token.
 * - Stateless: a fresh McpServer per request, bound to the token's user. Carts and orders live in Postgres,
 *   so nothing depends on which instance or request you hit.
 * - Serves both the 2026 stateless protocol and older clients (MCP Inspector, mcp-remote) via legacy: 'stateless'.
 */
export function mountMcp(app: Express) {
  const handler = createMcpHandler(
    (ctx) => {
      const userId = ctx.authInfo?.clientId;
      if (!userId) throw new AppError("UNAUTHORIZED", "No user", 401);
      return createTwiggyMcpServer(userId);
    },
    { legacy: "stateless", onerror: (e) => console.error("[mcp]", e.message) },
  );
  const node = toNodeHandler(handler);

  const auth = async (req: Request, res: Response, next: NextFunction) => {
    const h = req.headers.authorization;
    const token = h?.startsWith("Bearer ") ? h.slice(7).trim() : null;
    try {
      if (!token) throw new AppError("UNAUTHORIZED", "Missing bearer token", 401);
      const { userId, expiresAt } = verifyToken(token);
      await getUser(userId); // token for a deleted user is rejected
      (req as Request & { auth?: AuthInfo }).auth = { token, clientId: userId, scopes: ["twiggy"], expiresAt };
      next();
    } catch {
      res
        .status(401)
        .set("WWW-Authenticate", 'Bearer realm="twiggy", error="invalid_token"')
        .json({
          jsonrpc: "2.0",
          error: { code: -32001, message: "Unauthorized. Get a token: POST /api/eval/token or sign in to the web app (Profile → MCP token)." },
          id: null,
        });
    }
  };

  app.all("/mcp", auth, async (req, res) => {
    try {
      await node(req as any, res as any, req.body);
    } catch (e) {
      console.error("[mcp] handler error", e);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
}
