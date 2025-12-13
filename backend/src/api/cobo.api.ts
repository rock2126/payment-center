import { CoboHttpClient } from "../services/cobo/http-client";
import { WalletService } from "../services/cobo/wallet.service";
import { TransactionService } from "../services/cobo/transaction.service";
import type { D1Database } from "@cloudflare/workers-types";

/**
 * Cobo API 路由处理器
 */
export class CoboApiHandler {
  private walletService: WalletService;
  private transactionService: TransactionService;

  constructor(d1: D1Database, env: {
    COBO_API_KEY?: string;
    COBO_API_SECRET?: string;
    COBO_ENV?: string;
  }) {
    const baseUrl = env.COBO_ENV === "development" 
      ? "https://api.dev.cobo.com/v2"
      : "https://api.cobo.com/v2";
      
    // COBO_API_KEY = 公钥 (在Portal注册的)
    // COBO_API_SECRET = 私钥 (用来签名)
    const httpClient = new CoboHttpClient({
      apiKey: env.COBO_API_KEY || "",
      apiSecret: env.COBO_API_SECRET || "",
      baseUrl,
    });
    
    this.walletService = new WalletService(httpClient, d1);
    this.transactionService = new TransactionService(httpClient, d1);
  }

  /**
   * GET /api/v1/deposit/address
   * 获取充值地址
   */
  async getDepositAddress(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const userId = url.searchParams.get("userId");
      const chainId = url.searchParams.get("chainId");
      const walletId = url.searchParams.get("walletId");

      if (!userId || !chainId || !walletId) {
        return new Response(
          JSON.stringify({ error: "Missing required parameters" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const result = await this.walletService.getOrCreateDepositAddress(
        userId,
        chainId,
        walletId
      );

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            address: result.address,
            chainId,
            isNew: result.isNew,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getDepositAddress error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/balance
   * 查询用户余额
   */
  async getBalance(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const userId = url.searchParams.get("userId");
      const tokenId = url.searchParams.get("tokenId");

      if (!userId || !tokenId) {
        return new Response(
          JSON.stringify({ error: "Missing required parameters" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const balance = await this.transactionService.getUserBalance(userId, tokenId);

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            userId,
            tokenId,
            balance: balance.balance,
            frozen: balance.frozen,
            available: balance.available,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getBalance error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * POST /api/v1/withdraw
   * 发起提现
   */
  async withdraw(request: Request): Promise<Response> {
    try {
      const body = await request.json();
      const { userId, chainId, tokenId, amount, toAddress, walletId } = body;

      if (!userId || !chainId || !tokenId || !amount || !toAddress || !walletId) {
        return new Response(
          JSON.stringify({ error: "Missing required parameters" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const result = await this.transactionService.withdraw({
        userId,
        chainId,
        tokenId,
        amount,
        toAddress,
        walletId,
      });

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            requestId: result.requestId,
            message: "Withdrawal request submitted",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("withdraw error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/deposit/history
   * 获取充值历史
   */
  async getDepositHistory(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const userId = url.searchParams.get("userId");
      const limit = parseInt(url.searchParams.get("limit") || "20");
      const offset = parseInt(url.searchParams.get("offset") || "0");

      if (!userId) {
        return new Response(
          JSON.stringify({ error: "Missing userId" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const history = await this.transactionService.getDepositHistory(
        userId,
        limit,
        offset
      );

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            deposits: history,
            limit,
            offset,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getDepositHistory error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/withdraw/history
   * 获取提现历史
   */
  async getWithdrawalHistory(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const userId = url.searchParams.get("userId");
      const limit = parseInt(url.searchParams.get("limit") || "20");
      const offset = parseInt(url.searchParams.get("offset") || "0");

      if (!userId) {
        return new Response(
          JSON.stringify({ error: "Missing userId" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const history = await this.transactionService.getWithdrawalHistory(
        userId,
        limit,
        offset
      );

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            withdrawals: history,
            limit,
            offset,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getWithdrawalHistory error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * POST /api/v1/webhook/cobo
   * Cobo 回调处理
   */
  async handleWebhook(request: Request): Promise<Response> {
    try {
      // TODO: 验证签名
      const body = await request.json();
      const { type, data } = body;

      console.log("Received webhook:", { type, data });

      // 记录到 transaction_logs
      // await this.logWebhook(type, data);

      switch (type) {
        case "transaction.deposit.confirmed":
          await this.transactionService.processDeposit(data);
          break;

        case "transaction.withdrawal.success":
        case "transaction.withdrawal.failed":
          await this.transactionService.processWithdrawal(data);
          break;

        default:
          console.warn("Unknown webhook type:", type);
      }

      return new Response(
        JSON.stringify({ success: true }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("handleWebhook error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }
}
