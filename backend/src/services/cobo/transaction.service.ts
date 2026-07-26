import { CoboHttpClient } from "./http-client";
import type { D1Database } from "@cloudflare/workers-types";
import { eq, and, desc, asc, inArray, gte, gt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../../database/privy-schema";
import { freezeBalance, deductFrozenBalance, unfreezeBalance, recordLedgerEvent } from '../ledger';
import { formatBaseUnits, parseMicroAmount } from '../../utils/amount';

export interface WithdrawParams {
  userId: string;      // 必需：用户ID（通过地址查询得到）
  chainId: string;
  tokenId: string;
  amount: string;      // 最小单位整数字符串（6 位精度，如 "2000000" = 2 USDC）
  toAddress: string;
  walletId: string;
  requestId?: string;  // 业务请求ID（幂等）
  memo?: string;       // 备注
}

/**
 * Cobo 交易服务
 * 负责充值、提现等交易相关操作
 */
export class TransactionService {
  private httpClient: CoboHttpClient;
  private db: ReturnType<typeof drizzle>;

  constructor(httpClient: CoboHttpClient, d1: D1Database) {
    this.httpClient = httpClient;
    this.db = drizzle(d1, { schema });
  }

  /**
   * 处理充值回调
   */
  async processDeposit(data: {
    txHash: string;
    chainId: string;
    tokenId: string;
    fromAddress: string;
    toAddress: string;
    amount: string;
    confirmations: number;
    status: string;
    walletId?: string; // 从 webhook 获取的钱包 ID
  }): Promise<void> {
    const { txHash, chainId, tokenId, toAddress, amount, confirmations, status, walletId } = data;

    let userId: string;
    let userWalletId: string;

    // 1. 优先使用 walletId 查找用户
    if (walletId) {
      const walletInfo = await this.db
        .select()
        .from(schema.coboWallets)
        .where(eq(schema.coboWallets.walletId, walletId))
        .limit(1);

      if (walletInfo.length === 0 || !walletInfo[0]?.userId) {
        console.error(`Unknown wallet_id: ${walletId}`);
        return;
      }

      userId = walletInfo[0]!.userId;
      userWalletId = walletId;
    } else {
      // 降级：通过充值地址查找
      const userMapping = await this.db
        .select()
        .from(schema.userDepositAddresses)
        .where(eq(schema.userDepositAddresses.address, toAddress))
        .limit(1);

      if (userMapping.length === 0) {
        console.error(`Unknown deposit address: ${toAddress}`);
        return;
      }

      userId = userMapping[0]!.userId;
      userWalletId = userMapping[0]!.walletId;
    }

    // 2. 检查是否已处理
    const existing = await this.db
      .select()
      .from(schema.chainDeposits)
      .where(eq(schema.chainDeposits.txHash, txHash))
      .limit(1);

    if (existing.length > 0) {
      // 更新确认数和状态
      await this.db
        .update(schema.chainDeposits)
        .set({
          confirmations,
          status,
          updatedAt: new Date(),
        })
        .where(eq(schema.chainDeposits.txHash, txHash));

      // 如果是首次确认成功，更新用户余额
      if (status === "confirmed" && existing[0]!.status !== "confirmed") {
        await this.updateUserBalance(userId, chainId, tokenId, amount, "add");
      }

      return;
    }

    // 3. 创建充值记录
    const depositId = `dep_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    
    await this.db.insert(schema.chainDeposits).values({
      depositId,
      userId,
      chainId,
      tokenId,
      amount,
      txHash,
      fromAddress: data.fromAddress,
      toAddress,
      status,
      confirmations,
      walletId: userWalletId,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // 4. 如果已确认，更新用户余额
    if (status === "confirmed") {
      await this.updateUserBalance(userId, chainId, tokenId, amount, "add");
    }
  }

  /**
   * 发起提现
   */
  async withdraw(params: WithdrawParams): Promise<{ requestId: string; coboTransactionId?: string }> {
    const { userId, chainId, tokenId, amount, toAddress, walletId, requestId: providedRequestId, memo } = params;

    // SECURITY: amount 先一次性严格解析成微单位 bigint，后面余额闸门、Cobo 付款串、
    // 落库/冻结全部由它派生 —— 原来是「闸门 BigInt(amount) 精确、付款 Number(amount)/1e6
    // 四舍五入」两套读法：>2^53 微单位时闸门放行的金额和真正付出去的金额不是一个数；
    // 而且 amount 里带 "0x"/"abc"/"" 时两侧的理解也不同。
    const amountMicro = parseMicroAmount(amount, { field: 'amount' });

    // 1. 查询钱包地址（从 Cobo API 获取主地址）
    let sourceAddress: string;
    try {
      const addressesResponse = await this.httpClient.get<{
        data: Array<{ address: string; chain_id: string }>;
      }>(`/wallets/${walletId}/addresses`, {
        chain_ids: chainId,
        limit: 1,
      });

      if (!addressesResponse.data || addressesResponse.data.length === 0) {
        throw new Error(`No address found for wallet ${walletId} on chain ${chainId}`);
      }

      sourceAddress = addressesResponse.data[0]!.address;
      console.log(`[TransactionService] Retrieved source address from Cobo API: ${sourceAddress}`);
    } catch (error) {
      console.error("[TransactionService] Failed to get wallet address from Cobo API:", error);
      throw new Error(`Failed to get wallet address: ${error instanceof Error ? error.message : String(error)}`);
    }

    // 2. 检查余额
    const balance = await this.getUserBalance(userId, tokenId);
    // 🔥 添加调试日志
    console.log("[TransactionService] 📊 Balance check:", {
      userId,
      tokenId,
      balance: balance.balance,
      frozenBalance: balance.frozenBalance,
    });
    // 可用余额 = 总余额 - 冻结余额
    const availableBalance = BigInt(balance.balance || "0") - BigInt(balance.frozenBalance || "0");
    const requestedAmount = amountMicro;

    if (availableBalance < requestedAmount) {
      throw new Error(`Insufficient balance. Available: ${availableBalance.toString()}, Requested: ${requestedAmount.toString()}`);
    }

    // 3. 调用 Cobo API 发起提现
    const requestId = providedRequestId || `WD-${Date.now()}-${userId.substring(0, 8)}`;

    // 获取链的 gas token ID
    const getFeeTokenId = (chainId: string): string => {
      const feeTokenMap: Record<string, string> = {
        ETH: "ETH",
        SOL: "SOL",
        TRON: "TRON",
        ARBITRUM_ETH: "ARBITRUM_ETH",
        BASE_ETH: "BASE_ETH",
        MATIC: "MATIC",
        BSC_BNB: "BSC_BNB",
      };
      return feeTokenMap[chainId] || chainId;
    };

    // 根据链 ID 构造费用对象
    const buildFeeObject = (chainId: string, feeTokenId: string): any | null => {
      switch (chainId) {
        case "SOL":
          // Solana 费用模型 (所有值都使用 SOL 为单位，不是 lamports)
          return {
            fee_type: "SOL",
            token_id: feeTokenId,
            compute_unit_price: "0.000001",    // SOL (1 micro-lamport = 0.000001 SOL)
            compute_unit_limit: "200000",      // 最大计算单元
            base_fee: "0.000005",              // SOL (5000 lamports = 0.000005 SOL)
          };
        
        case "TRON":
          // Tron 使用 Fixed 费用模型
          return {
            fee_type: "Fixed",
            token_id: feeTokenId,
          };

        case "ARBITRUM_ETH":
        case "BASE_ETH":
          // L2 链不传 fee 参数，让 Cobo 自动计算费用
          return null;

        case "ETH":
          // 以太坊主网使用 EIP-1559
          return {
            fee_type: "EVM_EIP_1559",
            token_id: feeTokenId,
            gas_limit: "21000",
            max_fee_per_gas: "30000000000",        // 30 Gwei
            max_priority_fee_per_gas: "2000000000", // 2 Gwei
          };

        case "MATIC":
        case "BSC_BNB":
          // Polygon 和 BSC 使用 EVM_Legacy
          return {
            fee_type: "EVM_Legacy",
            token_id: feeTokenId,
            gas_limit: "21000",
            gas_price: "20000000000", // 20 Gwei
          };

        default:
          // 默认使用 EIP-1559
          return {
            fee_type: "EVM_EIP_1559",
            token_id: feeTokenId,
            gas_limit: "21000",
            max_fee_per_gas: "30000000000",
            max_priority_fee_per_gas: "2000000000",
          };
      }
    };

    const feeTokenId = getFeeTokenId(chainId);
    const feeObject = buildFeeObject(chainId, feeTokenId);

    try {
      // 使用 httpClient 直接调用 Cobo REST API
      // 注意：路径不需要包含 /v2 前缀，baseUrl 已经包含了
      
      // 🔥 Cobo API 期望的是实际代币数量（如 "2.0"），不是最小单位
      // 我们内部存储的是最小单位（USDC/USDT 6位小数），所以需要转换
      // SECURITY: 原来是 `(Number(amount) / 1_000_000).toString()` —— 超过 2^53 微单位
      // （~90 亿 USDC）后 Number 会圆整，余额闸门校验的是精确值、Cobo 收到的却是圆整值；
      // 而且 Number("") = 0、Number("0x10") = 16 与闸门的 BigInt 理解不一致。
      // formatBaseUnits 是精确字符串数学，输出与旧代码在安全范围内逐字符相同（"2"/"2.5"）。
      const amountInTokens = formatBaseUnits(amountMicro, 6);
      console.log("[TransactionService] 💰 Converting amount:", { 
        minUnits: amount, 
        tokens: amountInTokens,
        tokenId 
      });
      
      const response = await this.httpClient.post<{
        transaction_id: string;
        status: string;
      }>("/transactions/transfer", {
        request_id: requestId,
        source: {
          source_type: "Org-Controlled",
          wallet_id: walletId,
          address: sourceAddress,
        },
        token_id: tokenId,
        destination: {
          destination_type: "Address",
          account_output: {
            address: toAddress,
            amount: amountInTokens,  // 🔥 使用实际代币数量
          },
        },
        category_names: [],
        description: memo || `Withdraw ${amountInTokens} ${tokenId} to ${toAddress}`,
        ...(feeObject ? { fee: feeObject } : {}),
      });

      const coboTxId = response.transaction_id || requestId;

      // 3. 记录提现请求
      await this.db.insert(schema.withdrawals).values({
        withdrawId: requestId,
        transactionId: coboTxId,
        userId,
        walletId,
        chainId,
        tokenId,
        fromAddress: sourceAddress,
        toAddress,
        // 落库/冻结都用规范化后的微单位串，保证「校验的 / 付出去的 / 记账的」是同一个数
        amount: amountMicro.toString(),
        status: "pending",
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      // 4. 冻结余额 + 写 Ledger 事件
      await freezeBalance({
        userId,
        tokenId,
        amount: amountMicro.toString(),
        withdrawalId: requestId,
        db: this.db,
      });

      return { requestId, coboTransactionId: coboTxId };
    } catch (error) {
      console.error("Failed to create withdrawal:", error);
      throw new Error(`Withdrawal failed: ${error}`);
    }
  }

  /**
   * 处理提现回调
   */
  async processWithdrawal(data: {
    coboTxId: string;
    txHash?: string;
    status: string;
    failReason?: string;
  }): Promise<void> {
    const { coboTxId, txHash, status, failReason } = data;

    // 1. 查找提现记录（withdrawals 表存 Cobo 交易 ID 的列叫 transactionId，不是 coboTxId——
    //    之前这里查错了列名，导致这个函数永远查不到记录、状态永远不会被标记为 failed）
    const withdrawal = await this.db
      .select()
      .from(schema.withdrawals)
      .where(eq(schema.withdrawals.transactionId, coboTxId))
      .limit(1);

    if (withdrawal.length === 0) {
      console.error(`Unknown withdrawal: ${coboTxId}`);
      return;
    }

    const record = withdrawal[0]!;

    // withdrawals 表没有 failReason 列（最接近的 rejectionReason 是审核驳回专用字段，语义不同），
    // 这里改成打日志走 lark-error-alert.ts 的全局 console.error 告警，不静默丢失失败原因。
    if (failReason) {
      console.error(`[TransactionService] Withdrawal ${coboTxId} failed: ${failReason}`);
    }

    // 2. 更新提现状态
    await this.db
      .update(schema.withdrawals)
      .set({
        status,
        txHash: txHash || record.txHash,
        updatedAt: new Date(),
      })
      .where(eq(schema.withdrawals.transactionId, coboTxId));

    // 3. 处理余额 + 写 Ledger 事件
    if (status === "success") {
      // 扣除冻结余额，记录 withdrawal_completed
      await deductFrozenBalance({
        userId: record.userId,
        tokenId: record.tokenId,
        amount: record.amount,
        chainId: record.chainId,
        withdrawalId: record.withdrawId,
        txHash,
        db: this.db,
      });
    } else if (status === "failed") {
      // 解冻余额 + 写 withdrawal_failed 账本（原子操作）
      await unfreezeBalance({
        userId: record.userId,
        tokenId: record.tokenId,
        chainId: record.chainId,
        amount: record.amount,
        withdrawalId: record.withdrawId,
        txHash,
        failReason,
        db: this.db,
      });
    }
  }

  /**
   * 内部转账（消费/退款）
   * 用于 mpx-trade 的资金操作
   */
  async internalTransfer(params: {
    tradeAccountId?: string;
    fromAddress: string;
    toAddress: string;
    amount: string;
    changeType?: number;  // 3-消费, 4-退款
    requestId?: string;
    memo?: string;
    token?: string;
    chainId?: string;
  }): Promise<{ requestId: string; coboTransactionId: string; status: string }> {
    const { 
      tradeAccountId,
      fromAddress, 
      toAddress, 
      amount, 
      changeType,
      memo,
      token = "USDC",
      chainId = "SOL"
    } = params;

    // 1. 生成 requestId
    const requestId = params.requestId || `TF-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

    // 2. 查找源地址对应的钱包
    const walletInfo = await this.db
      .select()
      .from(schema.userDepositAddresses)
      .where(eq(schema.userDepositAddresses.address, fromAddress))
      .limit(1);

    if (walletInfo.length === 0) {
      throw new Error(`Unknown source address: ${fromAddress}`);
    }

    const walletId = walletInfo[0]!.walletId;
    const userId = walletInfo[0]!.userId;

    // 3. 构造代币 ID
    // 如果 token 已经包含链前缀（如 SOL_USDC），直接使用；否则拼接
    const tokenId = token.includes("_") ? token : `${chainId}_${token}`;

    // 4. 构造费用对象 (Solana)
    const feeObject = chainId === "SOL" ? {
      fee_type: "SOL",
      token_id: "SOL",
      compute_unit_price: "0.000001",
      compute_unit_limit: "200000",
      base_fee: "0.000005",
    } : null;

    // 5. 调用 Cobo API 发起转账
    try {
      const response = await this.httpClient.post<{
        transaction_id: string;
        status: string;
      }>("/transactions/transfer", {
        request_id: requestId,
        source: {
          source_type: "Org-Controlled",
          wallet_id: walletId,
          address: fromAddress,
        },
        token_id: tokenId,
        destination: {
          destination_type: "Address",
          account_output: {
            address: toAddress,
            amount: amount,
          },
        },
        category_names: [],
        description: memo || `${changeType === 3 ? 'Consume' : 'Refund'} transfer: ${amount} ${token}`,
        ...(feeObject ? { fee: feeObject } : {}),
      });

      const coboTransactionId = response.transaction_id || requestId;

      // 6. 记录转账记录（复用 withdrawals 表或创建新表）
      await this.db.insert(schema.withdrawals).values({
        withdrawId: requestId,
        transactionId: coboTransactionId,
        userId,
        walletId,
        chainId,
        tokenId,
        fromAddress,
        toAddress,
        amount,
        status: "pending",
        // 使用 memo 字段记录 changeType
        createdAt: new Date(),
        updatedAt: new Date(),
      });

      console.log(`[TransactionService] Internal transfer submitted: ${requestId} -> ${coboTransactionId}`);

      return {
        requestId,
        coboTransactionId,
        status: response.status || "pending",
      };
    } catch (error) {
      console.error("[TransactionService] Internal transfer failed:", error);
      throw new Error(`Transfer failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * 获取用户余额
   */
  async getUserBalance(
    userId: string,
    tokenId: string
  ): Promise<schema.UserBalance> {
    console.log("[TransactionService] 🔍 getUserBalance query:", { userId, tokenId });
    
    const result = await this.db
      .select()
      .from(schema.userBalances)
      .where(
        and(
          eq(schema.userBalances.userId, userId),
          eq(schema.userBalances.tokenId, tokenId)
        )
      )
      .limit(1);

    console.log("[TransactionService] 🔍 getUserBalance result:", result);

    if (result.length === 0) {
      // 虚拟零余额（用户还没有余额行）：id/tradeAccountId 只是满足 UserBalance 类型占位，
      // 这个对象从不落库，仅作为读路径的默认返回值。
      return {
        id: 0,
        userId,
        tokenId,
        chainId: "",
        balance: "0",
        frozenBalance: "0",
        tradeAccountId: null,
        lastUpdated: new Date(),
      };
    }

    return result[0]!;
  }

  /**
   * 更新用户余额
   */
  private async updateUserBalance(
    userId: string,
    chainId: string,
    tokenId: string,
    amount: string,
    operation: "add" | "freeze" | "deduct" | "unfreeze"
  ): Promise<void> {
    const current = await this.getUserBalance(userId, tokenId);
    const amountBigInt = BigInt(amount);

    let newBalance = BigInt(current.balance);
    let newFrozen = BigInt(current.frozenBalance || "0");

    switch (operation) {
      case "add":
        newBalance += amountBigInt;
        break;
      case "freeze":
        newFrozen += amountBigInt;
        break;
      case "deduct":
        newBalance -= amountBigInt;
        newFrozen -= amountBigInt;
        break;
      case "unfreeze":
        newFrozen -= amountBigInt;
        break;
    }

    if (current.balance === "0") {
      // 首次余额记录
      await this.db.insert(schema.userBalances).values({
        userId,
        chainId,
        tokenId,
        balance: newBalance.toString(),
        frozenBalance: newFrozen.toString(),
        lastUpdated: new Date(),
      });
    } else {
      // 更新余额
      await this.db
        .update(schema.userBalances)
        .set({
          balance: newBalance.toString(),
          frozenBalance: newFrozen.toString(),
          lastUpdated: new Date(),
        })
        .where(
          and(
            eq(schema.userBalances.userId, userId),
            eq(schema.userBalances.tokenId, tokenId)
          )
        );
    }
  }

  /**
   * 获取充值历史
   */
  async getDepositHistory(
    userId: string,
    limit: number = 20,
    offset: number = 0
  ): Promise<schema.Deposit[]> {
    return this.db
      .select()
      .from(schema.chainDeposits)
      .where(eq(schema.chainDeposits.userId, userId))
      .orderBy(desc(schema.chainDeposits.createdAt))
      .limit(limit)
      .offset(offset);
  }

  /**
   * 获取待处理/新增充值（mpx-trade 轮询用）
   * 按地址列表和时间戳查询
   * 注意：D1/SQLite 有参数限制，分批查询避免超限
   */
  async getPendingDeposits(
    addresses: string[],
    sinceTimestamp: number | null,
    limit: number = 100
  ): Promise<Array<{
    id: string;
    coboTransactionId: string | null;
    address: string;
    amount: string;
    token: string;
    chainId: string;
    status: string;
    txHash: string | null;
    fromAddress: string | null;
    confirmations: number | null;
    createdAt: Date | number | null; // D1 timestamp_ms 模式实际有时回退成裸毫秒数字，见下方排序逻辑的 typeof 判断
    confirmedAt: Date | null;
    processed: boolean;
    tradeAccountId: string;  // 🔥 添加 tradeAccountId
    sourceChainNetwork: string | null;     // 原始入金链：Ethereum/Tron/Solana
    sourceContractAddress: string | null;  // 原始链上该币合约地址
  }>> {
    // D1/SQLite 参数限制约100个，每批最多 30 个地址（保守值）
    const BATCH_SIZE = 30;
    const allResults: any[] = [];

    // 分批查询
    for (let i = 0; i < addresses.length; i += BATCH_SIZE) {
      const batchAddresses = addresses.slice(i, i + BATCH_SIZE);
      
      const results = await this.db
        .select({
          id: schema.chainDeposits.depositId,
          coboTransactionId: schema.chainDeposits.transactionId,
          address: schema.chainDeposits.toAddress,
          amount: schema.chainDeposits.amount,
          token: schema.chainDeposits.tokenId,
          chainId: schema.chainDeposits.chainId,
          status: schema.chainDeposits.status,
          txHash: schema.chainDeposits.txHash,
          fromAddress: schema.chainDeposits.fromAddress,
          confirmations: schema.chainDeposits.confirmations,
          createdAt: schema.chainDeposits.createdAt,
          confirmedAt: schema.chainDeposits.updatedAt,
          userId: schema.chainDeposits.userId,
          sourceChainNetwork: schema.chainDeposits.sourceChainNetwork,
          sourceContractAddress: schema.chainDeposits.sourceContractAddress,
        })
        .from(schema.chainDeposits)
        .where(
          and(
            inArray(schema.chainDeposits.toAddress, batchAddresses),
            // 🔥 使用原始 SQL 直接比较数字，避免 Drizzle 的类型转换问题
            sinceTimestamp
              ? sql`${schema.chainDeposits.createdAt} > ${sinceTimestamp}`
              : undefined
          )
        )
        .orderBy(asc(schema.chainDeposits.createdAt))
        .limit(limit);

      allResults.push(...results);
    }

    // 按创建时间升序排序（先处理旧的），取前 limit 条
    // 注意：D1 中 created_at 存的是毫秒时间戳（数字），不是 Date 对象
    allResults.sort((a, b) => {
      const aTime = typeof a.createdAt === 'number' ? a.createdAt : (a.createdAt ? a.createdAt.getTime() : 0);
      const bTime = typeof b.createdAt === 'number' ? b.createdAt : (b.createdAt ? b.createdAt.getTime() : 0);
      return aTime - bTime;
    });

    const finalResults = allResults.slice(0, limit);

    // 🔥 对于 userId 为 'unknown' 的记录，从 userDepositAddresses 表查找真实的 tradeAccountId
    const addressesNeedingLookup = finalResults
      .filter(r => !r.userId || r.userId === 'unknown')
      .map(r => r.address);
    
    const addressToUserIdMap: Record<string, string> = {};
    
    if (addressesNeedingLookup.length > 0) {
      // 从 userDepositAddresses 表查询 address -> userId 映射
      const addressMappings = await this.db
        .select({
          address: schema.userDepositAddresses.address,
          userId: schema.userDepositAddresses.userId,
        })
        .from(schema.userDepositAddresses)
        .where(inArray(schema.userDepositAddresses.address, addressesNeedingLookup));
      
      for (const mapping of addressMappings) {
        addressToUserIdMap[mapping.address] = mapping.userId;
      }
      
      console.log(`[getPendingDeposits] 🔥 Resolved ${Object.keys(addressToUserIdMap).length}/${addressesNeedingLookup.length} unknown userIds from userDepositAddresses`);
    }

    // 转换为 mpx-trade 期望的格式
    // 注意：D1 中 created_at 存的是毫秒时间戳，需要转换为 Date 对象以便 JSON 序列化为 ISO 字符串
    return finalResults.map(r => {
      // 🔥 优先使用 deposits 表的 userId，如果是 'unknown' 则从 userDepositAddresses 查找
      let tradeAccountId = r.userId;
      if (!tradeAccountId || tradeAccountId === 'unknown') {
        tradeAccountId = addressToUserIdMap[r.address] || 'unknown';
      }
      
      return {
        id: r.id,
        coboTransactionId: r.coboTransactionId,
        address: r.address,
        amount: r.amount,
        token: r.token,
        chainId: r.chainId,
        status: r.status,
        txHash: r.txHash,
        fromAddress: r.fromAddress,
        confirmations: r.confirmations,
        createdAt: typeof r.createdAt === 'number' ? new Date(r.createdAt) : r.createdAt,
        confirmedAt: typeof r.confirmedAt === 'number' ? new Date(r.confirmedAt) : r.confirmedAt,
        processed: r.status === 'confirmed',
        tradeAccountId,  // 🔥 使用解析后的 tradeAccountId
        sourceChainNetwork: r.sourceChainNetwork ?? null,
        sourceContractAddress: r.sourceContractAddress ?? null,
      };
    });
  }

  /**
   * 获取提现历史
   */
  async getWithdrawalHistory(
    userId: string,
    limit: number = 20,
    offset: number = 0
  ): Promise<schema.Withdrawal[]> {
    return this.db
      .select()
      .from(schema.withdrawals)
      .where(eq(schema.withdrawals.userId, userId))
      .orderBy(desc(schema.withdrawals.createdAt))
      .limit(limit)
      .offset(offset);
  }

  /**
   * 获取所有钱包地址（mpx-trade 充值轮询用）
   * 从 userDepositAddresses 表查询所有活跃的充值地址
   */
  async getAllWalletAddresses(): Promise<string[]> {
    const results = await this.db
      .select({ address: schema.userDepositAddresses.address })
      .from(schema.userDepositAddresses)
      .where(eq(schema.userDepositAddresses.status, 'active'));

    return results.map(r => r.address);
  }

  /**
   * 调用智能合约（用于 DeBridge 等跨链桥接）
   * 
   * @param params.chainId - 链 ID (TRON, ETH, BSC, etc.)
   * @param params.walletId - Cobo 钱包 ID
   * @param params.sourceAddress - 源地址（发起合约调用的地址）
   * @param params.contractAddress - 合约地址
   * @param params.calldata - 合约调用数据（hex string）
   * @param params.value - 原生代币金额（可选）
   * @param params.requestId - 请求 ID（幂等）
   * @param params.description - 交易描述
   */
  async callContract(params: {
    chainId: string;
    walletId: string;
    sourceAddress: string;
    contractAddress: string;
    calldata: string;
    value?: string;
    requestId?: string;
    description?: string;
  }): Promise<{ requestId: string; coboTransactionId: string }> {
    const {
      chainId,
      walletId,
      sourceAddress,
      contractAddress,
      calldata,
      value = '0',
      requestId: providedRequestId,
      description,
    } = params;

    const requestId = providedRequestId || `CONTRACT-${Date.now()}-${walletId.substring(0, 8)}`;

    console.log('[TransactionService] Calling smart contract:', {
      chainId,
      walletId,
      sourceAddress,
      contractAddress,
      calldataLength: calldata.length,
      value,
      requestId,
    });

    // 根据链类型选择目的地类型
    let destinationType: string;
    if (chainId === 'TRON') {
      destinationType = 'TRON_Contract';
    } else if (chainId.includes('SOL')) {
      destinationType = 'SOL_Contract';
    } else {
      // EVM 链 (ETH, BSC, ARB, MATIC, BASE, etc.)
      destinationType = 'EVM_Contract';
    }

    try {
      const response = await this.httpClient.post<{
        request_id: string;
        transaction_id: string;
        status: string;
      }>('/transactions/contract_call', {
        request_id: requestId,
        chain_id: chainId,
        source: {
          source_type: 'Org-Controlled',
          wallet_id: walletId,
          address: sourceAddress,
        },
        destination: {
          destination_type: destinationType,
          address: contractAddress,
          calldata: calldata,
          value: value,
        },
        description: description || `Contract call to ${contractAddress}`,
        auto_fuel: 'ProActiveAutoFuel', // 使用 Fee Station 支付 gas
      });

      console.log('[TransactionService] Contract call submitted:', {
        requestId,
        transactionId: response.transaction_id,
        status: response.status,
      });

      return {
        requestId,
        coboTransactionId: response.transaction_id,
      };
    } catch (error) {
      console.error('[TransactionService] Contract call failed:', error);
      throw new Error(`Contract call failed: ${error}`);
    }
  }

  /**
   * Approve 代币授权（用于 DeBridge 等需要预先授权的场景）
   * 
   * @param params.chainId - 链 ID
   * @param params.walletId - Cobo 钱包 ID
   * @param params.sourceAddress - 源地址
   * @param params.tokenAddress - 代币合约地址
   * @param params.spenderAddress - 被授权地址（如 DeBridge 合约）
   * @param params.amount - 授权金额（通常使用 max uint256）
   */
  async approveToken(params: {
    chainId: string;
    walletId: string;
    sourceAddress: string;
    tokenAddress: string;
    spenderAddress: string;
    amount: string;
    requestId?: string;
  }): Promise<{ requestId: string; coboTransactionId: string }> {
    const {
      chainId,
      walletId,
      sourceAddress,
      tokenAddress,
      spenderAddress,
      amount,
      requestId: providedRequestId,
    } = params;

    const requestId = providedRequestId || `APPROVE-${Date.now()}-${walletId.substring(0, 8)}`;

    console.log('[TransactionService] Approving token:', {
      chainId,
      walletId,
      sourceAddress,
      tokenAddress,
      spenderAddress,
      amount,
      requestId,
    });

    // ERC-20 approve 函数签名
    // approve(address spender, uint256 amount)
    // 函数选择器: 0x095ea7b3
    
    // 对于 TRON，地址需要转换为 hex 格式（去掉 T 前缀）
    let calldata: string;
    
    if (chainId === 'TRON') {
      // TRON 地址是 Base58，需要转换为 hex
      // 这里假设 spenderAddress 已经是 hex 格式
      const spenderHex = spenderAddress.startsWith('0x') 
        ? spenderAddress.slice(2).padStart(64, '0')
        : spenderAddress.padStart(64, '0');
      const amountHex = BigInt(amount).toString(16).padStart(64, '0');
      calldata = '0x095ea7b3' + spenderHex + amountHex;
    } else {
      // EVM 链
      const spenderHex = spenderAddress.replace('0x', '').padStart(64, '0');
      const amountHex = BigInt(amount).toString(16).padStart(64, '0');
      calldata = '0x095ea7b3' + spenderHex + amountHex;
    }

    return this.callContract({
      chainId,
      walletId,
      sourceAddress,
      contractAddress: tokenAddress,
      calldata,
      value: '0',
      requestId,
      description: `Approve ${amount} tokens for ${spenderAddress}`,
    });
  }

  /**
   * 查询 Cobo 交易状态
   * 
   * @param transactionId - Cobo 交易 ID
   * @returns 交易状态信息
   */
  async getTransactionStatus(transactionId: string): Promise<{
    transactionId: string;
    status: string;
    subStatus?: string;
    txHash?: string;
    failedReason?: string;
  } | null> {
    try {
      console.log('[TransactionService] Getting transaction status:', transactionId);
      
      const response = await this.httpClient.get<{
        transaction_id: string;
        status: string;
        sub_status?: string;
        transaction_hash?: string;
        failed_reason?: string;
      }>(`/transactions/${transactionId}`);
      
      console.log('[TransactionService] Transaction status:', {
        transactionId: response.transaction_id,
        status: response.status,
        subStatus: response.sub_status,
      });
      
      return {
        transactionId: response.transaction_id,
        status: response.status,
        subStatus: response.sub_status,
        txHash: response.transaction_hash,
        failedReason: response.failed_reason,
      };
    } catch (error) {
      console.error('[TransactionService] Failed to get transaction status:', error);
      return null;
    }
  }
}
