import { CoboHttpClient } from "../services/cobo/http-client";
import { WalletService } from "../services/cobo/wallet.service";
import { TransactionService } from "../services/cobo/transaction.service";
import type { D1Database } from "@cloudflare/workers-types";
import { drizzle } from "drizzle-orm/d1";
import { eq, and } from "drizzle-orm";
import * as schema from "../database/cobo-schema";

/**
 * Cobo API 路由处理器
 */
export class CoboApiHandler {
  private httpClient: CoboHttpClient;
  private walletService: WalletService;
  private transactionService: TransactionService;
  private db: ReturnType<typeof drizzle>;

  constructor(d1: D1Database, env: {
    COBO_API_KEY?: string;
    COBO_API_SECRET?: string;
    COBO_WEBHOOK_PUBKEY?: string;
    COBO_ENV?: string;
  }) {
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
   * POST /api/v1/webhooks/cobo
   * Cobo Webhook 回调处理
   */
  async handleWebhook(request: Request): Promise<Response> {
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
   * 处理交易创建事件
   */
  private async handleTransactionCreated(data: any): Promise<void> {
    console.log("Transaction created:", JSON.stringify(data).substring(0, 500));
    
    const {
      transaction_id,
      type: transaction_type,
      wallet_id,
      token_id,
      destination,
      source
    } = data;

    try {
      // 查找用户（通过充值地址或提现地址）
      const address = destination?.address || source?.address;
      if (!address) {
        console.log("No address found in transaction, skipping user lookup");
        return;
      }

      const userMapping = await this.db
        .select()
        .from(schema.userDepositAddresses)
        .where(eq(schema.userDepositAddresses.address, address))
        .limit(1);

      const userId = userMapping.length > 0 ? userMapping[0].userId : 'system';

      // 记录到 transaction_logs
      await this.db.insert(schema.transactionLogs).values({
        userId,
        transactionId: transaction_id,
        type: transaction_type?.toLowerCase() || 'unknown',
        status: 'created',
        metadata: JSON.stringify({
          walletId: wallet_id,
          tokenId: token_id,
          destination: destination?.address,
          source: source?.address,
          amount: destination?.amount || source?.amount
        }),
        createdAt: new Date()
      });

      console.log(`✅ Transaction ${transaction_id} created (User: ${userId})`);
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
      confirmed_num,
      transaction_hash
    } = data;

    try {
      // 更新 transaction_logs 中的状态
      const existingLogs = await this.db
        .select()
        .from(schema.transactionLogs)
        .where(eq(schema.transactionLogs.transactionId, transaction_id))
        .limit(1);

      if (existingLogs.length > 0) {
        const log = existingLogs[0];
        const metadata = log.metadata ? JSON.parse(log.metadata) : {};
        
        await this.db
          .update(schema.transactionLogs)
          .set({
            status: status?.toLowerCase() || 'pending',
            metadata: JSON.stringify({
              ...metadata,
              confirmedNum: confirmed_num,
              transactionHash: transaction_hash,
              lastUpdated: new Date().toISOString()
            })
          })
          .where(eq(schema.transactionLogs.transactionId, transaction_id));

        console.log(`✅ Transaction ${transaction_id} updated: ${status} (${confirmed_num} confirmations)`);
      } else {
        console.log(`Transaction ${transaction_id} not found in logs, skipping update`);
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
    const sourceAddress = source?.address;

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

      // 🔥 自动归集到 Solana USDC - 异步处理，不阻塞 webhook 响应
      const depositChainId = chain_id || token_id?.split('_')[0];
      const isAlreadyTargetToken = token_id === 'SOL_USDC';
      
      if (isAlreadyTargetToken) {
        console.log(`[Auto-Consolidation] Skip: Already SOL_USDC`);
        return;
      }
      
      // 启动异步归集任务，不等待完成
      console.log(`[Auto-Consolidation] Scheduling: ${depositAmount} ${token_id}`);
      this.performAutoConsolidation({
        wallet_id,
        depositAddress,
        depositAmount,
        token_id,
        depositChainId
      }).catch(error => {
        console.error(`[Auto-Consolidation] Background task error:`, error);
      });
    }
  }

  /**
   * 执行自动归集（异步后台任务，不阻塞 webhook 响应）
   */
  private async performAutoConsolidation(params: {
    wallet_id: string;
    depositAddress: string;
    depositAmount: string;
    token_id: string;
    depositChainId: string;
  }): Promise<void> {
    const { wallet_id, depositAddress, depositAmount, token_id, depositChainId } = params;
    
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

      if (walletInfo.length === 0) {
        console.warn(`[Auto-Consolidation] ⚠️ No wallet found for wallet_id ${wallet_id}`);
        return;
      }
      
      console.log(`[Auto-Consolidation] Found wallet, user_id: ${walletInfo[0].userId}`);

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

      if (solanaMapping.length === 0) {
        console.warn(`[Auto-Consolidation] ⚠️ No Solana address found for wallet ${wallet_id}`);
        return;
      }

      const solanaAddress = solanaMapping[0].address;
      const userId = walletInfo[0].userId;
      
      console.log(`[Auto-Consolidation] Solana address: ${solanaAddress}, user_id: ${userId}`);
      
      // 提取基础代币名称
      const baseToken = token_id.includes('_') ? token_id.split('_')[1] : token_id;
      const isSolanaChain = depositChainId === 'SOL' || depositChainId === 'Solana';
      
      // 场景1: Solana 链上的非 USDC 代币（如 SOL_USDT, SOL_SOL）
      if (isSolanaChain && baseToken !== 'USDC') {
        console.log(`[Auto-Consolidation] Solana chain - Swapping ${token_id} → SOL_USDC`);
        
        const swapResult = await this.swapToken({
          walletId: wallet_id,
          sourceTokenId: token_id,
          targetTokenId: 'SOL_USDC',
          amount: depositAmount,
          userId
        });
        
        console.log(`[Auto-Consolidation] ✅ Swap completed: ${depositAmount} ${token_id} → ${swapResult.outputAmount} SOL_USDC`);
        return;
      }
      
      // 场景2: 其他链的充值（ETH, TRON 等）
      // 使用 Cobo 原生 Bridge 功能直接跨链转账到用户的 Solana 地址
      console.log(`[Auto-Consolidation] Cross-chain Bridge: ${token_id} → SOL_USDC`);
      
      const bridgeResult = await this.swapToken({
        walletId: wallet_id,
        sourceTokenId: token_id,
        targetTokenId: 'SOL_USDC',
        amount: depositAmount,
        userId,
        receiverAddress: solanaAddress // Bridge 到用户的 Solana 地址
      });
      
      console.log(`[Auto-Consolidation] ✅ Bridge completed: ${depositAmount} ${token_id} → ${bridgeResult.outputAmount} SOL_USDC (${solanaAddress})`);
      
    } catch (error) {
      console.error(`[Auto-Consolidation] ❌ Failed:`, error);
      throw error; // 重新抛出错误以便上层 catch 捕获
    }
  }

  /**
   * 使用 Cobo WaaS 2.0 Swap API 兑换代币
   * 支持同链兑换 (Exchange) 和跨链转账 (Bridge)
   * 参考: https://www.cobo.com/developers/v2/api-references/swaps
   */
  private async swapToken(params: {
    walletId: string;
    sourceTokenId: string;
    targetTokenId: string;
    amount: string;
    userId: string;
    receiverAddress?: string; // Bridge 跨链时需要
  }): Promise<{ outputAmount: string; txId: string }> {
    const { walletId, sourceTokenId, targetTokenId, amount, userId, receiverAddress } = params;
    
    console.log(`[Cobo Swap] Swapping ${amount} ${sourceTokenId} → ${targetTokenId}`);
    
    try {
      // Step 1: 获取报价（估算输出金额和费用）
      // 使用正确的 Cobo WaaS 2.0 Swap API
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
      }>(`/swaps/quote?wallet_id=${walletId}&pay_token_id=${sourceTokenId}&receive_token_id=${targetTokenId}&pay_amount=${amount}`);

      console.log(`[Cobo Swap] Quote received:`, {
        quoteId: quoteResponse.quote_id,
        inputAmount: quoteResponse.pay_amount,
        outputAmount: quoteResponse.receive_amount,
        fee: quoteResponse.fee_amount,
        expiresAt: new Date(quoteResponse.quote_expired_timestamp).toISOString(),
        timeUntilExpiry: `${Math.round((quoteResponse.quote_expired_timestamp - Date.now()) / 1000)}s`
      });

      // 检查 quote 是否已过期
      if (quoteResponse.quote_expired_timestamp <= Date.now()) {
        throw new Error(`Quote expired at ${new Date(quoteResponse.quote_expired_timestamp).toISOString()}`);
      }

      // Step 2: 执行兑换/跨链
      const swapBody: any = {
        wallet_id: walletId,
        quote_id: quoteResponse.quote_id
      };
      
      // Bridge 类型需要提供目标地址
      if (receiverAddress) {
        swapBody.receiver_address = receiverAddress;
      }
      
      console.log(`[Cobo Swap] Executing swap with body:`, JSON.stringify(swapBody));
      
      const swapResponse = await this.httpClient.post<{
        activity_id: string;
        swap_type: 'Bridge' | 'Exchange';
        status: 'Success' | 'Processing' | 'Failed';
        pay_token_id: string;
        pay_amount: string;
        receive_token_id: string;
        receive_amount: string;
        created_timestamp: number;
      }>('/swaps/swap', swapBody);

      const swap = swapResponse;
      console.log(`[Cobo Swap] Swap executed:`, {
        activityId: swap.activity_id,
        swapType: swap.swap_type,
        status: swap.status,
        outputAmount: swap.receive_amount
      });

      // Step 3: 记录 Swap 操作到数据库（可选）
      try {
        await this.db.insert(schema.transactionLogs).values({
          userId,
          transactionId: swap.activity_id,
          type: 'swap',
          status: swap.status.toLowerCase(),
          metadata: JSON.stringify({
            sourceTokenId,
            targetTokenId,
            sourceAmount: quoteResponse.pay_amount,
            targetAmount: quoteResponse.receive_amount,
            fee: quoteResponse.fee_amount,
            swapType: swap.swap_type
          }),
          createdAt: new Date()
        });
      } catch (dbError) {
        console.error('[Cobo Swap] Failed to log swap to database:', dbError);
        // 不影响主流程
      }

      return {
        outputAmount: quoteResponse.receive_amount,
        txId: swap.activity_id
      };
      
    } catch (error: any) {
      console.error(`[Cobo Swap] API call failed:`, error);
      throw new Error(`Swap failed: ${error.message || error}`);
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
        userId: 'system',
        transactionId: `suspended_${token_id}_${Date.now()}`,
        type: 'system_alert',
        status: 'warning',
        metadata: JSON.stringify({
          event: `token.suspended.${type}`,
          token_id,
          chain_id,
          reason,
          timestamp: Date.now()
        }),
        createdAt: Date.now(),
        updatedAt: Date.now()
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
      const body = await request.json();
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
      const body = await request.json();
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

      const wallet = userWallets[0];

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
   * 为用户创建新钱包（需要先在 Cobo Portal 手动创建 Vault）
   */
  async createUserWallet(request: Request): Promise<Response> {
    try {
      const body = await request.json();
      const { userId, walletName, vaultId } = body;

      if (!userId) {
        return new Response(
          JSON.stringify({ error: "Missing userId" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      // 检查用户是否已有钱包
      const existing = await this.db
        .select()
        .from(schema.coboWallets)
        .where(eq(schema.coboWallets.userId, userId))
        .limit(1);

      if (existing.length > 0) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              walletId: existing[0].walletId,
              walletName: existing[0].walletName,
              walletType: existing[0].walletType,
              isNew: false,
              message: "User already has a wallet"
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      // 使用默认 Vault ID（从环境变量读取）
      const defaultVaultId = vaultId || process.env.COBO_DEFAULT_VAULT_ID;
      
      if (!defaultVaultId) {
        return new Response(
          JSON.stringify({ error: "No Vault ID provided and COBO_DEFAULT_VAULT_ID not configured" }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }

      // 创建钱包（钱包名称只允许中文、英文字母、数字、下划线）
      const result = await this.walletService.createMpcWallet({
        name: walletName || `MW_${userId.replace('did:privy:', '')}`,
        vaultId: defaultVaultId,
        enableAutoSweep: false,
      });

      // 保存用户关联
      await this.db
        .update(schema.coboWallets)
        .set({ userId })
        .where(eq(schema.coboWallets.walletId, result.wallet_id));

      return new Response(
        JSON.stringify({
          success: true,
          data: {
            walletId: result.wallet_id,
            walletName: result.name,
            walletType: "MPC",
            isNew: true
          },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } }
      );
    } catch (error) {
      console.error("createUserWallet error:", error);
      return new Response(
        JSON.stringify({ error: String(error) }),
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
}

