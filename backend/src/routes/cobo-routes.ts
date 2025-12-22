import { Hono } from "hono";
import { CoboApiHandler } from "../api/cobo.api";
import type { Env } from "../index";

/**
 * Cobo WaaS 2.0 路由
 */
export function createCoboRoutes() {
  const app = new Hono<{ Bindings: Env }>();

  // ==================== 充提相关 API ====================
  
  // GET /api/v1/deposit/address
  app.get("/deposit/address", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getDepositAddress(c.req.raw);
  });

  // GET /api/v1/balance
  app.get("/balance", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getBalance(c.req.raw);
  });

  // POST /api/v1/withdraw
  app.post("/withdraw", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.withdraw(c.req.raw);
  });

  // POST /api/v1/transfer - 内部转账（消费/退款）
  app.post("/transfer", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.transfer(c.req.raw);
  });

  // GET /api/v1/deposits/pending - 查询待处理充值（mpx-trade 轮询用）
  app.get("/deposits/pending", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getPendingDeposits(c.req.raw);
  });

  // GET /api/v1/addresses/all - 获取所有钱包地址（mpx-trade 充值轮询用）
  app.get("/addresses/all", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getAllAddresses(c.req.raw);
  });

  // GET /api/v1/deposit/history
  app.get("/deposit/history", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getDepositHistory(c.req.raw);
  });

  // GET /api/v1/withdraw/history
  app.get("/withdraw/history", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getWithdrawalHistory(c.req.raw);
  });

  // ==================== 钱包管理 API ====================
  
  // POST /api/v1/wallets/create - 创建 MPC 组织控制钱包
  app.post("/wallets/create", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.createWallet(c.req.raw);
  });

  // GET /api/v1/wallets/list - 列出所有钱包
  app.get("/wallets/list", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.listWallets(c.req.raw);
  });

  // GET /api/v1/wallets/:walletId - 查询钱包详情
  app.get("/wallets/:walletId", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const walletId = c.req.param("walletId");
    const handler = new CoboApiHandler(d1, c.env);
    return handler.getWallet(c.req.raw, walletId);
  });

  // GET /api/v1/wallet - 根据 userId 查询用户钱包
  app.get("/wallet", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getUserWallet(c.req.raw);
  });

  // POST /api/v1/wallet/create - 为用户创建钱包
  app.post("/wallet/create", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.createUserWallet(c.req.raw);
  });

  // POST /api/v1/addresses/create - 为钱包创建新地址
  app.post("/addresses/create", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.createAddresses(c.req.raw);
  });

  // GET /api/v1/transactions - 查询交易列表
  app.get("/transactions", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getTransactions(c.req.raw);
  });

  // GET /api/v1/transactions/:transactionId - 查询单个交易详情
  app.get("/transactions/:transactionId", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const transactionId = c.req.param("transactionId");
    const handler = new CoboApiHandler(d1, c.env);
    return handler.getTransactionById(c.req.raw, transactionId);
  });

  // ==================== Webhooks & Callbacks 回调 ====================

  // POST /api/v1/webhooks/cobo - Cobo Webhook 事件回调 (wallets.transaction.xxx 格式)
  app.post("/webhooks/cobo", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    // 传递 ExecutionContext 以支持 waitUntil 后台任务
    return handler.handleWebhook(c.req.raw, c.executionCtx);
  });

  // POST /api/v1/callbacks/cobo - Cobo 直接交易回调 (Deposit/Withdrawal 格式)
  app.post("/callbacks/cobo", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.handleCallback(c.req.raw);
  });

  // ==================== 测试端点 ====================
  
  // POST /api/v1/test/auto-consolidation
  app.post("/test/auto-consolidation", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.testAutoConsolidation(c.req.raw);
  });

  // GET /api/v1/test/cobo-quote
  app.get("/test/cobo-quote", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.testCoboQuote(c.req.raw);
  });

  // ==================== Cobo 链查询 API ====================

  // GET /api/v1/cobo/chains - 查询所有支持的链
  app.get("/cobo/chains", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getChains(c.req.raw);
  });

  // GET /api/v1/cobo/enabled-chains - 查询已启用的链
  app.get("/cobo/enabled-chains", async (c) => {
    const d1 = c.env.D1_COBO_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_COBO_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getEnabledChains(c.req.raw);
  });

  return app;
}
