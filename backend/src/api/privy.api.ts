import { CoboHttpClient } from "../services/cobo/http-client";
import { WalletService } from "../services/cobo/wallet.service";
import { TransactionService } from "../services/cobo/transaction.service";
import type { D1Database } from "@cloudflare/workers-types";
import { drizzle } from "drizzle-orm/d1";
import { eq, and } from "drizzle-orm";
import * as schema from "../database/privy-schema";
import { markWalletsHotForUser } from "../routes/deposit-monitor";

/**
 * Cobo API 路由处理器
 * TODO(tech-debt): 这里封装的充値/提现逻辑应切换到 Safeheron。
 * 参考 src/services/safeheron/ 中已实现的 wallet.service 和 transaction.service。
 */
export class CoboApiHandler {
  private httpClient: CoboHttpClient;
  private walletService: WalletService;
  private transactionService: TransactionService;
  private db: ReturnType<typeof drizzle>;
  // 只依赖 waitUntil 能力（结构最小化）：兼容 workers-types 的 ExecutionContext（带 props/tracing）
  // 和 Hono c.executionCtx 的窄类型（仅 waitUntil/passThroughOnException），运行时是同一个对象
  private _executionCtx?: { waitUntil(promise: Promise<unknown>): void };
  private env: any; // 保存env以便在方法中使用

  constructor(d1: D1Database, env: {
    COBO_API_KEY?: string;
    COBO_API_SECRET?: string;
    COBO_WEBHOOK_PUBKEY?: string;
    COBO_ENV?: string;
    ANKR_API_KEY?: string;
  }) {
    this.env = env; // 保存env引用
    const baseUrl = env.COBO_ENV === "development" 
      ? "https://api.dev.cobo.com/v2"
      : "https://api.cobo.com/v2";
      
    // COBO_API_KEY = 公钥 (在Portal注册的)
    // COBO_API_SECRET = 私钥 (用来签名)
    // COBO_WEBHOOK_PUBKEY = Cobo Portal 公钥 (验证 Webhook 签名)
    this.httpClient = new CoboHttpClient({
      apiKey: env.COBO_API_KEY || "",
      apiSecret: env.COBO_API_SECRET || "",
      webhookPubkey: env.COBO_WEBHOOK_PUBKEY || "",
      baseUrl,
    });
    
    this.db = drizzle(d1, { schema });
    this.walletService = new WalletService(this.httpClient, d1);
    this.transactionService = new TransactionService(this.httpClient, d1);
  }

  /**
   * 获取代币小数位数
   * @param tokenId 代币ID，如 SOL_USDC, ETH_USDT 等
   * @returns 小数位数，默认 6
   */
  private getTokenDecimals(tokenId: string): number {
    // BSC 上的 USDT/USDC 是 18 位小数
    if (tokenId.startsWith('BSC_')) {
      return 18;
    }
    // 其他链（SOL, ETH, TRON, ARB 等）USDT/USDC 都是 6 位
    return 6;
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

      // 查询充值地址 = App 活跃信号，标记为热钱包（4 小时内入金扫描 cron 优先扫描）
      const HOT_CHAIN_MAP: Record<string, string> = { SOL: 'solana', ETH: 'ethereum', TRON: 'tron', BSC: 'bsc' };
      const hotChain = HOT_CHAIN_MAP[chainId.toUpperCase()];
      if (hotChain) {
        this._executionCtx?.waitUntil(
          Promise.resolve(this.env.stateStore?.put(`deposit:hot:${hotChain}:${result.address}`, '1', { expirationTtl: 14400 }))
            .catch((err: any) => console.error('[getDepositAddress] mark hot failed:', err))
        );
      }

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
      
      // 计算可用余额 = 总余额 - 冻结余额
      const totalBalance = BigInt(balance.balance || "0");
      const frozenBalance = BigInt(balance.frozenBalance || "0");
      const availableBalance = totalBalance - frozenBalance;

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            userId,
            tokenId,
            balance: totalBalance.toString(),
            frozenBalance: frozenBalance.toString(),
            available: availableBalance.toString(),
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
   * 
   * Java 端请求格式:
   * - tradeAccountId: 交易账户ID
   * - fromAddress: 源钱包地址
   * - toAddress: 目标地址
   * - amount: 金额
   * - token: 代币类型 (默认 USDC)
   * - requestId: 业务请求ID（幂等）
   * - memo: 备注
   */
  async withdraw(request: Request): Promise<Response> {
    try {
      const body = await request.json() as {
        tradeAccountId?: string | number;
        fromAddress?: string;
        toAddress?: string;
        amount?: string | number;
        token?: string;
        requestId?: string;
        memo?: string;
        // 兼容旧格式
        userId?: string;
        chainId?: string;
        tokenId?: string;
        walletId?: string;
      };
      
      const { 
        tradeAccountId,
        fromAddress,
        toAddress,
        amount,
        token,  // 🔥 移除默认值，让 tokenId 优先
        requestId,
        memo,
        // 兼容旧格式
        userId,
        chainId = "SOL",
        tokenId,
        walletId: providedWalletId
      } = body;

      // 支持新格式（Java端）和旧格式
      const effectiveUserId = tradeAccountId?.toString() || userId;
      // 🔥 优先使用 tokenId（前端格式），其次 token（Java格式），最后默认值
      const effectiveTokenId = tokenId || token || "USDC";

      if (!toAddress || !amount) {
        return new Response(
          JSON.stringify({ error: "Missing required parameters: toAddress, amount" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      // 查找 walletId 和 userId：通过 fromAddress 从 coboAddresses 查 walletId，再从 coboWallets 查 userId
      let walletId = providedWalletId;
      let resolvedUserId = effectiveUserId;
      
      if (fromAddress) {
        // 根据 fromAddress 从 coboAddresses 表查找 walletId
        const addressRecord = await this.db
          .select()
          .from(schema.coboAddresses)
          .where(eq(schema.coboAddresses.address, fromAddress))
          .limit(1);
        
        if (addressRecord.length > 0) {
          walletId = walletId || addressRecord[0]?.walletId;

          // 通过 walletId 从 coboWallets 表查找 userId
          if (!resolvedUserId && walletId) {
            const walletRecord = await this.db
              .select()
              .from(schema.coboWallets)
              .where(eq(schema.coboWallets.walletId, walletId))
              .limit(1);

            if (walletRecord.length > 0 && walletRecord[0]?.userId) {
              resolvedUserId = walletRecord[0].userId;
            }
          }
        }
      }

      // 如果还没有 walletId，尝试通过 userId 从 coboWallets 查找
      if (!walletId && resolvedUserId) {
        const walletRecord = await this.db
          .select()
          .from(schema.coboWallets)
          .where(eq(schema.coboWallets.userId, resolvedUserId))
          .limit(1);

        if (walletRecord.length > 0) {
          walletId = walletRecord[0]?.walletId;
        }
      }

      if (!walletId) {
        return new Response(
          JSON.stringify({
            error: "Cannot find wallet for the given fromAddress or tradeAccountId",
            success: false
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      // resolvedUserId 是 WithdrawParams 的必需字段（用于余额查询/幂等 requestId 生成），
      // fromAddress 反查链路在 coboWallets.userId 为空时可能查不到，必须在这里兜底拒绝，
      // 否则会在 TransactionService.withdraw() 内部因 userId undefined 抛出难懂的运行时异常。
      if (!resolvedUserId) {
        return new Response(
          JSON.stringify({
            error: "Cannot resolve userId for the given fromAddress or tradeAccountId",
            success: false
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      // 🔥 添加调试日志
      console.log("[Cobo API] 💰 Withdraw params:", {
        resolvedUserId,
        effectiveTokenId,
        chainId,
        amount: amount.toString(),
        toAddress,
        walletId,
      });

      const result = await this.transactionService.withdraw({
        userId: resolvedUserId,
        chainId,
        tokenId: effectiveTokenId,
        amount: amount.toString(),
        toAddress,
        walletId,
        requestId,
        memo,
      });

      return new Response(
        JSON.stringify({
          success: true,
          code: 200,
          msg: "操作成功",
          data: {
            requestId: result.requestId,
            privyTransactionId: result.coboTransactionId,
            coboTransactionId: result.coboTransactionId,
            message: "Withdrawal request submitted",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("withdraw error:", error);
      return new Response(
        JSON.stringify({ 
          success: false,
          code: 500,
          msg: String(error),
          error: String(error) 
        }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * POST /api/v1/transfer
   * 内部转账（消费/退款）
   * @param changeType 3-消费, 4-退款
   */
  async transfer(request: Request): Promise<Response> {
    try {
      const body = await request.json() as {
        tradeAccountId?: string;
        fromAddress?: string;
        toAddress?: string;
        amount?: string;
        changeType?: number;
        requestId?: string;
        memo?: string;
        token?: string;
        chainId?: string;
      };
      const { 
        tradeAccountId,    // 交易账户ID
        fromAddress,       // 源地址
        toAddress,         // 目标地址
        amount,            // 金额
        changeType,        // 3-消费, 4-退款
        requestId,         // 业务请求ID（幂等）
        memo,              // 备注
        token = "USDC",    // 代币类型，默认 USDC
        chainId = "SOL"    // 链类型，默认 Solana
      } = body;

      if (!fromAddress || !toAddress || !amount) {
        return new Response(
          JSON.stringify({ error: "Missing required parameters: fromAddress, toAddress, amount" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      if (changeType && ![3, 4, 5, 6].includes(changeType)) {
        return new Response(
          JSON.stringify({ error: "Invalid changeType. Must be 3 (consume), 4 (refund), 5 (transfer), or 6 (commission/gift)" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const result = await this.transactionService.internalTransfer({
        tradeAccountId: tradeAccountId?.toString(),
        fromAddress,
        toAddress,
        amount,
        changeType,
        requestId,
        memo,
        token,
        chainId,
      });

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            requestId: result.requestId,
            privyTransactionId: result.coboTransactionId,
            coboTransactionId: result.coboTransactionId,
            status: result.status,
            message: changeType === 3 ? "Consume transfer submitted" : "Refund transfer submitted",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("transfer error:", error);
      return new Response(
        JSON.stringify({ 
          success: false,
          error: String(error) 
        }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/deposits/pending
   * 查询待处理/新增充值（mpx-trade 轮询用）
   * 
   * Query params:
   * - addresses: 钱包地址列表，逗号分隔
   * - since: 开始时间戳（毫秒），查询此时间之后的充值
   * - limit: 返回数量限制，默认 100
   */
  async getPendingDeposits(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const addressesParam = url.searchParams.get("addresses");
      const since = url.searchParams.get("since");
      const limit = parseInt(url.searchParams.get("limit") || "100");

      if (!addressesParam) {
        return new Response(
          JSON.stringify({ error: "Missing addresses parameter" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const addresses = addressesParam.split(",").map(a => a.trim()).filter(a => a);
      const sinceTimestamp = since ? parseInt(since) : null;

      const deposits = await this.transactionService.getPendingDeposits(
        addresses,
        sinceTimestamp,
        limit
      );

      // 🔥 将金额从原始单位转换为人类可读格式（Java 期望的格式）
      // 例如: 1000 (原始单位) -> "0.001" (人类可读, USDC 6位小数)
      const formattedDeposits = await Promise.all(deposits.map(async d => {
        // 获取代币小数位数
        const decimals = this.getTokenDecimals(d.token);
        // 转换为人类可读格式
        const rawAmount = BigInt(d.amount || '0');
        const divisor = BigInt(10 ** decimals);
        const wholePart = rawAmount / divisor;
        const fractionalPart = rawAmount % divisor;
        const humanReadableAmount = `${wholePart}.${fractionalPart.toString().padStart(decimals, '0')}`;

        // 🔥 如果txHash为null且是SOL，实时调用getSolanaDepositTransaction获取真实签名
        let txHash = d.txHash;
        if (!txHash && d.chainId === 'SOL') {
          try {
            const { getSolanaDepositTransaction } = await import('../routes/deposit-monitor');
            const rpcUrl = `https://rpc.ankr.com/solana/${this.env.ANKR_API_KEY}`;
            // 从tokenId提取mint地址（SOL_USDC -> USDC）
            const tokenSymbol = d.token.split('_')[1] || 'USDC';
            const tokenMintMap: Record<string, string> = {
              'USDC': 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
              'USDT': 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
            };
            const tokenMint = tokenMintMap[tokenSymbol];

            if (tokenMint && d.address) {
              txHash = await getSolanaDepositTransaction(rpcUrl, d.address, tokenMint);
              console.log(`[getPendingDeposits] 实时获取签名: ${txHash?.slice(0, 20)}... for deposit ${d.id}`);
            }
          } catch (err) {
            console.error(`[getPendingDeposits] 获取签名失败:`, err);
          }
        }

        // For SOL with no txHash: use a placeholder (Solana 64-char base58). For ETH/TRON: keep null, txHash IS in DB.
        const finalTxHash = txHash || (d.chainId === 'SOL' ? '1111111111111111111111111111111111111111111111111111111111111111' : null);

        return {
          ...d,
          amount: humanReadableAmount,
          txHash: finalTxHash,
          // 原始入金链网络 + 合约地址（direct 模式上账映射成 SOL_USDC，但这里回传用户实际充值的链/合约）
          chainNetwork: (d as any).sourceChainNetwork ?? null,
          contractAddress: (d as any).sourceContractAddress ?? null,
        };
      }));

      const lastDeposit = formattedDeposits[formattedDeposits.length - 1];
      // 注意：D1 中 created_at 存的是毫秒时间戳（数字），不是 Date 对象
      const nextCursor = formattedDeposits.length > 0 && lastDeposit && lastDeposit.createdAt
        ? (typeof lastDeposit.createdAt === 'number' ? lastDeposit.createdAt.toString() : lastDeposit.createdAt.getTime().toString())
        : null;

      return new Response(
        JSON.stringify({
          success: true,
          deposits: formattedDeposits,
          hasMore: formattedDeposits.length >= limit,
          nextCursor,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getPendingDeposits error:", error);
      return new Response(
        JSON.stringify({ 
          success: false,
          error: String(error) 
        }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/addresses/all
   * 获取所有钱包地址（mpx-trade 充值轮询用）
   * 返回所有已创建钱包的充值地址
   */
  async getAllAddresses(request: Request): Promise<Response> {
    try {
      // 从数据库查询所有钱包的地址
      const addresses = await this.transactionService.getAllWalletAddresses();

      return new Response(
        JSON.stringify({
          success: true,
          addresses: addresses,
          count: addresses.length,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getAllAddresses error:", error);
      return new Response(
        JSON.stringify({ 
          success: false,
          error: String(error) 
        }),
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

      // 查充值历史 = App 活跃信号，标记为热钱包
      this._executionCtx?.waitUntil(
        markWalletsHotForUser(this.env, userId).catch((err: any) =>
          console.error('[getDepositHistory] markWalletsHotForUser failed:', err))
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

      // 查提现历史 = App 活跃信号，标记为热钱包
      this._executionCtx?.waitUntil(
        markWalletsHotForUser(this.env, userId).catch((err: any) =>
          console.error('[getWithdrawalHistory] markWalletsHotForUser failed:', err))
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
   * POST /api/v1/webhooks/cobo
   * Cobo Webhook 回调处理
   * 
   * @param request - HTTP 请求
   * @param ctx - ExecutionContext，用于 waitUntil 后台任务
   */
  async handleWebhook(request: Request, ctx?: { waitUntil(promise: Promise<unknown>): void }): Promise<Response> {
    try {
      // 1. 获取签名相关 headers（注意：header 名称是小写！）
      const timestamp = request.headers.get('biz-timestamp');
      const signature = request.headers.get('biz-resp-signature');
      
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
      const { type: event_type, data } = webhookData;  // Cobo 使用 "type" 不是 "event_type"

      console.log("Received valid webhook:", JSON.stringify({ 
        event_type, 
        dataKeys: data ? Object.keys(data) : [] 
      }));

      // 保存 ctx 供后台任务使用
      this._executionCtx = ctx;

      // 5. 根据事件类型处理
      switch (event_type) {
        // 交易类事件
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

        // 余额更新事件（实时性更好）
        case "wallet.mpc.balance.updated":
          await this.handleBalanceUpdated(data);
          break;

        // 地址创建事件
        case "wallets.addresses.created":
          await this.handleAddressCreated(data);
          break;

        // 充值/提现暂停警告
        case "token.suspended.deposit":
          await this.handleTokenSuspended(data, 'deposit');
          break;

        case "token.suspended.withdraw":
          await this.handleTokenSuspended(data, 'withdraw');
          break;

        default:
          console.log("Unknown webhook event type:", event_type, "Full data:", JSON.stringify(webhookData).substring(0, 200));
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
   * POST /api/v1/callbacks/cobo
   * Cobo 交易回调处理 - 直接交易格式
   * 
   * 格式:
   * {
   *   "transaction_id": "xxx",
   *   "type": "Deposit" | "Withdrawal",
   *   "status": "PendingAuthorization" | "Completed" | "Failed" | ...,
   *   ...
   * }
   */
  async handleCallback(request: Request): Promise<Response> {
    try {
      // 1. 获取签名相关 headers
      const timestamp = request.headers.get('biz-timestamp');
      const signature = request.headers.get('biz-resp-signature');
      
      if (!timestamp || !signature) {
        console.error("Missing callback signature headers");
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
        console.error("Invalid callback signature");
        return new Response(
          JSON.stringify({ error: "Invalid signature" }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        );
      }

      // 4. 解析回调数据
      const tx = JSON.parse(rawBody);
      
      const {
        transaction_id,
        type: tx_type,  // "Deposit" | "Withdrawal"
        status,
        chain_id,
        token_id,
        asset_id,
        source,
        destination,
        transaction_hash,
        cobo_id,
        request_id
      } = tx;

      console.log(`📥 Cobo Callback: ${tx_type} ${transaction_id} - ${status}`);
      console.log("Callback data:", JSON.stringify({
        transaction_id,
        type: tx_type,
        status,
        chain_id,
        token_id,
        amount: destination?.account_output?.amount,
        to_address: destination?.account_output?.address
      }));

      // 5. 记录到 transaction_logs（先查后插入/更新，避免 D1 ON CONFLICT 问题）
      try {
        const eventType = `callback.${tx_type?.toLowerCase()}.${status?.toLowerCase()}`;
        const payloadJson = JSON.stringify(tx);
        
        // 检查是否已存在
        const existing = await this.db
          .select()
          .from(schema.transactionLogs)
          .where(eq(schema.transactionLogs.transactionId, transaction_id))
          .limit(1);

        if (existing.length > 0) {
          // 更新现有记录
          await this.db
            .update(schema.transactionLogs)
            .set({
              eventType,
              payload: payloadJson,
              processed: false
            })
            .where(eq(schema.transactionLogs.transactionId, transaction_id));
        } else {
          // 插入新记录
          await this.db.insert(schema.transactionLogs).values({
            transactionId: transaction_id,
            eventType,
            eventId: cobo_id || null,
            payload: payloadJson,
            processed: false,
            createdAt: new Date()
          });
        }
        console.log(`✅ Transaction ${transaction_id} logged successfully`);
      } catch (dbError) {
        console.error("Failed to log transaction:", dbError);
      }

      // 6. 根据交易类型和状态处理
      const amount = destination?.account_output?.amount || '0';
      const toAddress = destination?.account_output?.address || '';

      if (tx_type === 'Deposit') {
        console.log(`💰 Deposit: ${amount} ${token_id} to ${toAddress} - ${status}`);
        if (status === 'Completed') {
          console.log(`✅ Deposit completed: ${transaction_id}`);
          // TODO: 更新用户余额
        }
      } else if (tx_type === 'Withdrawal') {
        console.log(`💸 Withdrawal: ${amount} ${token_id} to ${toAddress} - ${status}`);
        switch (status) {
          case 'PendingAuthorization':
            console.log(`🔐 Withdrawal pending authorization: ${transaction_id}`);
            break;
          case 'Completed':
            console.log(`✅ Withdrawal completed: ${transaction_id}`);
            // TODO: 更新提现记录状态
            break;
          case 'Failed':
          case 'Rejected':
            console.log(`❌ Withdrawal ${status}: ${transaction_id}`);
            // TODO: 退还用户余额
            break;
        }
      }

      // Cobo 期望返回 "ok" 字符串
      return new Response("ok", { 
        status: 200, 
        headers: { "Content-Type": "text/plain" } 
      });
    } catch (error) {
      console.error("handleCallback error:", error);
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
    console.log("Transaction created:", JSON.stringify(data).substring(0, 500));
    
    const {
      transaction_id,
      type: transaction_type
    } = data;

    try {
      // 记录到 transaction_logs（使用正确的schema字段）
      await this.db.insert(schema.transactionLogs).values({
        transactionId: transaction_id,
        eventType: 'wallets.transaction.created',
        eventId: data.event_id || null,
        payload: JSON.stringify(data),
        processed: false,
        createdAt: new Date()
      }).onConflictDoUpdate({
        // 幂等键必须是 eventId（单笔交易有多个生命周期事件，transactionId 并不唯一，
        // 之前误用 transactionId 做冲突目标，线上从未真正生效——已产生重复行）
        target: schema.transactionLogs.eventId,
        set: {
          eventType: 'wallets.transaction.created',
          payload: JSON.stringify(data),
          processed: false
        }
      });

      console.log(`✅ Transaction ${transaction_id} created event logged`);
    } catch (error) {
      console.error('handleTransactionCreated error:', error);
    }
  }

  /**
   * 处理交易更新事件
   */
  private async handleTransactionUpdated(data: any): Promise<void> {
    console.log("Transaction updated:", JSON.stringify(data).substring(0, 500));
    
    const {
      transaction_id,
      status,
      confirmed_num
    } = data;

    try {
      // 检查是否已有记录
      const existingLogs = await this.db
        .select()
        .from(schema.transactionLogs)
        .where(eq(schema.transactionLogs.transactionId, transaction_id))
        .limit(1);

      if (existingLogs.length > 0) {
        // 更新现有记录
        await this.db
          .update(schema.transactionLogs)
          .set({
            payload: JSON.stringify(data),
            processed: false
          })
          .where(eq(schema.transactionLogs.transactionId, transaction_id));

        console.log(`✅ Transaction ${transaction_id} updated: ${status} (${confirmed_num} confirmations)`);
      } else {
        // 创建新记录（如果之前的created事件丢失）
        await this.db.insert(schema.transactionLogs).values({
          transactionId: transaction_id,
          eventType: 'wallets.transaction.updated',
          eventId: data.event_id || null,
          payload: JSON.stringify(data),
          processed: false,
          createdAt: new Date()
        }).onConflictDoNothing();
        console.log(`✅ Transaction ${transaction_id} created from update event`);
      }
    } catch (error) {
      console.error('handleTransactionUpdated error:', error);
    }
  }

  /**
   * 处理交易成功事件（充值确认）
   */
  private async handleTransactionSucceeded(data: any): Promise<void> {
    console.log("Transaction succeeded:", JSON.stringify(data).substring(0, 500));
    
    const {
      transaction_id,
      wallet_id,
      type: transaction_type,
      status,
      source,
      destination,
      chain_id,
      token_id,
      fee,
      confirmed_num,
      transaction_hash
    } = data;

    // 提取充值金额和地址
    const depositAddress = destination?.address;
    const depositAmount = destination?.amount;
    // source.addresses 是数组，取第一个
    const sourceAddress = source?.addresses?.[0] || source?.address;

    console.log("Transaction details:", JSON.stringify({
      transaction_type,
      depositAddress,
      depositAmount,
      token_id,
      chain_id
    }));

    // 如果是充值交易
    if (transaction_type === "Deposit") {
      if (!depositAddress || !depositAmount) {
        console.error("Missing deposit address or amount:", { depositAddress, depositAmount });
        return;
      }

      await this.transactionService.processDeposit({
        txHash: transaction_hash,
        chainId: chain_id,
        tokenId: token_id,
        fromAddress: sourceAddress || 'unknown',
        toAddress: depositAddress,
        amount: depositAmount,
        confirmations: confirmed_num,
        status: status === 'Completed' ? 'confirmed' : 'pending',
        walletId: wallet_id // 传递 wallet_id 用于查询用户
      });

      // 🔥 自动归集到 Solana USDC - 使用 waitUntil 后台执行
      const depositChainId = chain_id || token_id?.split('_')[0];
      const isAlreadyTargetToken = token_id === 'SOL_USDC';
      
      if (isAlreadyTargetToken) {
        console.log(`[Auto-Consolidation] Skip: Already SOL_USDC`);
        return;
      }
      
      // 使用 waitUntil 在后台执行归集任务（不阻塞 webhook 响应）
      console.log(`[Auto-Consolidation] Scheduling: ${depositAmount} ${token_id}`);
      
      const consolidationTask = this.performAutoConsolidation({
        wallet_id,
        depositAddress,
        depositAmount,
        token_id,
        depositChainId,
        depositId: transaction_id,
        transactionId: transaction_id,
      }).then(() => {
        console.log(`[Auto-Consolidation] ✅ Completed successfully`);
      }).catch(error => {
        console.error(`[Auto-Consolidation] ❌ Error:`, error);
      });
      
      // 如果有 ExecutionContext，使用 waitUntil 确保任务完成
      if (this._executionCtx) {
        this._executionCtx.waitUntil(consolidationTask);
        console.log(`[Auto-Consolidation] Task scheduled with waitUntil`);
      } else {
        // 没有 ctx 时同步等待（fallback）
        console.log(`[Auto-Consolidation] No ctx, waiting synchronously`);
        await consolidationTask;
      }
    }
  }

  /**
   * 执行自动归集（异步后台任务，不阻塞 webhook 响应）
   * 
   * 归集策略：
   * 1. Solana 链充值 → 直接转账到用户 Solana USDC 地址（或 swap）
   * 2. 非 Solana 链充值 → 使用 DeBridge 跨链桥接到 Solana USDC
   *    - ETH/BSC/ARB/Base → Solana（一跳）
   *    - TRON → BSC → Solana（两跳，BSC gas费更低）
   */
  private async performAutoConsolidation(params: {
    wallet_id: string;
    depositAddress: string;
    depositAmount: string;
    token_id: string;
    depositChainId: string;
    depositId?: string;
    transactionId?: string;
  }): Promise<void> {
    const { wallet_id, depositAddress, depositAmount, token_id, depositChainId, depositId, transactionId } = params;
    
    console.log(`[Auto-Consolidation] Starting: ${depositAmount} ${token_id} from ${depositChainId}`);
    console.log(`[Auto-Consolidation] Looking up wallet_id: ${wallet_id}`);
    
    try {
      // 通过 wallet_id 查找用户信息
      const walletInfo = await this.db
        .select()
        .from(schema.coboWallets)
        .where(eq(schema.coboWallets.walletId, wallet_id))
        .limit(1);

      console.log(`[Auto-Consolidation] Wallet query result:`, walletInfo);

      if (walletInfo.length === 0 || !walletInfo[0]) {
        console.warn(`[Auto-Consolidation] ⚠️ No wallet found for wallet_id ${wallet_id}`);
        return;
      }
      
      const userId = walletInfo[0].userId;
      console.log(`[Auto-Consolidation] Found wallet, user_id: ${userId}`);

      // 获取 Solana USDC 充值地址（从 cobo_addresses 表）
      console.log(`[Auto-Consolidation] Querying Solana address for wallet_id: ${wallet_id}`);
      const solanaMapping = await this.db
        .select()
        .from(schema.coboAddresses)
        .where(
          and(
            eq(schema.coboAddresses.walletId, wallet_id),
            eq(schema.coboAddresses.chainId, 'SOL')
          )
        )
        .limit(1);

      console.log(`[Auto-Consolidation] Solana address query result:`, solanaMapping);

      if (solanaMapping.length === 0 || !solanaMapping[0]) {
        console.warn(`[Auto-Consolidation] ⚠️ No Solana address found for wallet ${wallet_id}`);
        return;
      }

      const solanaAddress = solanaMapping[0].address;
      console.log(`[Auto-Consolidation] Solana address: ${solanaAddress}, user_id: ${userId}`);
      
      // 获取用户的 BSC 地址（用于两跳桥接中转）
      const bscMapping = await this.db
        .select()
        .from(schema.coboAddresses)
        .where(
          and(
            eq(schema.coboAddresses.walletId, wallet_id),
            eq(schema.coboAddresses.chainId, 'BSC_BNB')
          )
        )
        .limit(1);
      
      const bscAddress = bscMapping.length > 0 ? bscMapping[0]?.address : undefined;
      console.log(`[Auto-Consolidation] BSC address for two-hop: ${bscAddress || 'not found'}`);
      
      // 提取基础代币名称和链名称
      const parts = token_id.split('_');
      const chainName = parts[0] || 'UNKNOWN'; // ETH, TRON, SOL, BSC, ARB, etc.
      const baseToken = (parts.length > 1 ? parts[1] : parts[0]) || 'UNKNOWN'; // USDT, USDC, etc.
      
      const isSolanaChain = depositChainId === 'SOL' || depositChainId === 'Solana' || chainName === 'SOL';
      
      if (isSolanaChain) {
        // ======== Solana 链充值：直接转账（或 swap）========
        console.log(`[Auto-Consolidation] Solana chain deposit - direct transfer`);
        
        const requestId = `AC-${Date.now()}-${userId?.substring(0, 8) || 'unknown'}`;
        
        // 如果充值的就是 USDC，直接记录余额
        if (baseToken === 'USDC') {
          console.log(`[Auto-Consolidation] ✅ Already USDC, updating balance directly`);
          await this.updateUserBalance(userId!, depositAmount);
          return;
        }
        
        // 如果是 USDT 或其他代币，需要 swap（这里暂时使用转账作为占位符）
        console.log(`[Auto-Consolidation] Transferring ${depositAmount} ${token_id} to ${solanaAddress}`);
        
        const transferResponse = await this.httpClient.post<{
          transaction_id: string;
          status: string;
        }>('/transactions/transfer', {
          request_id: requestId,
          source: {
            source_type: 'Org-Controlled',
            wallet_id: wallet_id
          },
          token_id: token_id,
          destination: {
            destination_type: 'Address',
            account_output: {
              address: solanaAddress,
              amount: depositAmount
            }
          },
          category_names: [],
          description: `Auto-consolidation: Transfer ${depositAmount} ${token_id}`,
          fee: {
            fee_type: 'Fixed',
            token_id: token_id,
            fee_amount: 'auto'
          }
        });
        
        console.log(`[Auto-Consolidation] ✅ Solana transfer initiated:`, transferResponse);
        
      } else {
        // ======== 非 Solana 链充值：记录待桥接请求，由 Cron 处理 ========
        console.log(`[Auto-Consolidation] Non-Solana deposit - saving bridge request for Cron`);
        console.log(`[Auto-Consolidation] Source: ${chainName} ${baseToken}, Amount: ${depositAmount}`);
        console.log(`[Auto-Consolidation] Destination: Solana USDC ${solanaAddress}`);
        
        // 检查最小桥接金额（$10 USD）
        const MIN_BRIDGE_AMOUNT_USD = 10; // $10 USD
        const amountFloat = parseFloat(depositAmount);
        
        console.log(`[Auto-Consolidation] Amount check: ${amountFloat} USD (min: ${MIN_BRIDGE_AMOUNT_USD} USD)`);
        
        if (amountFloat < MIN_BRIDGE_AMOUNT_USD) {
          console.warn(`[Auto-Consolidation] ⚠️ Amount too small for bridge: ${amountFloat} < ${MIN_BRIDGE_AMOUNT_USD} USD`);
          console.warn(`[Auto-Consolidation] Storing as pending consolidation for later batch`);
          
          // 记录待归集的小额充值，等累积到足够金额再桥接
          await this.db.insert(schema.transactionLogs).values({
            transactionId: transactionId || `pending-${Date.now()}`,
            eventType: 'pending_consolidation',
            eventId: depositId || null,
            payload: JSON.stringify({
              type: 'pending_consolidation',
              reason: 'amount_too_small',
              userId,
              tokenId: token_id,
              chainId: chainName,
              amount: depositAmount,
              fromAddress: depositAddress,
              targetAddress: solanaAddress,
              minimumRequired: MIN_BRIDGE_AMOUNT_USD.toString()
            }),
            processed: false,
            createdAt: new Date()
          }).onConflictDoNothing();
          
          return;
        }
        
        // 只记录桥接请求，不获取 quote（quote 有时效性，在 Cron 里获取）
        try {
          const { needsTwoHopBridge } = await import('../services/debridgeService');
          
          // 检查是否需要两跳桥接（TRON → BSC → SOL）
          const requiresTwoHop = needsTwoHopBridge(chainName, 'SOL');
          
          // 如果需要两跳但没有 BSC 地址，记录错误
          if (requiresTwoHop && !bscAddress) {
            console.error(`[Auto-Consolidation] ❌ Two-hop bridge requires BSC address but not found`);
            return;
          }
          
          // Token decimals 映射（各链上的 USDT/USDC 小数位不同！）
          // BSC USDT/USDC = 18 decimals
          // ETH/TRON/SOL USDT = 6 decimals
          // SOL USDC = 6 decimals
          const getTokenDecimals = (chain: string, token: string): number => {
            if (chain === 'BSC' || chain === 'BSC_BNB') {
              return 18; // BSC 上的 USDT/USDC 都是 18 位小数
            }
            if (token === 'USDT' || token === 'USDC') {
              return 6; // ETH/TRON/SOL 上的 USDT/USDC 是 6 位小数
            }
            return 18; // 原生代币通常是 18 位
          };
          
          // 将 Cobo 返回的人类可读金额转换为最小单位
          const decimals = getTokenDecimals(chainName, baseToken);
          const amountInMinUnits = Math.floor(parseFloat(depositAmount) * Math.pow(10, decimals)).toString();
          
          console.log(`[Auto-Consolidation] Amount conversion: ${depositAmount} → ${amountInMinUnits} (${chainName} ${baseToken} = ${decimals} decimals)`);
          
          // 生成订单 ID
          const orderId = `BRIDGE-${Date.now()}-${userId?.substring(0, 8) || 'unknown'}`;
          
          // 两跳桥接时：第一跳目标是 BSC，目标地址是 BSC 地址
          // 单跳桥接时：直接到 SOL，目标地址是 Solana 地址
          const firstHopDestChain = requiresTwoHop ? 'BSC' : 'SOL';
          const firstHopDestToken = requiresTwoHop ? baseToken : 'USDC'; // 第一跳保持同 token
          const firstHopDestAddress = requiresTwoHop ? bscAddress! : solanaAddress;
          
          console.log(`[Auto-Consolidation] Bridge routing:`, {
            requiresTwoHop,
            firstHop: `${chainName} → ${firstHopDestChain}`,
            firstHopDestAddress,
            finalDestination: requiresTwoHop ? `BSC → SOL (${solanaAddress})` : 'direct',
          });
          
          // 保存桥接请求到数据库（状态为 pending_quote，等 Cron 获取 quote）
          await this.db.insert(schema.bridgeOrders).values({
            orderId: orderId,
            userId: userId!,
            sourceChain: chainName,
            sourceToken: baseToken,
            sourceAmount: amountInMinUnits,
            sourceAddress: depositAddress,
            destinationChain: firstHopDestChain, // 两跳时第一跳目标是 BSC
            destinationToken: firstHopDestToken,
            destinationAddress: firstHopDestAddress, // 两跳时使用 BSC 地址
            expectedAmount: null, // Cron 获取 quote 后填充
            type: 'consolidation',
            status: 'pending_quote', // 新状态：等待获取 quote
            isTwoHop: requiresTwoHop,
            firstHopOrderId: null,
            secondHopOrderId: requiresTwoHop ? solanaAddress : null, // 存储最终 Solana 地址
            currentHop: 1,
            coboDepositId: depositId || null,
            retryCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
          }).onConflictDoNothing();
          
          console.log(`[Auto-Consolidation] ✅ Bridge request saved:`, {
            orderId,
            sourceChain: chainName,
            sourceToken: baseToken,
            amount: depositAmount,
            requiresTwoHop,
            intermediateAddress: bscAddress,
          });
          
          console.log(`[Auto-Consolidation] ✅ Waiting for Cron to get quote and execute bridge`);
          
        } catch (bridgeError) {
          console.error(`[Auto-Consolidation] ❌ Error saving bridge request:`, bridgeError);
          
          // 记录错误
          await this.db.insert(schema.transactionLogs).values({
            transactionId: `bridge-error-${Date.now()}`,
            eventType: 'consolidation_error',
            eventId: depositId || null,
            payload: JSON.stringify({
              type: 'consolidation_error',
              error: bridgeError instanceof Error ? bridgeError.message : String(bridgeError),
              userId,
              tokenId: token_id,
              chainId: chainName,
              amount: depositAmount,
              fromAddress: depositAddress,
            }),
            processed: false,
            createdAt: new Date()
          }).onConflictDoNothing();
        }
      }
      
    } catch (error) {
      console.error(`[Auto-Consolidation] ❌ Failed:`, error);
      throw error; // 重新抛出错误以便上层 catch 捕获
    }
  }

  /**
   * 更新用户 Solana USDC 余额
   */
  private async updateUserBalance(userId: string, amount: string): Promise<void> {
    const tokenId = 'SOL_USDC';
    const chainId = 'SOL';

    // 查询现有余额
    const existingBalance = await this.db
      .select()
      .from(schema.userBalances)
      .where(
        and(
          eq(schema.userBalances.userId, userId),
          eq(schema.userBalances.tokenId, tokenId)
        )
      )
      .limit(1);

    if (existingBalance.length > 0 && existingBalance[0]) {
      // 更新余额
      const currentBalance = BigInt(existingBalance[0].balance);
      const addAmount = BigInt(amount);
      const newBalance = (currentBalance + addAmount).toString();

      await this.db
        .update(schema.userBalances)
        .set({
          balance: newBalance,
          lastUpdated: new Date(),
        })
        .where(
          and(
            eq(schema.userBalances.userId, userId),
            eq(schema.userBalances.tokenId, tokenId)
          )
        );

      console.log(`[Auto-Consolidation] Balance updated: ${existingBalance[0].balance} + ${amount} = ${newBalance}`);
    } else {
      // 创建新余额记录
      await this.db.insert(schema.userBalances).values({
        userId,
        tokenId,
        chainId,
        balance: amount,
        frozenBalance: '0',
        lastUpdated: new Date(),
      });

      console.log(`[Auto-Consolidation] New balance created: ${amount}`);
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
      error_message
    } = data;

    // 如果是提现交易失败
    if (transaction_type === "withdrawal") {
      await this.transactionService.processWithdrawal({
        coboTxId: transaction_id,
        status: "failed",
        failReason: error_message
      });
    }
  }

  /**
   * 处理余额更新事件
   * 比 transaction.succeeded 更实时，直接反映链上余额变化
   */
  private async handleBalanceUpdated(data: any): Promise<void> {
    try {
      const { wallet_id, token_id, balance } = data;
      console.log(`[Balance Updated] ${token_id}: ${balance} (Wallet: ${wallet_id})`);
      
      // 可以在这里触发前端实时余额刷新通知
      // TODO: 通过 WebSocket 或 SSE 推送给前端
    } catch (error) {
      console.error('[Balance Updated] Error:', error);
    }
  }

  /**
   * 处理地址创建事件
   * 确认充值地址创建成功
   */
  private async handleAddressCreated(data: any): Promise<void> {
    try {
      const { addresses, wallet_id, chain_id } = data;
      console.log(`[Address Created] Chain: ${chain_id}, Count: ${addresses?.length}, Wallet: ${wallet_id}`);
      
      // 记录地址创建成功
      if (addresses && addresses.length > 0) {
        addresses.forEach((addr: any) => {
          console.log(`  ✅ Address: ${addr.address} (Encoding: ${addr.encoding})`);
        });
      }
    } catch (error) {
      console.error('[Address Created] Error:', error);
    }
  }

  /**
   * 处理代币暂停事件（充值或提现暂停）
   * ⚠️ 重要：需要通知用户和管理员
   */
  private async handleTokenSuspended(data: any, type: 'deposit' | 'withdraw'): Promise<void> {
    try {
      const { token_id, chain_id, reason } = data;
      const action = type === 'deposit' ? '充值' : '提现';
      
      console.warn(`⚠️ [Token Suspended] ${action}已暂停: ${token_id} (${chain_id})`);
      console.warn(`   原因: ${reason || '未知'}`);
      
      // TODO: 发送警报通知
      // 1. 记录到数据库
      // 2. 发送邮件/短信通知管理员
      // 3. 前端显示暂停提示
      
      await this.db.insert(schema.transactionLogs).values({
        transactionId: `suspended_${token_id}_${Date.now()}`,
        eventType: `token.suspended.${type}`,
        eventId: null,
        payload: JSON.stringify({
          type: 'system_alert',
          status: 'warning',
          token_id,
          chain_id,
          reason,
          timestamp: Date.now()
        }),
        processed: false,
        createdAt: new Date()
      });
    } catch (error) {
      console.error('[Token Suspended] Error:', error);
    }
  }

  /**
   * POST /api/v1/wallets/create
   * 创建 MPC 组织控制钱包
   */
  async createWallet(request: Request): Promise<Response> {
    try {
      const body = await request.json() as { name?: string; vaultId?: string; enableAutoSweep?: boolean };
      const { name, vaultId, enableAutoSweep } = body;

      if (!name || !vaultId) {
        return new Response(
          JSON.stringify({ error: "Missing required parameters: name, vaultId" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const result = await this.walletService.createMpcWallet({
        name,
        vaultId,
        enableAutoSweep: enableAutoSweep || false,
      });

      return new Response(
        JSON.stringify({
          success: true,
          data: result,
        }),
        { status: 201, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("createWallet error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/wallets/:walletId
   * 查询钱包详情
   */
  async getWallet(request: Request, walletId: string): Promise<Response> {
    try {
      if (!walletId) {
        return new Response(
          JSON.stringify({ error: "Missing walletId" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const result = await this.walletService.getWalletById(walletId);

      return new Response(
        JSON.stringify({
          success: true,
          data: result,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getWallet error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/wallets/list
   * 列出所有钱包
   */
  async listWallets(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const walletType = url.searchParams.get("walletType") || undefined;
      const walletSubtype = url.searchParams.get("walletSubtype") || undefined;
      const limit = url.searchParams.get("limit") ? parseInt(url.searchParams.get("limit")!) : undefined;
      const before = url.searchParams.get("before") || undefined;
      const after = url.searchParams.get("after") || undefined;

      const result = await this.walletService.listWallets({
        walletType,
        walletSubtype,
        limit,
        before,
        after,
      });

      return new Response(
        JSON.stringify({
          success: true,
          data: result,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("listWallets error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * POST /api/v1/addresses/create
   * 为钱包创建新地址
   */
  async createAddresses(request: Request): Promise<Response> {
    try {
      const body = await request.json() as { walletId?: string; chainId?: string; count?: number };
      const { walletId, chainId, count } = body;

      if (!walletId || !chainId) {
        return new Response(
          JSON.stringify({ error: "Missing required parameters: walletId, chainId" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const result = await this.walletService.createWalletAddresses({
        walletId,
        chainId,
        count: count || 1,
      });

      return new Response(
        JSON.stringify({
          success: true,
          data: result,
        }),
        { status: 201, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("createAddresses error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/transactions
   * 查询交易列表（支持充值状态跟踪）
   * 
   * Query Parameters:
   * - walletIds: 钱包ID列表（逗号分隔）
   * - chainIds: 链ID列表（逗号分隔）
   * - tokenIds: 代币ID列表（逗号分隔）
   * - types: 交易类型（Deposit, Withdraw）
   * - statuses: 状态（Confirming, Completed, Failed）
   * - addresses: 地址列表（逗号分隔）
   * - transactionHashes: 交易哈希列表（逗号分隔）
   * - limit: 限制数量（默认20）
   * - before/after: 分页游标
   */
  async getTransactions(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      
      // 解析查询参数
      const walletIds = url.searchParams.get("walletIds")?.split(',');
      const chainIds = url.searchParams.get("chainIds")?.split(',');
      const tokenIds = url.searchParams.get("tokenIds")?.split(',');
      const types = url.searchParams.get("types")?.split(',');
      const statuses = url.searchParams.get("statuses")?.split(',');
      const addresses = url.searchParams.get("addresses")?.split(',');
      const transactionHashes = url.searchParams.get("transactionHashes")?.split(',');
      const limit = url.searchParams.get("limit") ? parseInt(url.searchParams.get("limit")!) : 20;
      const before = url.searchParams.get("before") || undefined;
      const after = url.searchParams.get("after") || undefined;

      const result = await this.walletService.listTransactions({
        walletIds,
        chainIds,
        tokenIds,
        types,
        statuses,
        addresses,
        transactionHashes,
        limit,
        before,
        after,
      });

      return new Response(
        JSON.stringify({
          success: true,
          data: result,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getTransactions error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/transactions/:transactionId
   * 查询单个交易详情
   */
  async getTransactionById(request: Request, transactionId: string): Promise<Response> {
    try {
      if (!transactionId) {
        return new Response(
          JSON.stringify({ error: "Missing transactionId" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      const result = await this.walletService.getTransactionById(transactionId);

      return new Response(
        JSON.stringify({
          success: true,
          data: result,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getTransactionById error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/wallet
   * 查询用户的钱包信息
   */
  async getUserWallet(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const userId = url.searchParams.get("userId");

      if (!userId) {
        return new Response(
          JSON.stringify({ error: "Missing userId" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      // 查钱包信息 = App 活跃信号，标记为热钱包
      this._executionCtx?.waitUntil(
        markWalletsHotForUser(this.env, userId).catch((err: any) =>
          console.error('[getUserWallet] markWalletsHotForUser failed:', err))
      );

      // 从数据库查询用户的钱包
      const userWallets = await this.db
        .select()
        .from(schema.coboWallets)
        .where(eq(schema.coboWallets.userId, userId))
        .limit(1);

      if (userWallets.length === 0) {
        return new Response(
          JSON.stringify({
            success: true,
            data: { walletId: null, message: "No wallet found for user" }
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const wallet = userWallets[0]!;

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            walletId: wallet.walletId,
            walletName: wallet.walletName,
            walletType: wallet.walletType,
            walletSubtype: wallet.walletSubtype,
            status: wallet.status
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getUserWallet error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * POST /api/v1/wallet/create
   * 为用户创建新钱包并生成 SOL 充值地址
   * 
   * 请求参数:
   * - userId: 用户ID（必填，Java端传 tradeAccountId）
   * - walletName: 钱包名称（可选）
   * - vaultId: Vault ID（可选，默认使用环境变量）
   * - chainId: 链ID（可选，默认 SOL）
   * 
   * 返回:
   * - walletAddress: SOL 充值地址
   * - tradeAccountId: 交易账户ID（即 userId）
   * - walletId: Cobo 钱包ID
   */
  async createUserWallet(request: Request): Promise<Response> {
    try {
      const body = await request.json() as { userId?: string; walletName?: string; vaultId?: string; chainId?: string };
      const { userId, walletName, vaultId, chainId = "SOL" } = body;

      if (!userId) {
        return new Response(
          JSON.stringify({ 
            code: 400,
            msg: "Missing userId",
            success: false,
            error: "Missing userId" 
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      // 1. 先通过 userId 查询用户是否已有钱包
      const existingWallet = await this.db
        .select()
        .from(schema.coboWallets)
        .where(eq(schema.coboWallets.userId, userId))
        .limit(1);

      if (existingWallet.length > 0) {
        // 用户已有钱包，查询该钱包的充值地址
        const existingAddress = await this.db
          .select()
          .from(schema.coboAddresses)
          .where(eq(schema.coboAddresses.walletId, existingWallet[0]!.walletId))
          .limit(1);

        if (existingAddress.length > 0) {
          // 已有地址，直接返回
          return new Response(
            JSON.stringify({
              code: 200,
              msg: "操作成功",
              success: true,
              data: {
                walletAddress: existingAddress[0]!.address,
                tradeAccountId: userId,
                walletId: existingWallet[0]!.walletId,
                walletName: existingWallet[0]!.walletName || `wallet_${userId}`,
                walletType: existingWallet[0]!.walletType || "Custodial",
                isNew: false,
                message: "User already has a wallet address"
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
      }

      // 2. 用户没有钱包，或有钱包但没有地址，需要创建
      let walletId: string;

      if (existingWallet.length > 0) {
        walletId = existingWallet[0]!.walletId;
      } else {
        // 3. 创建新钱包
        const defaultVaultId = vaultId || process.env.COBO_DEFAULT_VAULT_ID;
        
        if (!defaultVaultId) {
          return new Response(
            JSON.stringify({ 
              code: 400,
              msg: "No Vault ID provided and COBO_DEFAULT_VAULT_ID not configured",
              success: false,
              error: "No Vault ID configured" 
            }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }

        // 创建钱包
        const walletResult = await this.walletService.createMpcWallet({
          name: walletName || `wallet_${userId}`,
          vaultId: defaultVaultId,
          enableAutoSweep: false,
        });

        walletId = walletResult.wallet_id;

        // 保存用户关联
        await this.db
          .update(schema.coboWallets)
          .set({ userId })
          .where(eq(schema.coboWallets.walletId, walletId));
      }

      // 4. 创建 SOL 充值地址
      const addressResult = await this.walletService.getOrCreateDepositAddress(
        userId,
        chainId,
        walletId
      );

      // 查询钱包信息以获取 walletName 和 walletType
      const walletInfo = await this.db
        .select()
        .from(schema.coboWallets)
        .where(eq(schema.coboWallets.walletId, walletId))
        .limit(1);

      return new Response(
        JSON.stringify({
          code: 200,
          msg: "操作成功",
          success: true,
          data: {
            walletAddress: addressResult.address,
            tradeAccountId: userId,
            walletId: walletId,
            // 向后兼容字段
            walletName: walletInfo[0]?.walletName || walletName || `wallet_${userId}`,
            walletType: walletInfo[0]?.walletType || "Custodial",
            isNew: true
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("createUserWallet error:", error);
      return new Response(
        JSON.stringify({ 
          code: 500,
          msg: String(error),
          success: false,
          error: String(error) 
        }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * POST /api/v1/test/auto-consolidation
   * 测试自动归集功能
   */
  async testAutoConsolidation(request: Request): Promise<Response> {
    try {
      const body = await request.json() as {
        wallet_id?: string;
        depositAddress?: string;
        depositAmount?: string;
        token_id?: string;
        depositChainId?: string;
      };

      const {
        wallet_id = "f39263e2-da88-4be6-a30c-d23b6325cf09",
        depositAddress = "G16xFL3HnDSxPY3prX2XA5SsoZW5vRVzn51bthggXwkP",
        depositAmount = "2",
        token_id = "SOL_USDT",
        depositChainId = "SOL"
      } = body;

      console.log(`[Test] Starting auto-consolidation test with params:`, {
        wallet_id,
        depositAddress,
        depositAmount,
        token_id,
        depositChainId
      });

      // 调用自动归集函数
      await this.performAutoConsolidation({
        wallet_id,
        depositAddress,
        depositAmount,
        token_id,
        depositChainId
      });

      return new Response(
        JSON.stringify({
          success: true,
          message: "Auto-consolidation test completed, check logs for details"
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("[Test] Auto-consolidation test error:", error);
      return new Response(
        JSON.stringify({ 
          success: false,
          error: String(error),
          stack: error instanceof Error ? error.stack : undefined
        }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/test/cobo-quote
   * 直接测试 Cobo Quote API
   */
  async testCoboQuote(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const wallet_id = url.searchParams.get("wallet_id") || "f39263e2-da88-4be6-a30c-d23b6325cf09";
      const pay_token_id = url.searchParams.get("pay_token_id") || "SOL_USDT";
      const receive_token_id = url.searchParams.get("receive_token_id") || "SOL_USDC";
      const pay_amount = url.searchParams.get("pay_amount") || "2";

      console.log(`[Test Quote] Requesting quote:`, {
        wallet_id,
        pay_token_id,
        receive_token_id,
        pay_amount
      });

      const quoteResponse = await this.httpClient.get<{
        quote_id: string;
        pay_token_id: string;
        pay_amount: string;
        receive_token_id: string;
        receive_amount: string;
        fee_token_id: string;
        fee_amount: string;
        min_receive_amount?: string;
        max_pay_amount?: string;
        quote_expired_timestamp: number;
      }>(`/swaps/quote?wallet_id=${wallet_id}&pay_token_id=${pay_token_id}&receive_token_id=${receive_token_id}&pay_amount=${pay_amount}`);

      return new Response(
        JSON.stringify({
          success: true,
          data: quoteResponse,
          analysis: {
            hasValidAmounts: quoteResponse.pay_amount !== '0' && quoteResponse.receive_amount !== '0',
            expiresAt: new Date(quoteResponse.quote_expired_timestamp).toISOString(),
            timeUntilExpiry: `${Math.round((quoteResponse.quote_expired_timestamp - Date.now()) / 1000)}s`
          }
        }, null, 2),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("[Test Quote] Error:", error);
      return new Response(
        JSON.stringify({ 
          success: false,
          error: String(error),
          stack: error instanceof Error ? error.stack : undefined
        }, null, 2),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/cobo/chains
   * 查询 Cobo 支持的所有链
   */
  async getChains(request: Request): Promise<Response> {
    try {
      const response = await this.httpClient.get<{
        data: Array<{
          chain_id: string;
          symbol: string;
          chain_identifier: string;
          icon_url?: string;
        }>;
      }>('/wallets/chains', {
        limit: 500,
      });

      return new Response(
        JSON.stringify({
          success: true,
          chains: response.data,
          total: response.data.length,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getChains error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  /**
   * GET /api/v1/cobo/enabled-chains
   * 查询已启用的链
   */
  async getEnabledChains(request: Request): Promise<Response> {
    try {
      const response = await this.httpClient.get<{
        data: Array<{
          chain_id: string;
          symbol: string;
        }>;
      }>('/wallets/enabled_chains');

      return new Response(
        JSON.stringify({
          success: true,
          chains: response.data,
          total: response.data.length,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("getEnabledChains error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }
  }
}

