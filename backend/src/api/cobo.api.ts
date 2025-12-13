import { CoboHttpClient } from "../services/cobo/http-client";
import { WalletService } from "../services/cobo/wallet.service";
import { TransactionService } from "../services/cobo/transaction.service";
import type { D1Database } from "@cloudflare/workers-types";

/**
 * Cobo API 路由处理器
 */
export class CoboApiHandler {
  private httpClient: CoboHttpClient;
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
    this.httpClient = new CoboHttpClient({
      apiKey: env.COBO_API_KEY || "",
      apiSecret: env.COBO_API_SECRET || "",
      baseUrl,
    });
    
    this.walletService = new WalletService(this.httpClient, d1);
    this.transactionService = new TransactionService(this.httpClient, d1);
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
   * POST /api/cobo/webhook
   * Cobo 回调处理
   */
  async handleWebhook(request: Request): Promise<Response> {
    try {
      // 1. 获取签名相关 headers
      const timestamp = request.headers.get('BIZ-TIMESTAMP');
      const signature = request.headers.get('BIZ-RESP-SIGNATURE');
      
      if (!timestamp || !signature) {
        console.error("Missing webhook signature headers");
        return new Response(
          JSON.stringify({ error: "Missing signature headers" }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        );
      }

      // 2. 获取原始请求体
      const rawBody = await request.text();
      
      // 3. 验证签名
      const isValid = await this.httpClient.verifyWebhookSignature(
        timestamp,
        signature,
        rawBody
      );
      
      if (!isValid) {
        console.error("Invalid webhook signature");
        return new Response(
          JSON.stringify({ error: "Invalid signature" }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        );
      }

      // 4. 解析 webhook 数据
      const webhookData = JSON.parse(rawBody);
      const { event_type, data } = webhookData;

      console.log("Received valid webhook:", { event_type, data });

      // 5. 根据事件类型处理
      switch (event_type) {
        case "wallets.transaction.created":
          await this.handleTransactionCreated(data);
          break;

        case "wallets.transaction.updated":
          await this.handleTransactionUpdated(data);
          break;

        case "wallets.transaction.succeeded":
          await this.handleTransactionSucceeded(data);
          break;

        case "wallets.transaction.failed":
          await this.handleTransactionFailed(data);
          break;

        default:
          console.warn("Unknown webhook event type:", event_type);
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

  /**
   * 处理交易创建事件
   */
  private async handleTransactionCreated(data: any): Promise<void> {
    console.log("Transaction created:", data);
    // TODO: 记录交易创建到 transaction_logs
  }

  /**
   * 处理交易更新事件
   */
  private async handleTransactionUpdated(data: any): Promise<void> {
    console.log("Transaction updated:", data);
    // TODO: 更新交易状态到 transaction_logs
  }

  /**
   * 处理交易成功事件（充值确认）
   */
  private async handleTransactionSucceeded(data: any): Promise<void> {
    console.log("Transaction succeeded:", data);
    
    const {
      transaction_id,
      transaction_type,
      wallet_id,
      address,
      amount,
      token_id,
      confirmations
    } = data;

    // 如果是充值交易
    if (transaction_type === "deposit") {
      await this.transactionService.processDeposit({
        transactionId: transaction_id,
        walletId: wallet_id,
        address,
        amount,
        tokenId: token_id,
        confirmations,
        status: "succeeded"
      });
    }
  }

  /**
   * 处理交易失败事件
   */
  private async handleTransactionFailed(data: any): Promise<void> {
    console.log("Transaction failed:", data);
    
    const {
      transaction_id,
      transaction_type,
      wallet_id,
      error_message
    } = data;

    // 如果是提现交易失败
    if (transaction_type === "withdrawal") {
      await this.transactionService.processWithdrawal({
        transactionId: transaction_id,
        walletId: wallet_id,
        status: "failed",
        errorMessage: error_message
      });
    }
  }
}
