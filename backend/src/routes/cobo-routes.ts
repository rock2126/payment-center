import { Hono } from "hono";
import { CoboApiHandler } from "../api/cobo.api";
import type { Env } from "../index";

/**
 * Cobo WaaS 2.0 路由
 */
export function createCoboRoutes() {
  const app = new Hono<{ Bindings: Env }>();

  // GET /api/cobo/deposit/address
  app.get("/deposit/address", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getDepositAddress(c.req.raw);
  });

  // GET /api/cobo/balance
  app.get("/balance", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getBalance(c.req.raw);
  });

  // POST /api/cobo/withdraw
  app.post("/withdraw", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.withdraw(c.req.raw);
  });

  // GET /api/cobo/deposit/history
  app.get("/deposit/history", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getDepositHistory(c.req.raw);
  });

  // GET /api/cobo/withdraw/history
  app.get("/withdraw/history", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getWithdrawalHistory(c.req.raw);
  });

  // POST /api/v1/webhooks/cobo
  app.post("/webhooks/cobo", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.handleWebhook(c.req.raw);
  });

  // POST /api/v1/callbacks/cobo (别名，指向同一处理器)
  app.post("/callbacks/cobo", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.handleWebhook(c.req.raw);
  });

  return app;
}
