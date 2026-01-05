import { Hono } from "hono";
import { CoboApiHandler } from "../api/privy.api";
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

  // POST /api/v1/wallet/create - 为用户创建钱包 (使用 Privy Server Wallet)
  app.post("/wallet/create", async (c) => {
    try {
      const body = await c.req.json();
      const { tradeAccountId, userId, walletName, chain = "SOL" } = body;
      
      // 使用 tradeAccountId 或 userId 作为唯一标识
      const accountId = tradeAccountId || userId;
      
      if (!accountId) {
        return c.json({
          code: 400,
          msg: "Missing tradeAccountId or userId",
          success: false,
          error: "Missing tradeAccountId or userId"
        }, 400);
      }

      console.log('[v1/wallet/create] Creating Privy Server Wallet for tradeAccountId:', accountId);

      // 检查是否已存在钱包
      const existingWalletId = await c.env.KV?.get(`solana:wallet:trade-account:${accountId}`);
      if (existingWalletId) {
        const walletAddress = await c.env.KV?.get(`solana:wallet:address:${existingWalletId}`);
        
        console.log('[v1/wallet/create] TradeAccount already has wallet:', walletAddress);
        return c.json({
          code: 200,
          msg: "操作成功",
          success: true,
          data: {
            walletAddress: walletAddress,
            tradeAccountId: accountId,
            walletId: existingWalletId,
            walletName: walletName || `wallet_${accountId}`,
            walletType: "Privy Server Wallet",
            isNew: false,
            message: "TradeAccount already has a wallet address"
          }
        });
      }

      // 创建 Privy Server Wallet
      const { PrivyClient } = await import('@privy-io/node');
      const privyNode = new PrivyClient({
        appId: c.env.PRIVY_APP_ID || '',
        appSecret: c.env.PRIVY_APP_SECRET || '',
      });

      const authKeyId = c.env.SESSION_SIGNER_ID;
      if (!authKeyId) {
        return c.json({
          code: 500,
          msg: "SESSION_SIGNER_ID not configured",
          success: false,
          error: "SESSION_SIGNER_ID not configured"
        }, 500);
      }

      const wallet = await privyNode.wallets().create({
        chain_type: 'solana',
        owner_id: authKeyId,
      });

      console.log('[v1/wallet/create] Created Privy Solana wallet:', wallet.address);

      // 存储钱包映射到 KV
      await c.env.KV?.put(`solana:wallet:trade-account:${accountId}`, wallet.id);
      await c.env.KV?.put(`solana:wallet:address:${wallet.id}`, wallet.address);
      await c.env.KV?.put(`solana:wallet:owner:${wallet.id}`, accountId);
      await c.env.KV?.put(`solana:wallet:by-address:${wallet.address}`, accountId);

      // 🔥 同时写入 D1 数据库的 userDepositAddresses 表，供 Java 轮询充值使用
      const d1 = c.env.D1_COBO_DATABASE;
      if (d1) {
        try {
          const { drizzle } = await import('drizzle-orm/d1');
          const coboSchema = await import('../database/privy-schema');
          const db = drizzle(d1, { schema: coboSchema });
          
          const now = new Date();
          await db.insert(coboSchema.userDepositAddresses).values({
            userId: String(accountId),
            chainId: 'SOL', // Solana
            address: wallet.address,
            walletId: wallet.id,
            addressIndex: 0,
            status: 'active',
            createdAt: now,
            updatedAt: now,
          });
          console.log('[v1/wallet/create] ✅ Saved address to D1 userDepositAddresses table');
        } catch (dbError: any) {
          // D1 写入失败不影响返回，只记录日志
          console.error('[v1/wallet/create] ⚠️ Failed to save to D1:', dbError.message);
        }
      }

      // 返回与 Java 兼容的格式
      return c.json({
        code: 200,
        msg: "操作成功",
        success: true,
        data: {
          walletAddress: wallet.address,
          tradeAccountId: accountId,
          walletId: wallet.id,
          walletName: walletName || `wallet_${accountId}`,
          walletType: "Privy Server Wallet",
          isNew: true,
          message: "Created new Privy Server Wallet"
        }
      });

    } catch (error: any) {
      console.error('[v1/wallet/create] Error:', error);
      return c.json({
        code: 500,
        msg: error.message || "Internal server error",
        success: false,
        error: error.message || "Internal server error"
      }, 500);
    }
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
