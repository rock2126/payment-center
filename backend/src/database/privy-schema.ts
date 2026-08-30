import { integer, sqliteTable, text, index, uniqueIndex, primaryKey } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

// ==================== Cobo WaaS 充提系统表 ====================

// 表1: Cobo钱包信息表
export const coboWallets = sqliteTable("cobo_wallets", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  walletId: text("wallet_id").notNull().unique(),
  userId: text("user_id"), // Privy user ID (nullable for backward compatibility)
  vaultId: text("vault_id").notNull(),
  walletName: text("wallet_name").notNull(),
  walletType: text("wallet_type").default("MPC"),
  walletSubtype: text("wallet_subtype").default("Org-Controlled"),
  status: text("status").default("active"), // active, inactive
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_wallet_id").on(table.walletId),
  index("idx_user_id").on(table.userId),
]);

// 表2: Cobo地址表
export const coboAddresses = sqliteTable("cobo_addresses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  walletId: text("wallet_id").notNull(), // Foreign key to cobo_wallets
  chainId: text("chain_id").notNull(), // ETH, SOL, TRON, ARB, BASE, MATIC, BNB, HYPE
  address: text("address").notNull(),
  addressEncoding: text("address_encoding"),
  addressType: text("address_type").default("deposit"), // deposit, withdrawal
  isDefault: integer("is_default", { mode: "boolean" }).default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_wallet_chain").on(table.walletId, table.chainId),
  index("idx_address").on(table.address),
]);

// 表3: 用户充值地址映射表
export const userDepositAddresses = sqliteTable("user_deposit_addresses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(), // Privy user ID
  chainId: text("chain_id").notNull(), // ETH, SOL, TRON, ARB, BASE, MATIC, BNB, HYPE
  address: text("address").notNull(), // 用户专属充值地址
  walletId: text("wallet_id").notNull(), // Foreign key to cobo_wallets
  addressIndex: integer("address_index"), // HD钱包派生索引
  // sign_provider: 用户子地址签名方，V2.0 固定为 privy（Safeheron 不托管用户地址 §4.1）
  signProvider: text("sign_provider").notNull().default("privy"),
  status: text("status").default("active"), // active, inactive
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_user_chain").on(table.userId, table.chainId),
  index("idx_deposit_address").on(table.address),
  index("idx_wallet_addresses").on(table.walletId),
  // 同一 (用户,链,地址) 只留一行：各钱包创建/补写路径的 onConflictDoNothing 靠它才真正生效。
  // 因没有唯一约束，充值页每次打开都重插一行，单用户单链。注意不能收紧到 (用户,链)：钱包重建会留下同用户同链的多个真实历史地址。
  uniqueIndex("idx_uda_user_chain_addr").on(table.userId, table.chainId, table.address),
]);

// 表：监控钱包缓存（getMonitoredWallets 快速路径，见 routes/deposit-monitor.ts）
// 由各钱包创建路由在创建时写入一条，避免每次扫描都从 Privy KV + userDepositAddresses 重新拼装。
export const monitoredWallets = sqliteTable("monitored_wallets", {
  chain: text("chain").notNull(),
  address: text("address").notNull(),
  userId: text("user_id").notNull(),
  createdAt: integer("created_at").notNull(), // 存的是 Date.now() 原始毫秒数，非 timestamp_ms 模式
}, (table) => [
  primaryKey({ columns: [table.chain, table.address] }),
]);

// 表4: 用户余额表
export const userBalances = sqliteTable("user_balances", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(), // Privy user ID
  tokenId: text("token_id").notNull(), // ETH_USDC, SOL_USDC
  chainId: text("chain_id").notNull(),
  balance: text("balance").notNull().default("0"), // Decimal stored as string
  frozenBalance: text("frozen_balance").notNull().default("0"), // Pending withdrawals
  tradeAccountId: text("trade_account_id"),              // 交易账户区分（空=默认账户）
  lastUpdated: integer("last_updated", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_user_balances").on(table.userId),
  index("idx_token_balances").on(table.tokenId),
]);

// 表5: 充值记录表
// 2026-07-05 由 deposits 改名 chain_deposits（原始链上入金检测/上账记录，
// 与 musd_deposit(MUSD 发放) 对仗防混淆）；物理表与 drizzle 标识符已同步更名。

/**
 * chain_deposits.status 状态机：
 *   · pending    — 已检测到入金，链上确认数为 0（尚未有任何链上确认），
 *                  只记 detected 审计与 WS detected，**无任何资金副作用**
 *   · confirming — 链上确认数 >= 1 且 < 门槛（确认中），由确认 worker 单调推进，
 *                  只更新 confirmations/status 并推送 WS confirming，**仍无资金副作用**
 *   · completed  — 链上确认数达到门槛后，完成管线已原子抢占并执行完毕
 *                  （MUSD 发放 / 余额入账 / deposit_completed / trading_enabled）
 *   · failed     — 失败/冲正（历史事故记录，如重复检测冲正；当前主路径不主动写入）
 * 状态只能前进：pending → confirming → completed；completed 后不可回退。
 *
 * 注：这是业务语义类型，供 deposit-monitor / ledger / fund-flow 等主路径使用。
 * 物理列仍是宽松 text（Cobo 等遗留 webhook 可能写入 'confirmed' 等历史值），
 * 因此不在 drizzle 列上做 enum 约束，避免破坏遗留写入点。
 */
export type DepositStatus = 'pending' | 'confirming' | 'completed' | 'failed';

export const chainDeposits = sqliteTable("chain_deposits", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  depositId: text("deposit_id").notNull().unique(), // Internal ID
  transactionId: text("transaction_id").unique(), // Cobo transaction ID
  userId: text("user_id").notNull(), // 通过to_address查询得到
  walletId: text("wallet_id").notNull(),
  chainId: text("chain_id").notNull(),
  tokenId: text("token_id").notNull(),
  fromAddress: text("from_address").notNull(),
  toAddress: text("to_address").notNull(), // 用户专属地址
  amount: text("amount").notNull(),
  txHash: text("tx_hash"),
  status: text("status").notNull().default("pending"), // pending, confirming, completed, failed
  confirmations: integer("confirmations").default(0),
  requiredConfirmations: integer("required_confirmations"),
  tradeAccountId: text("trade_account_id"),              // 所属交易账户 ID（空=默认账户）
  sourceChainNetwork: text("source_chain_network"),      // 原始入金链网络：Ethereum/Tron/Solana（direct 模式上账映射成 SOL 后仍保留原始链）
  sourceContractAddress: text("source_contract_address"),// 原始入金链上该币种的合约地址
  sourceToAddress: text("source_to_address"),            // 原始三链收款地址（direct 模式 to_address 会映射成 SOL 地址）
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
}, (table) => [
  index("idx_deposit_user").on(table.userId),
  index("idx_deposit_to_addr").on(table.toAddress), // 通过地址查询用户
  index("idx_deposit_tx").on(table.transactionId),
  index("idx_deposit_status").on(table.status),
  index("idx_deposit_created").on(table.createdAt),
]);

// 表6: 提现记录表
export const withdrawals = sqliteTable("withdrawals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  withdrawId: text("withdraw_id").notNull().unique(),
  transactionId: text("transaction_id").unique(), // Cobo transaction ID
  userId: text("user_id").notNull(),
  walletId: text("wallet_id").notNull(),
  chainId: text("chain_id").notNull(),
  tokenId: text("token_id").notNull(),
  fromAddress: text("from_address").notNull(),
  toAddress: text("to_address").notNull(),
  amount: text("amount").notNull(),
  fee: text("fee"),
  txHash: text("tx_hash"),
  memo: text("memo"),
  status: text("status").notNull().default("pending"), // pending, submitted, processing, completed, failed
  riskStatus: text("risk_status"), // approved, rejected, manual_review
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  submittedAt: integer("submitted_at", { mode: "timestamp_ms" }), // 提交到Cobo的时间
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
  
  // 审核相关
  approvedBy: text("approved_by"),
  approvedAt: integer("approved_at", { mode: "timestamp_ms" }),
  rejectionReason: text("rejection_reason"),
  // 多交易账户支持
  tradeAccountId: text("trade_account_id"),              // 所属交易账户 ID（空=默认账户）
  // 出金路由（需求二）
  routeType: text("route_type"),                         // direct | swap | debridge
  // MUSD 出金回流（需求一）
  musdReclaimTxHash: text("musd_reclaim_tx_hash"),       // MUSD 回收交易哈希（转入 musd_manager）
  chainOutTxHash: text("chain_out_tx_hash"),             // 热钱包出金交易哈希
  musdReclaimStatus: text("musd_reclaim_status"),        // pending | confirmed | failed
  chainOutStatus: text("chain_out_status"),              // pending | confirmed | failed
}, (table) => [
  index("idx_withdrawal_user").on(table.userId),
  index("idx_withdrawal_tx").on(table.transactionId),
  index("idx_withdrawal_status").on(table.status),
  index("idx_withdrawal_created").on(table.createdAt),
]);

// 表7: 交易日志表
export const transactionLogs = sqliteTable("transaction_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  transactionId: text("transaction_id").notNull(), // Cobo transaction ID（一笔交易的多个生命周期事件共享同一个值，不唯一）
  eventType: text("event_type").notNull(), // webhook event type
  eventId: text("event_id").unique(), // Cobo/Privy event ID —— webhook 幂等去重键
  payload: text("payload").notNull(), // JSON payload
  processed: integer("processed", { mode: "boolean" }).default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_tx_logs").on(table.transactionId),
  index("idx_event_type").on(table.eventType),
]);

// ==================== Types ====================

// 表8: DeBridge 跨链桥接订单表
export const bridgeOrders = sqliteTable("bridge_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: text("order_id").notNull().unique(),     // DeBridge 订单 ID
  userId: text("user_id").notNull(),                // 用户 ID
  sourceChain: text("source_chain").notNull(),      // 源链 (ETH, TRON, etc.)
  sourceToken: text("source_token").notNull(),      // 源代币 (USDT, USDC)
  sourceAmount: text("source_amount").notNull(),    // 源金额（最小单位）
  sourceAddress: text("source_address"),            // 源地址
  destinationChain: text("destination_chain").notNull(), // 目标链 (SOL)
  destinationToken: text("destination_token").notNull(), // 目标代币 (USDC)
  destinationAddress: text("destination_address").notNull(), // 目标地址
  expectedAmount: text("expected_amount"),          // 预期收到金额
  actualAmount: text("actual_amount"),              // 实际收到金额
  type: text("type").notNull(),                     // consolidation | withdrawal
  status: text("status").notNull().default("pending"), // pending, fulfilled, failed
  txHash: text("tx_hash"),                          // 源链交易哈希
  fulfillTxHash: text("fulfill_tx_hash"),           // 目标链交易哈希
  retryCount: integer("retry_count").default(0),
  lastError: text("last_error"),
  // 关联的 Cobo 充值/提现记录
  coboDepositId: text("cobo_deposit_id"),
  privyTransactionId: text("privy_transaction_id"),
  coboWithdrawalId: text("cobo_withdrawal_id"),
  // 两跳桥接相关（TRON → ETH → SOL）
  isTwoHop: integer("is_two_hop", { mode: "boolean" }).default(false),
  firstHopOrderId: text("first_hop_order_id"),      // 第一跳订单 ID
  secondHopOrderId: text("second_hop_order_id"),    // 第二跳订单 ID
  currentHop: integer("current_hop").default(1),    // 当前是第几跳
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
}, (table) => [
  index("idx_bridge_order_id").on(table.orderId),
  index("idx_bridge_user").on(table.userId),
  index("idx_bridge_status").on(table.status),
  index("idx_bridge_type").on(table.type),
  index("idx_bridge_created").on(table.createdAt),
  index("idx_bridge_cobo_deposit").on(table.coboDepositId),
]);

// 表9: Swap 订单明细表（Solana 链内 swap 或跨链 swap）
export const swapOrders = sqliteTable("swap_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: text("order_id").notNull().unique(),          // 内部 Swap 订单 ID
  userId: text("user_id").notNull(),                     // 用户 ID
  type: text("type").notNull(),                          // deposit | withdrawal
  // 来源
  sourceChain: text("source_chain").notNull(),           // Solana
  sourceToken: text("source_token").notNull(),           // USDT / SOL / 其他
  sourceAmount: text("source_amount").notNull(),         // 原始单位
  sourceAddress: text("source_address"),                 // 发起地址
  sourceTxHash: text("source_tx_hash"),                  // 发起链交易哈希
  // 目标
  destinationChain: text("destination_chain").notNull(), // Solana
  destinationToken: text("destination_token").notNull(), // USDC
  destinationAddress: text("destination_address").notNull(),
  expectedAmount: text("expected_amount"),               // 预期到账
  actualAmount: text("actual_amount"),                   // 实际到账
  // 费用
  protocolFee: text("protocol_fee"),                     // 协议费
  gasFee: text("gas_fee"),                               // Gas 费
  slippage: text("slippage"),                            // 滑点（百分比，如 "0.5"）
  // 工具
  swapTool: text("swap_tool"),                           // jupiter | lifi | raydium
  quoteId: text("quote_id"),                             // 报价 ID
  // 状态: pending_signature | signed | submitted | completed | failed
  status: text("status").notNull().default("pending_signature"),
  txHash: text("tx_hash"),                               // 执行交易哈希
  retryCount: integer("retry_count").default(0),
  lastError: text("last_error"),
  // 关联出入金
  depositId: text("deposit_id"),
  withdrawalId: text("withdrawal_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  completedAt: integer("completed_at", { mode: "timestamp_ms" }),
}, (table) => [
  index("idx_swap_order_id").on(table.orderId),
  index("idx_swap_user").on(table.userId),
  index("idx_swap_type").on(table.type),
  index("idx_swap_status").on(table.status),
  index("idx_swap_created").on(table.createdAt),
]);

// 表10: Ledger 事件表（资金变动原子性日志）
export const ledgerEvents = sqliteTable("ledger_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  eventId: text("event_id").notNull().unique(),          // 唯一事件 ID（UUID）
  userId: text("user_id").notNull(),                     // 用户 ID
  // 事件类型: deposit_detected | deposit_bridge_started | deposit_swap_started |
  //           deposit_completed | withdrawal_initiated | withdrawal_bridge_started |
  //           withdrawal_swap_started | withdrawal_completed | balance_updated |
  //           trading_enabled | trading_disabled | anomaly_detected
  eventType: text("event_type").notNull(),
  // 关联对象
  depositId: text("deposit_id"),
  withdrawalId: text("withdrawal_id"),
  bridgeOrderId: text("bridge_order_id"),
  swapOrderId: text("swap_order_id"),
  // 金额快照
  chain: text("chain"),
  token: text("token"),
  amount: text("amount"),
  balanceBefore: text("balance_before"),                 // 操作前余额
  balanceAfter: text("balance_after"),                   // 操作后余额
  // 元数据
  txHash: text("tx_hash"),
  metadata: text("metadata"),                            // JSON 额外信息
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_ledger_event_id").on(table.eventId),
  index("idx_ledger_user").on(table.userId),
  index("idx_ledger_type").on(table.eventType),
  index("idx_ledger_deposit").on(table.depositId),
  index("idx_ledger_withdrawal").on(table.withdrawalId),
  index("idx_ledger_created").on(table.createdAt),
]);

// 表11: 待 Bridge 汇总表（统计分配给用户的非 Solana 链待执行余额）
export const pendingBridgeSummary = sqliteTable("pending_bridge_summary", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  chain: text("chain").notNull(),                        // ETH, TRON, BSC, ARB 等
  token: text("token").notNull(),                        // USDT, USDC
  address: text("address").notNull(),                    // 用户专属充值地址
  pendingAmount: text("pending_amount").notNull().default("0"), // 待执行数量（原始单位）
  pendingCount: integer("pending_count").default(0),     // 待处理笔数
  lastDepositTxHash: text("last_deposit_tx_hash"),
  lastUpdated: integer("last_updated", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_pending_bridge_user").on(table.userId),
  index("idx_pending_bridge_chain").on(table.chain),
  index("idx_pending_bridge_addr").on(table.address),
]);

// 表12: 待 Swap 汇总表（统计分配给用户的 Solana 链非 USDC 待执行余额）
export const pendingSwapSummary = sqliteTable("pending_swap_summary", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  chain: text("chain").notNull().default("SOL"),         // Solana
  token: text("token").notNull(),                        // USDT, SOL 等
  address: text("address").notNull(),                    // Solana 钱包地址
  pendingAmount: text("pending_amount").notNull().default("0"),
  pendingCount: integer("pending_count").default(0),
  lastDepositTxHash: text("last_deposit_tx_hash"),
  lastUpdated: integer("last_updated", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_pending_swap_user").on(table.userId),
  index("idx_pending_swap_addr").on(table.address),
]);

// 表13: 通道异常交易明细表
export const channelExceptions = sqliteTable("channel_exceptions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  exceptionId: text("exception_id").notNull().unique(), // 异常记录 ID
  depositId: text("deposit_id"),
  withdrawalId: text("withdrawal_id"),
  bridgeOrderId: text("bridge_order_id"),
  swapOrderId: text("swap_order_id"),
  userId: text("user_id").notNull(),
  // deposit | withdrawal
  ioType: text("io_type").notNull(),
  // direct | bridge | swap
  channelType: text("channel_type").notNull(),
  chain: text("chain").notNull(),
  token: text("token").notNull(),
  amount: text("amount").notNull(),
  address: text("address"),
  // bridge_not_arrived | swap_not_arrived | amount_mismatch | timeout | signature_failed | other
  reason: text("reason").notNull(),
  detail: text("detail"),                               // 详细描述
  // open | resolved | ignored
  status: text("status").notNull().default("open"),
  resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
  resolvedBy: text("resolved_by"),
  resolveNote: text("resolve_note"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_exception_id").on(table.exceptionId),
  index("idx_exception_user").on(table.userId),
  index("idx_exception_status").on(table.status),
  index("idx_exception_type").on(table.ioType),
  index("idx_exception_created").on(table.createdAt),
]);

// 表14: 风控限额表（用户每日 Bridge/Swap 使用量）
export const riskLimits = sqliteTable("risk_limits", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  dateKey: text("date_key").notNull(),                  // YYYY-MM-DD
  bridgeCountToday: integer("bridge_count_today").default(0),
  bridgeAmountToday: text("bridge_amount_today").default("0"), // USD，6位精度
  swapCountToday: integer("swap_count_today").default(0),
  swapAmountToday: text("swap_amount_today").default("0"),
  withdrawCountToday: integer("withdraw_count_today").default(0),
  withdrawAmountToday: text("withdraw_amount_today").default("0"),
  isBlocked: integer("is_blocked", { mode: "boolean" }).default(false),
  blockReason: text("block_reason"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_risk_user_date").on(table.userId, table.dateKey),
  index("idx_risk_blocked").on(table.isBlocked),
]);

// 表15: 出金审批工作流表（大额提现 >10000 USDC 需人工审批）
export const withdrawalApprovals = sqliteTable("withdrawal_approvals", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  approvalId: text("approval_id").notNull().unique(),    // 审批单 ID
  withdrawId: text("withdraw_id").notNull(),             // 关联 withdrawals.withdraw_id
  userId: text("user_id").notNull(),
  amount: text("amount").notNull(),                      // USD 金额（字符串存储）
  tokenId: text("token_id").notNull(),                   // USDC 等
  chainId: text("chain_id").notNull(),
  toAddress: text("to_address").notNull(),
  // WAIT | APPROVE | REJECT
  status: text("status").notNull().default("WAIT"),
  // 审批人1
  approver1: text("approver_1"),
  approver1At: integer("approver_1_at", { mode: "timestamp_ms" }),
  approver1Action: text("approver_1_action"),            // approve | reject
  approver1Ip: text("approver_1_ip"),                    // 操作人 IP（§6.2 审批留痕）
  // 审批人2
  approver2: text("approver_2"),
  approver2At: integer("approver_2_at", { mode: "timestamp_ms" }),
  approver2Action: text("approver_2_action"),
  approver2Ip: text("approver_2_ip"),                    // 操作人 IP（§6.2 审批留痕）
  reason: text("reason"),                                // 拒绝原因
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_wa_approval_id").on(table.approvalId),
  index("idx_wa_withdraw_id").on(table.withdrawId),
  index("idx_wa_user_id").on(table.userId),
  index("idx_wa_status").on(table.status),
]);

// 表16: OTP 验证码表（出金安全验证）
export const otpVerifications = sqliteTable("otp_verifications", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  otpId: text("otp_id").notNull().unique(),              // 验证记录 ID
  userId: text("user_id").notNull(),
  purpose: text("purpose").notNull().default("withdrawal"), // withdrawal
  code: text("code").notNull(),                          // 6 位数字
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
  verifyCode: text("verify_token"),                      // 核验成功后颁发的一次性令牌
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_otp_id").on(table.otpId),
  index("idx_otp_user").on(table.userId),
  index("idx_otp_token").on(table.verifyCode),
]);

// 表17: 渠道配置表（管理后台维护）
export const channelConfigs = sqliteTable("channel_configs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  channelId: text("channel_id").notNull().unique(),      // 渠道唯一 ID
  channelName: text("channel_name").notNull(),           // 展示名称
  channelType: text("channel_type").notNull(),           // bridge | swap | bridge_swap
  sortOrder: integer("sort_order").notNull().default(0), // 权重排序
  integrationMode: text("integration_mode").notNull().default("API"), // API | SDK | contract
  officialUrl: text("official_url").default(""),         // 官网/文档地址
  apiKey: text("api_key").default(""),                   // API Key
  feeType: text("fee_type").notNull().default("percentage"), // fixed | percentage
  feeRate: text("fee_rate").default("0"),                // 收费值
  markupEnabled: integer("markup_enabled", { mode: "boolean" }).notNull().default(false), // 交易加价开关
  markupType: text("markup_type"),                       // fixed | percentage | null
  markupValue: text("markup_value").default("0"),        // 加价值
  slippageMode: text("slippage_mode").default("auto"),   // auto | fixed
  slippageValue: text("slippage_value").default("0"),   // fixed slippage %
  supportsAtomic: integer("supports_atomic", { mode: "boolean" }).notNull().default(true),         // 是否支持原子交易
  supportsAutoRefund: integer("supports_auto_refund", { mode: "boolean" }).notNull().default(true), // 是否支持自动回退
  supportsManualRecovery: integer("supports_manual_recovery", { mode: "boolean" }).notNull().default(true), // 是否支持人工捞回
  orderValiditySeconds: integer("order_validity_seconds"),   // 订单有效时长(s)
  timeoutCancelSeconds: integer("timeout_cancel_seconds"),   // 超时未完成取消(s)
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  minAmount: text("min_amount").default("0"),            // 最小出金额
  maxAmount: text("max_amount").default("0"),            // 最大出金额（0=不限）
  configJson: text("config_json"),                       // 额外配置（JSON）
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_cc_channel_id").on(table.channelId),
  index("idx_cc_type").on(table.channelType),
  index("idx_cc_active").on(table.isActive),
]);

// 表19: 通道商支持的链和币种配置
export const channelTokenConfigs = sqliteTable("channel_token_configs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  channelId: text("channel_id").notNull(),               // 关联 channel_configs.channel_id
  chainId: text("chain_id").notNull(),                   // ETH | SOL | TRON | BSC | ARB | BASE | OP
  tokenSymbol: text("token_symbol").notNull(),           // ETH | USDT | USDC ...
  contractAddress: text("contract_address").default(""), // 合约地址
  contractDecimals: integer("contract_decimals").notNull().default(18), // 合约小数位
  minDepositAmount: text("min_deposit_amount").notNull().default("0"),  // 最低入金交易数量
  sellEnabled: integer("sell_enabled", { mode: "boolean" }).notNull().default(true), // 出售状态
  buyEnabled: integer("buy_enabled",   { mode: "boolean" }).notNull().default(true), // 购买状态
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_ctc_channel").on(table.channelId),
  index("idx_ctc_chain").on(table.channelId, table.chainId),
  uniqueIndex("idx_ctc_uniq").on(table.channelId, table.chainId, table.tokenSymbol),
]);

// 出入金币种配置（由 mullet Java 定时推送同步，镜像 mullet_deposit_withdraw_config）
// worker 不可达内网 MySQL，故由 trade-solana 周期 POST /api/deposit-config/sync 推送全量。
export const depositWithdrawConfig = sqliteTable("deposit_withdraw_config", {
  id:                       integer("id").primaryKey({ autoIncrement: true }),
  configId:                 text("config_id"),                  // mullet 侧主键（字符串存，防精度丢失）
  chainNetwork:             text("chain_network").notNull(),    // Ethereum / Tron / Solana
  currency:                 text("currency").notNull(),         // USDC / USDT
  icon:                     text("icon"),
  contractAddress:          text("contract_address").notNull(),
  contractDecimals:         integer("contract_decimals").notNull().default(6),
  displayDecimals:          integer("display_decimals").notNull().default(4),
  minDepositAmount:         text("min_deposit_amount").notNull().default("0"),
  minWithdrawAmount:        text("min_withdraw_amount").notNull().default("0"),
  maxWithdrawAmount:        text("max_withdraw_amount").notNull().default("0"),
  withdrawServiceFeeRate:   text("withdraw_service_fee_rate").notNull().default("0"),
  withdrawStatus:           integer("withdraw_status").notNull().default(0), // 1-开 0-关
  depositStatus:            integer("deposit_status").notNull().default(0),  // 1-开 0-关
  // 出金自动放行额度（源头：trade-core mullet_chain_withdraw_auto_approval_strategy.auto_approval_amount，
  // 随 Java DepositConfigSyncTask 每 5 分钟推送）。Co-Signer L1 单笔闸门与 Java L1/L2 路由同源联动；"0"=未配置
  autoApprovalAmount:       text("auto_approval_amount").notNull().default("0"),
  updatedAt:                integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => ({
  uniqChainContract: uniqueIndex("idx_dwc_chain_contract").on(t.chainNetwork, t.contractAddress),
  idxChain:          index("idx_dwc_chain").on(t.chainNetwork),
}));

export type DepositWithdrawConfig    = typeof depositWithdrawConfig.$inferSelect;
export type NewDepositWithdrawConfig = typeof depositWithdrawConfig.$inferInsert;

// 表18: 出入金币种配置表（按链+币种维护合约/限额/状态）
export const tokenConfigs = sqliteTable("token_configs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  chainId: text("chain_id").notNull(),                   // ETH, SOL, TRON, BSC, ARB, BASE, OP
  tokenSymbol: text("token_symbol").notNull(),           // ETH, USDT, USDC, BNB, ARB
  contractAddress: text("contract_address"),             // 合约地址（原生币可为空）
  contractDecimals: integer("contract_decimals").notNull().default(18), // 合约小数位
  displayDecimals: integer("display_decimals").notNull().default(4),   // 最小展示位
  minDepositAmount: text("min_deposit_amount").notNull().default("0"),  // 最低入金数量
  minWithdrawalAmount: text("min_withdrawal_amount").notNull().default("0"), // 最低出金数量
  maxWithdrawalAmount: text("max_withdrawal_amount").notNull().default("0"), // 单笔最高出金（0=不限）
  withdrawalFeeRate: text("withdrawal_fee_rate").notNull().default("0"),    // 出金手续费率（在 Gas/协议费上增加，如 "0.2" 表示 0.2%）
  withdrawalServiceFeeRate: text("withdrawal_service_fee_rate").notNull().default("0"), // 出金服务费率（用户侧，如 "0.2" 表示 0.2%）
  withdrawalEnabled: integer("withdrawal_enabled", { mode: "boolean" }).notNull().default(true),
  depositEnabled: integer("deposit_enabled",    { mode: "boolean" }).notNull().default(true),
  logoUrl: text("logo_url").notNull().default(""),                          // 币种图标 URL
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_tc_chain").on(table.chainId),
  index("idx_tc_chain_token").on(table.chainId, table.tokenSymbol),
]);

// 表19: 热钱包监控 —— 监听某个具体钱包(label 标识用途，如"MUSD管理"/"出金热钱包L1")
// 的某个币种余额，超低/超高各自可选阈值，Lark 告警。唯一键是 (链+地址+币种)，
// 不是 (链+币种)——同一条链上常有多个不同用途的钱包需要各自独立监控（不能互相覆盖）。
export const hotWalletWatch = sqliteTable("hot_wallet_watch", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  label: text("label").notNull().default(""),            // 钱包标识/用途，如 "MUSD管理"/"出金热钱包L1"/"归集LB-LD"
  chainId: text("chain_id").notNull(),                   // ETH, SOL, TRON, BSC
  token: text("token").notNull(),                        // USDT, USDC
  walletAddress: text("wallet_address").notNull(),       // 被监控的钱包地址
  lowThreshold: text("low_threshold"),                   // 超低阈值；null=不监控超低
  highThreshold: text("high_threshold"),                 // 超高阈值；null=不监控超高
  lastStatus: text("last_status").notNull().default("normal"), // normal | low | high（用于状态变化去重告警）
  lastAlertedAt: integer("last_alerted_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  uniqueIndex("idx_hww_chain_addr_token").on(table.chainId, table.walletAddress, table.token),
]);

// ==================== Types ====================

export type CoboWallet = typeof coboWallets.$inferSelect;
export type CoboAddress = typeof coboAddresses.$inferSelect;
export type UserDepositAddress = typeof userDepositAddresses.$inferSelect;
export type UserBalance = typeof userBalances.$inferSelect;
export type Deposit = typeof chainDeposits.$inferSelect;
export type Withdrawal = typeof withdrawals.$inferSelect;
export type TransactionLog = typeof transactionLogs.$inferSelect;
export type BridgeOrder = typeof bridgeOrders.$inferSelect;
export type SwapOrder = typeof swapOrders.$inferSelect;
export type LedgerEvent = typeof ledgerEvents.$inferSelect;
export type PendingBridgeSummary = typeof pendingBridgeSummary.$inferSelect;
export type PendingSwapSummary = typeof pendingSwapSummary.$inferSelect;
export type ChannelException = typeof channelExceptions.$inferSelect;
export type RiskLimit = typeof riskLimits.$inferSelect;
export type WithdrawalApproval = typeof withdrawalApprovals.$inferSelect;
export type OtpVerification = typeof otpVerifications.$inferSelect;
export type ChannelConfig      = typeof channelConfigs.$inferSelect;
export type ChannelTokenConfig = typeof channelTokenConfigs.$inferSelect;
export type MonitoredWallet = typeof monitoredWallets.$inferSelect;

// ─── 对账批次 ────────────────────────────────────────────────────────────────
export const reconciliationBatches = sqliteTable("reconciliation_batches", {
  id:               integer("id").primaryKey({ autoIncrement: true }),
  batchNo:          text("batch_no").notNull().unique(),
  userId:           text("user_id"),
  tradeAccountId:   text("trade_account_id"),
  walletAddress:    text("wallet_address"),
  type:             text("type").notNull().default("deposit"),       // deposit | withdrawal
  executedAt:       integer("executed_at"),                          // ms timestamp
  batchTxTotal:     text("batch_tx_total"),                          // USDC 最小单位字符串（比对中可为空）
  onchainTxTotal:   text("onchain_tx_total"),                        // 链上总额（可为空）
  difference:       text("difference").notNull().default("0"),       // 差额 USDC
  differenceCount:  integer("difference_count").notNull().default(0),// 差额笔数
  // comparing | difference_pending | auto_fixing | closed
  status:           text("status").notNull().default("comparing"),
  details:          text("details"),                                // 三方对账差异明细 JSON（§7.6）
  closedAt:         integer("closed_at"),                            // ms timestamp
  createdAt:        integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:        integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => ({
  idxBatchNo:  index("idx_reconciliation_batch_no").on(t.batchNo),
  idxStatus:   index("idx_reconciliation_status").on(t.status),
  idxType:     index("idx_reconciliation_type").on(t.type),
  idxUser:     index("idx_reconciliation_user").on(t.userId),
  idxAccount:  index("idx_reconciliation_account").on(t.tradeAccountId),
}));

export type NewCoboWallet = typeof coboWallets.$inferInsert;
export type NewCoboAddress = typeof coboAddresses.$inferInsert;
export type NewUserDepositAddress = typeof userDepositAddresses.$inferInsert;
export type NewUserBalance = typeof userBalances.$inferInsert;
export type NewDeposit = typeof chainDeposits.$inferInsert;
export type NewWithdrawal = typeof withdrawals.$inferInsert;
export type NewTransactionLog = typeof transactionLogs.$inferInsert;
export type NewBridgeOrder = typeof bridgeOrders.$inferInsert;
export type NewSwapOrder = typeof swapOrders.$inferInsert;
export type NewLedgerEvent = typeof ledgerEvents.$inferInsert;
export type NewPendingBridgeSummary = typeof pendingBridgeSummary.$inferInsert;
export type NewPendingSwapSummary = typeof pendingSwapSummary.$inferInsert;
export type NewChannelException = typeof channelExceptions.$inferInsert;
export type NewRiskLimit = typeof riskLimits.$inferInsert;
export type NewWithdrawalApproval = typeof withdrawalApprovals.$inferInsert;
export type NewOtpVerification = typeof otpVerifications.$inferInsert;
export type NewChannelConfig      = typeof channelConfigs.$inferInsert;
export type NewChannelTokenConfig = typeof channelTokenConfigs.$inferInsert;
export type TokenConfig           = typeof tokenConfigs.$inferSelect;
export type NewTokenConfig = typeof tokenConfigs.$inferInsert;
export type ReconciliationBatch    = typeof reconciliationBatches.$inferSelect;
export type NewReconciliationBatch = typeof reconciliationBatches.$inferInsert;
export type NewMonitoredWallet = typeof monitoredWallets.$inferInsert;

// ─── 用户交易明细 ─────────────────────────────────────────────────────────────
export const userTransactions = sqliteTable("user_transactions", {
  id:              integer("id").primaryKey({ autoIncrement: true }),
  orderId:         text("order_id").notNull().unique(),   // 内部交易订单ID
  txHash:          text("tx_hash"),                       // 链上 TxHash
  userId:          text("user_id").notNull(),             // 用户 ID
  tradeAccountId:  text("trade_account_id"),              // 交易账户 ID
  walletAddress:   text("wallet_address"),                // 账户链上地址
  // type: deposit | withdrawal | open_position | close_position | transfer
  type:            text("type").notNull().default("deposit"),
  fromAddress:     text("from_address"),                  // 发起地址
  toAddress:       text("to_address"),                    // 接收地址
  amount:          text("amount").notNull().default("0"), // 带符号数字字符串（USDC），"+3000.113" / "-413.2341"
  // status: pending_packing | packing_failed | packing_success | on_chain_confirming | confirmed | confirmation_failed
  status:          text("status").notNull().default("pending_packing"),
  tradedAt:        integer("traded_at"),                  // 交易时间 ms
  createdAt:       integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:       integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => ({
  idxOrderId:  index("idx_user_tx_order_id").on(t.orderId),
  idxUser:     index("idx_user_tx_user_id").on(t.userId),
  idxAccount:  index("idx_user_tx_account").on(t.tradeAccountId),
  idxType:     index("idx_user_tx_type").on(t.type),
  idxStatus:   index("idx_user_tx_status").on(t.status),
  idxTradedAt: index("idx_user_tx_traded_at").on(t.tradedAt),
}));

export type UserTransaction    = typeof userTransactions.$inferSelect;
export type NewUserTransaction = typeof userTransactions.$inferInsert;

// ─── 补入金记录表（Swap/Bridge 滑点资损补贴） ─────────────────────────────────
// 当用户通过其他链入金经 Swap 或 Bridge 到账 USDC 数量小于初始入金数量时，
// 系统根据初始交易 TxHash 的金额铸造等额 MUSD，并将差额记录在此表中。
export const depositCompensations = sqliteTable("deposit_compensations", {
  id:                   integer("id").primaryKey({ autoIncrement: true }),
  compensationId:       text("compensation_id").notNull().unique(),  // 补贴记录 ID
  userId:               text("user_id").notNull(),                   // 用户 ID（tradeAccountId）
  depositId:            text("deposit_id"),                          // 关联 deposits.deposit_id（可为空）
  bridgeOrderId:        text("bridge_order_id"),                     // 关联 bridge_orders.order_id（Bridge 场景）
  swapOrderId:          text("swap_order_id"),                       // 关联 swap_orders.order_id（Swap 场景）
  sourceChain:          text("source_chain").notNull(),              // 初始入金来源链 ETH / TRON / BSC / SOL ...
  sourceToken:          text("source_token").notNull(),              // 初始入金代币 USDT / USDC
  originalTxHash:       text("original_tx_hash"),                   // 初始入金 TxHash（链上溯源依据）
  // 以下金额均为 MUSD/USDC 最小单位（6 位精度，整数字符串）
  originalAmount:       text("original_amount").notNull(),           // 初始入金金额（归一化 6 dec）
  actualReceivedAmount: text("actual_received_amount").notNull(),    // Bridge/Swap 后实际到账 USDC 金额
  compensationAmount:   text("compensation_amount").notNull(),       // 补贴金额 = originalAmount - actualReceivedAmount
  mintTxSignature:      text("mint_tx_signature"),                   // Solana 铸币交易签名
  // pending | completed | failed
  status:               text("status").notNull().default("pending"),
  errorMessage:         text("error_message"),
  createdAt:            integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt:            integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => ({
  idxCompensationId: index("idx_dc_compensation_id").on(t.compensationId),
  idxUser:           index("idx_dc_user_id").on(t.userId),
  idxDepositId:      index("idx_dc_deposit_id").on(t.depositId),
  idxBridgeOrderId:  index("idx_dc_bridge_order_id").on(t.bridgeOrderId),
  idxSwapOrderId:    index("idx_dc_swap_order_id").on(t.swapOrderId),
  idxStatus:         index("idx_dc_status").on(t.status),
  idxCreatedAt:      index("idx_dc_created_at").on(t.createdAt),
}));

export type DepositCompensation    = typeof depositCompensations.$inferSelect;
export type NewDepositCompensation = typeof depositCompensations.$inferInsert;

// ============================================================
// 入金补单记录（管理后台人工补录）
// ============================================================
export const depositFillOrders = sqliteTable("deposit_fill_orders", {
  id:               integer("id").primaryKey({ autoIncrement: true }),
  fillOrderNo:      text("fill_order_no").notNull().unique(),        // 补单号（系统生成）
  userOrderNo:      text("user_order_no"),                           // 客户入金订单号
  tradeAccountId:   text("trade_account_id"),                        // 交易账户 ID
  tradeAccountAddress: text("trade_account_address"),               // 交易账户入金地址
  channelOrderNo:   text("channel_order_no"),                        // 渠道订单号
  channelName:      text("channel_name"),                            // 渠道名称
  channelType:      text("channel_type"),                            // 渠道类型
  orderAmount:      text("order_amount"),                            // 订单法币金额
  baseOrderAmount:  text("base_order_amount"),                       // 基准货币金额（USD）
  actualAmount:     text("actual_amount"),                           // 实际转入金额（法币）
  receiptAmount:    text("receipt_amount"),                          // 到账金额（法币）
  baseReceiptAmount:text("base_receipt_amount"),                     // 到账金额（USD）
  exchangeRate:     text("exchange_rate"),                           // 汇率
  symbol:           text("symbol"),                                  // 法币单位
  baseCurrency:     text("base_currency"),                           // 基准货币
  txHash:           text("tx_hash"),                                 // 链上 TxHash（人工填写）
  isCollected:      integer("is_collected", { mode: "boolean" }).default(false), // 是否已归集
  remark:           text("remark"),                                  // 补单备注
  voucherPicture:   text("voucher_picture"),                         // 凭证图片（多张逗号隔开）
  // WAIT_CALLBACK | RECEIPT
  status:           text("status").notNull().default("WAIT_CALLBACK"),
  createdAt:        integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt:        integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (t) => ({
  idxFillOrderNo:    index("idx_dfo_fill_order_no").on(t.fillOrderNo),
  idxUserOrderNo:    index("idx_dfo_user_order_no").on(t.userOrderNo),
  idxTradeAccountId: index("idx_dfo_trade_account_id").on(t.tradeAccountId),
  idxStatus:         index("idx_dfo_status").on(t.status),
  idxCreatedAt:      index("idx_dfo_created_at").on(t.createdAt),
}));

export type DepositFillOrder    = typeof depositFillOrders.$inferSelect;
export type NewDepositFillOrder = typeof depositFillOrders.$inferInsert;

// ============================================================
// MUSD 任务表（发放/回收）
// ============================================================
export const musdTasks = sqliteTable("musd_tasks", {
  id:             integer("id").primaryKey({ autoIncrement: true }),
  taskId:         text("task_id").notNull().unique(),     // 内部任务ID
  ledgerFlowId:   text("ledger_flow_id"),                 // 关联流水单ID
  relatedOrderId: text("related_order_id"),               // 关联出/入金单ID
  userId:         text("user_id"),                        // 用户ID
  userAddress:    text("user_address"),                   // 用户地址
  // type: mint（发放）| burn（回收）
  type:           text("type").notNull(),
  txHash:         text("tx_hash"),                        // 链上 TxHash
  amount:         text("amount").notNull().default("0"),  // 执行数量（MUSD，6位精度整数字符串）
  // status: pending_packing | packing_failed | packing_success | on_chain_confirming | confirmed | confirmation_failed
  status:         text("status").notNull().default("pending_packing"),
  executedAt:     integer("executed_at"),                 // 执行时间 ms
  createdAt:      integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:      integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => ({
  idxTaskId:   index("idx_musd_task_id").on(t.taskId),
  idxUser:     index("idx_musd_task_user").on(t.userId),
  idxType:     index("idx_musd_task_type").on(t.type),
  idxStatus:   index("idx_musd_task_status").on(t.status),
  idxCreatedAt: index("idx_musd_task_created_at").on(t.createdAt),
}));

export type MusdTask    = typeof musdTasks.$inferSelect;
export type NewMusdTask = typeof musdTasks.$inferInsert;

// ============================================================
// MUSD 链上交易记录（从链上同步）
// ============================================================
export const musdTransactions = sqliteTable("musd_transactions", {
  id:          integer("id").primaryKey({ autoIncrement: true }),
  signature:   text("signature").notNull().unique(),     // Solana 交易签名
  txHash:      text("tx_hash"),                          // TxHash（与 signature 相同，兼容字段）
  fromAddress: text("from_address"),                     // 发起地址
  toAddress:   text("to_address"),                       // 接收地址
  amount:      text("amount").notNull().default("0"),    // 交易数量（MUSD，6位精度整数字符串）
  gasFee:      text("gas_fee"),                          // Gas费（SOL）
  memo:        text("memo"),                             // 业务审计 Memo（如 pnl/carry/fee/net）
  tradeAccountId: text("trade_account_id"),              // 关联交易账户（可空，历史链上回填可能无法解析）
  relatedOrderId: text("related_order_id"),              // 关联业务订单/流水号
  // status: pending_packing | packing_failed | packing_success | on_chain_confirming | confirmed | confirmation_failed
  status:      text("status").notNull().default("pending_packing"),
  // type: issue(发放) | recycle(回收) | treasury_topup(Treasury自动补水) | trade_settlement(交易结算) |
  //       agent_rebate(代理商返佣提现) | activity(活动支出) | adjustment(调账) | other(其他)
  // 广播时可为 null，由 cron classifyMusdTxTypes 按 tx_key 与平台钱包地址分类
  type:        text("type"),
  tradedAt:    integer("traded_at"),                     // 交易时间 ms
  createdAt:   integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:   integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => ({
  idxSignature: index("idx_musd_tx_signature").on(t.signature),
  idxStatus:    index("idx_musd_tx_status").on(t.status),
  idxType:      index("idx_musd_tx_type").on(t.type),
  idxTradedAt:  index("idx_musd_tx_traded_at").on(t.tradedAt),
}));

export type MusdTransaction    = typeof musdTransactions.$inferSelect;
export type NewMusdTransaction = typeof musdTransactions.$inferInsert;

// ============================================================
// 平台钱包表（冷/热钱包管理）
// ============================================================
export const platformWallets = sqliteTable("platform_wallets", {
  id:             integer("id").primaryKey({ autoIncrement: true }),
  walletId:       text("wallet_id").notNull().unique(),   // 内部钱包ID
  walletName:     text("wallet_name"),                    // 钱包名称
  avatarUrl:      text("avatar_url"),                     // 头像图片URL
  // type（V2.0 六大平台钱包）:
  //   sol_collect   — Safeheron SOL 归集钱包（承接全用户 USDC/USDT 入金归集；旧名 usdc_cold）
  //   withdraw_hot  — 多链出金热钱包（SOL/EVM(ETH·BSC)/TRON，Safeheron 托管）
  //   musd_manager  — MUSD 管理钱包（入金发放 + 出金回收）
  //   musd_ld       — LD 交易结算钱包（盈亏/手续费/库存费）
  //   musd_agent    — 代理商返佣钱包
  //   musd_activity — 活动支出钱包
  // 兼容旧值：cold → sol_collect(旧 usdc_cold)、hot → withdraw_hot(旧 usdc_hot)
  type:           text("type").notNull(),
  // safeheronWalletId: 对应 Safeheron Vault Account 的 accountKey（平台钱包全部由 Safeheron 托管签名）
  safeheronWalletId: text("safeheron_wallet_id"),
  // coinKey: 该钱包持有/操作的主币种 Safeheron coinKey，如 SOL_USDC | SOL_MUSD
  coinKey:        text("coin_key"),
  // walletPurpose: 人类可读用途说明（§3 钱包规范）
  walletPurpose:  text("wallet_purpose"),
  chainId:        text("chain_id"),                       // 固定 SOL（六大钱包仅部署于 Solana）
  address:        text("address").notNull(),              // 钱包地址
  balance:        text("balance").notNull().default("0"), // 当前余额（6位精度字符串）
  maxCapacity:    text("max_capacity"),                   // 最大存储量
  healthCapacity: text("health_capacity"),                // 健康存储量（热钱包预警阈值）
  weightOrder:    integer("weight_order").default(1),     // 权重排序
  // status: active | frozen
  status:         text("status").notNull().default("active"),
  lastSyncAt:     integer("last_sync_at"),                // 余额最后同步时间 ms
  createdAt:      integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:      integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => ({
  idxWalletId:  index("idx_pw_wallet_id").on(t.walletId),
  idxType:      index("idx_pw_type").on(t.type),
  idxChain:     index("idx_pw_chain").on(t.chainId),
  idxStatus:    index("idx_pw_status").on(t.status),
}));

export type PlatformWallet    = typeof platformWallets.$inferSelect;
export type NewPlatformWallet = typeof platformWallets.$inferInsert;

// ============================================================
// MUSD Treasury 自动调拨规则与审计
// ============================================================
// Treasury 本身的 Safeheron accountKey 只从 Worker secret 注入；本表仅保存四个固定
// 平台钱包的业务参数，绝不保存 API 凭证或私钥。阈值/目标/上限均使用十进制字符串，
// 避免资金计算经过 JS number。
export const musdTreasuryTopupRules = sqliteTable("musd_treasury_topup_rules", {
  id:            integer("id").primaryKey({ autoIncrement: true }),
  walletType:    text("wallet_type").notNull().unique(),
  enabled:       integer("enabled", { mode: "boolean" }).notNull().default(false),
  threshold:     text("threshold").notNull().default("10000"),
  targetBalance: text("target_balance").notNull().default("10000"),
  maxOnce:       text("max_once").notNull().default("10000"),
  updatedBy:     text("updated_by"),
  createdAt:     integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:     integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => [
  uniqueIndex("idx_musd_topup_rule_wallet").on(t.walletType),
  index("idx_musd_topup_rule_enabled").on(t.enabled),
]);

export const musdTreasuryTopupRecords = sqliteTable("musd_treasury_topup_records", {
  id:                  integer("id").primaryKey({ autoIncrement: true }),
  walletType:          text("wallet_type").notNull(),
  customerRefId:       text("customer_ref_id").notNull().unique(),
  safeheronTxKey:      text("safeheron_tx_key"),
  amount:              text("amount").notNull(),
  balanceBefore:       text("balance_before").notNull(),
  treasuryBalanceBefore: text("treasury_balance_before").notNull(),
  status:              text("status").notNull().default("pending"),
  error:               text("error"),
  createdAt:           integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:           integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => [
  uniqueIndex("idx_musd_topup_record_ref").on(t.customerRefId),
  index("idx_musd_topup_record_wallet_time").on(t.walletType, t.createdAt),
  index("idx_musd_topup_record_status").on(t.status),
]);

export type MusdTreasuryTopupRule = typeof musdTreasuryTopupRules.$inferSelect;
export type MusdTreasuryTopupRecord = typeof musdTreasuryTopupRecords.$inferSelect;

// ============================================================
// USDC 归集交易记录
// ============================================================
export const collectionTransactions = sqliteTable("collection_transactions", {
  id:              integer("id").primaryKey({ autoIncrement: true }),
  txId:            text("tx_id").notNull().unique(),       // 内部交易ID
  taskId:          text("task_id"),                        // 所属归集任务ID（FK→collection_tasks.task_id）
  tradeAccountId:  text("trade_account_id"),               // 交易账户ID
  signature:       text("signature"),                      // Solana 签名
  txHash:          text("tx_hash"),                        // TxHash
  providerTxId:    text("provider_tx_id"),                 // Privy transaction_id（sponsored EVM 最终 hash 查询键）
  userOperationHash: text("user_operation_hash"),          // Privy sponsored EVM user_operation_hash
  fromAddress:     text("from_address"),                   // 发起地址
  toWallet:        text("to_wallet"),                      // 归集到账钱包地址
  amount:          text("amount").notNull().default("0"),  // 归集数量（USDC，6位精度字符串）
  gasFee:          text("gas_fee"),                        // Gas费（SOL）
  errCode:         text("err_code"),                       // 结构化失败码（如 SWEEP_FAILED / CHAIN_REVERT）
  errMsg:          text("err_msg"),                        // 原始失败原因（截断后落库，供运维排查）
  // status: pending_packing | packing_failed | packing_success | on_chain_confirming | confirmed | confirmation_failed
  status:          text("status").notNull().default("pending_packing"),
  collectedAt:     integer("collected_at"),                // 归集时间 ms
  createdAt:       integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:       integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => ({
  idxTxId:      index("idx_ct_tx_id").on(t.txId),
  idxTaskId:    index("idx_ct_task_id").on(t.taskId),
  idxSignature: index("idx_ct_signature").on(t.signature),
  idxTxHash:    index("idx_ct_tx_hash").on(t.txHash),
  uniqProviderTxId: uniqueIndex("idx_ct_provider_tx_id").on(t.providerTxId),
  idxStatus:    index("idx_ct_status").on(t.status),
  idxCollectedAt: index("idx_ct_collected_at").on(t.collectedAt),
}));

export type CollectionTransaction    = typeof collectionTransactions.$inferSelect;
export type NewCollectionTransaction = typeof collectionTransactions.$inferInsert;

// ============================================================
// Gas费交易记录
// ============================================================
export const gasTransactions = sqliteTable("gas_transactions", {
  id:             integer("id").primaryKey({ autoIncrement: true }),
  txId:           text("tx_id").notNull().unique(),        // 内部交易ID
  txHash:         text("tx_hash"),                         // TxHash
  chainId:        text("chain_id").notNull(),              // SOL | ETH | TRON | BNB
  provider:       text("provider").notNull().default("unknown"), // privy-gas-sponsorship | catfee | tronsave | safeheron-gas-service | gas-wallet
  accountKey:     text("account_key"),                     // Gas 账户稳定标识，用于账户级汇总/钻取
  accountName:    text("account_name"),                    // Gas 账户展示名（写入时快照）
  // txType: open_position | close_position | transfer | deposit | withdrawal | collection | activation（TRON 地址激活）
  txType:         text("tx_type").notNull(),
  token:          text("token"),                           // 交易币种（MUSD / USDC / USDT）
  gasCurrency:    text("gas_currency"),                    // Gas费币种（SOL / ETH / TRX / BNB）
  gasAmount:      text("gas_amount"),                      // Gas费数量
  fromAddress:    text("from_address"),                    // 发起地址
  toWallet:       text("to_wallet"),                       // 到账钱包
  // status: pending_packing | packing_failed | packing_success | on_chain_confirming | confirmed | confirmation_failed
  status:         text("status").notNull().default("pending_packing"),
  tradedAt:       integer("traded_at"),                    // 交易时间 ms
  createdAt:      integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:      integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => ({
  idxTxId:    index("idx_gt_tx_id").on(t.txId),
  idxChain:   index("idx_gt_chain").on(t.chainId),
  idxProvider: index("idx_gt_provider").on(t.provider),
  idxType:    index("idx_gt_type").on(t.txType),
  idxStatus:  index("idx_gt_status").on(t.status),
  idxTradedAt: index("idx_gt_traded_at").on(t.tradedAt),
}));

export type GasTransaction    = typeof gasTransactions.$inferSelect;
export type NewGasTransaction = typeof gasTransactions.$inferInsert;

// 每日 Gas 账单与链上实付逐笔/聚合对账明细
export const gasReconciliationRecords = sqliteTable("gas_reconciliation_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  reconDate: text("recon_date").notNull(),
  provider: text("provider").notNull(),
  providerTxKey: text("provider_tx_key").notNull(),
  txHash: text("tx_hash"),
  chainId: text("chain_id"),
  gasCurrency: text("gas_currency"),
  billAmount: text("bill_amount").notNull().default("0"),
  onchainAmount: text("onchain_amount"),
  fxRateUsd: text("fx_rate_usd"),
  billValueUsd: text("bill_value_usd"),
  onchainValueUsd: text("onchain_value_usd"),
  differenceUsd: text("difference_usd"),
  status: text("status").notNull(), // matched | mismatch | missing_onchain | aggregate_only | provider_error
  details: text("details"),
  reconciledAt: integer("reconciled_at").notNull().$defaultFn(() => Date.now()),
}, (t) => [
  uniqueIndex("idx_grr_provider_tx").on(t.provider, t.providerTxKey),
  index("idx_grr_date_provider").on(t.reconDate, t.provider),
  index("idx_grr_status").on(t.status),
]);

export const gasReconciliationRuns = sqliteTable("gas_reconciliation_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  reconDate: text("recon_date").notNull(),
  provider: text("provider").notNull(),
  recordCount: integer("record_count").notNull().default(0),
  matchedCount: integer("matched_count").notNull().default(0),
  mismatchCount: integer("mismatch_count").notNull().default(0),
  billValueUsd: text("bill_value_usd").notNull().default("0"),
  onchainValueUsd: text("onchain_value_usd").notNull().default("0"),
  differenceUsd: text("difference_usd").notNull().default("0"),
  status: text("status").notNull(),
  startedAt: integer("started_at").notNull(),
  completedAt: integer("completed_at").notNull(),
}, (t) => [
  uniqueIndex("idx_grrun_date_provider").on(t.reconDate, t.provider),
  index("idx_grrun_status").on(t.status),
]);

// V4.4 Gas 监控规则、告警和补水审计表
export const gasMonitorRules = sqliteTable("gas_monitor_rules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  accountKey: text("account_key").notNull(),
  accountName: text("account_name").notNull(),
  provider: text("provider").notNull(),
  coinKey: text("coin_key").notNull(),
  p1Threshold: text("p1_threshold"),
  p1Operator: text("p1_operator").notNull().default("lte"),
  p1IntervalMinutes: integer("p1_interval_minutes").notNull().default(30),
  p2Threshold: text("p2_threshold"),
  p2Operator: text("p2_operator").notNull().default("lte"),
  p2IntervalMinutes: integer("p2_interval_minutes").notNull().default(120),
  quotaAmount: text("quota_amount"), // gte_percent 规则的额度分母（如 Privy 当日 Sponsorship USD 额度）
  responsible: text("responsible"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  // 已废弃：0012 迁移的 NOT NULL DEFAULT false 会把所有既有规则行（含 5 条种子数据）
  // 意外覆盖成"关闭自动补水"。保留列避免破坏历史数据，但读写一律改用下面的可空覆盖位。
  autoTopupEnabled: integer("auto_topup_enabled", { mode: "boolean" }).notNull().default(false),
  // NULL = 管理端从未设置过，遵循 env GAS_WALLET_AUTO_TOPUP_ENABLED 全局开关；
  // true/false = 管理端通过 POST /gas/monitor/auto-topup/save 显式设置的 per-account 偏好。
  autoTopupOverride: integer("auto_topup_override", { mode: "boolean" }),
  topupAmount: text("topup_amount"),
  // V4.4 原型「自动补水设置」四参数（0014 迁移，均可空=沿用 env/内置默认，见 checkAndTopUpGasWallet）：
  autoTopupThreshold: text("auto_topup_threshold"), // 触发阈值：目标账户余额低于该值才自动补水（覆盖 env CATFEE_MIN_TRX 口径）
  autoTopupTarget:    text("auto_topup_target"),    // 补至目标值：单次补水量 = target - 目标当前余额（覆盖固定补水量口径）
  autoTopupMaxOnce:   text("auto_topup_max_once"),  // 单次补水上限
  autoTopupMaxDay:    text("auto_topup_max_day"),   // 单日累计自动补水上限（按 gas_topup_records method=auto 当日合计判断）
  updatedBy: text("updated_by"),                     // 最近修改人（仅可信操作员身份/admin-api-key）
  lastUpdatedAt: integer("last_updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => [
  uniqueIndex("idx_gmr_account_coin").on(t.accountKey, t.coinKey),
  index("idx_gmr_provider").on(t.provider),
]);

export const gasMonitorAlerts = sqliteTable("gas_monitor_alerts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  accountKey: text("account_key").notNull(),
  accountName: text("account_name").notNull(),
  coinKey: text("coin_key").notNull(),
  level: text("level").notNull(),
  triggeredAt: integer("triggered_at").notNull(),
  recoveredAt: integer("recovered_at"),
  durationSeconds: integer("duration_seconds"),
  condition: text("condition").notNull(),
  reminderCount: integer("reminder_count").notNull().default(0),
  larkNotified: integer("lark_notified", { mode: "boolean" }).notNull().default(false),
  status: text("status").notNull().default("active"),
  createdAt: integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt: integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => [
  index("idx_gma_account_coin_status").on(t.accountKey, t.coinKey, t.status),
  index("idx_gma_triggered_at").on(t.triggeredAt),
]);

export const gasTopupRecords = sqliteTable("gas_topup_records", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  accountKey: text("account_key").notNull(),
  accountName: text("account_name").notNull(),
  coinKey: text("coin_key").notNull(),
  amount: text("amount").notNull(),
  operator: text("operator").notNull(),
  method: text("method").notNull(),
  note: text("note"),
  txHash: text("tx_hash"),
  txKey: text("tx_key"),
  fromAccountName: text("from_account_name"),
  idempotencyKey: text("idempotency_key").unique(),
  createdAt: integer("created_at").notNull().$defaultFn(() => Date.now()),
}, (t) => [
  index("idx_gtr_created_at").on(t.createdAt),
  index("idx_gtr_account_coin").on(t.accountKey, t.coinKey),
]);

export const gasProviderDailySpend = sqliteTable("gas_provider_daily_spend", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  provider: text("provider").notNull(),
  spendDate: text("spend_date").notNull(),
  amountUsd: text("amount_usd").notNull().default("0"),
  source: text("source").notNull(),
  updatedAt: integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => [
  uniqueIndex("idx_gpds_provider_date").on(t.provider, t.spendDate),
  index("idx_gpds_date").on(t.spendDate),
]);

export type GasMonitorRule = typeof gasMonitorRules.$inferSelect;
export type GasMonitorAlert = typeof gasMonitorAlerts.$inferSelect;
export type GasTopupRecord = typeof gasTopupRecords.$inferSelect;

export const assetDailySnapshots = sqliteTable("asset_daily_snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  snapshotDate: text("snapshot_date").notNull().unique(),
  realUReserve: text("real_u_reserve").notNull().default("0"),
  pendingCollection: text("pending_collection").notNull().default("0"),
  userMusdLiability: text("user_musd_liability").notNull().default("0"),
  reserveCoverageRate: text("reserve_coverage_rate"),
  createdAt: integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt: integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => [index("idx_ads_snapshot_date").on(t.snapshotDate)]);

// 归集任务表（每次批量归集产生一个任务）
export const collectionTasks = sqliteTable("collection_tasks", {
  id:             integer("id").primaryKey({ autoIncrement: true }),
  taskId:         text("task_id").notNull().unique(),      // 归集任务ID，如 DCRJ2026...
  chainId:        text("chain_id").notNull(),              // SOL | ETH | TRON | BNB
  token:          text("token").notNull(),                 // USDC | USDT
  totalWallets:   integer("total_wallets").notNull().default(0),    // 归集账户数
  totalAmount:    text("total_amount").notNull().default("0"),       // 归集数量（微单位存储，成功+失败都计入——失败也算"尝试归集了这么多"）
  plannedAmount:  text("planned_amount").notNull().default("0"),   // 计划/尝试归集金额（微单位）
  actualAmount:   text("actual_amount").notNull().default("0"),    // 已确认实际归集金额（微单位）
  gasAmount:      text("gas_amount").notNull().default("0"),       // 本批已确认 Gas 合计（展示单位）
  gasCurrency:    text("gas_currency"),                             // 本批 Gas 币种
  successCount:   integer("success_count").notNull().default(0),    // 归集成功笔数
  failCount:      integer("fail_count").notNull().default(0),       // 失败笔数
  // status: pending | running | completed | failed
  status:         text("status").notNull().default("pending"),
  // 触发来源：strategy:{strategyId} | fallback | manual | vaultrecon（对账巡检自动补账
  source:         text("source"),
  // 失败/异常说明，目前仅一种场景会写：手动归集全部命中被并发锁占用（非"余额为0"），
  // 见 executeCollection——status=failed 时前端应展示这里的原因，提示管理员重试
  note:           text("note"),
  createdAt:      integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:      integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => ({
  idxTaskId:  index("idx_ctask_task_id").on(t.taskId),
  idxChain:   index("idx_ctask_chain").on(t.chainId),
  idxStatus:  index("idx_ctask_status").on(t.status),
}));

export type CollectionTask    = typeof collectionTasks.$inferSelect;
export type NewCollectionTask = typeof collectionTasks.$inferInsert;

// 归集失败熔断计数（按 链+币种+地址 连续失败计数；成功清零，达阈值跳过后续尝试+告警一次）
export const collectionFailStreaks = sqliteTable("collection_fail_streaks", {
  id:           integer("id").primaryKey({ autoIncrement: true }),
  chainId:      text("chain_id").notNull(),
  token:        text("token").notNull(),
  address:      text("address").notNull(),
  streak:       integer("streak").notNull().default(0),      // 连续失败次数
  lastFailedAt: integer("last_failed_at"),                    // 最近一次失败时间 ms
  alertedAt:    integer("alerted_at"),                        // 达阈值告警时间 ms（防重复刷屏，只告警一次）
  createdAt:    integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:    integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => ({
  uniqAddr:  uniqueIndex("idx_cfs_chain_token_addr").on(t.chainId, t.token, t.address),
  idxStreak: index("idx_cfs_streak").on(t.streak),
}));

export type CollectionFailStreak = typeof collectionFailStreaks.$inferSelect;

// 归集策略表
export const collectionStrategies = sqliteTable("collection_strategies", {
  id:               integer("id").primaryKey({ autoIncrement: true }),
  strategyId:       text("strategy_id").notNull().unique(),    // 内部策略ID
  name:             text("name").notNull(),                    // 策略名称
  chainId:          text("chain_id").notNull(),                // SOL | ETH | TRON | BNB
  token:            text("token").notNull(),                   // USDC | USDT | ETH ...
  // triggerAmount: 用户子钱包余额超过此值即触发归集（微单位存储）
  triggerAmount:    text("trigger_amount").notNull(),
  // maxStorageAmount: 单地址超过此余额时立即归集（微单位存储）；为空表示不启用立即归集
  maxStorageAmount: text("max_storage_amount"),
  // collectionMode: single（单笔）| multi（多笔）
  collectionMode:   text("collection_mode").notNull().default("single"),
  maxWalletsPerTask: integer("max_wallets_per_task").notNull().default(20),  // 单次最大钱包数
  intervalMinutes:  integer("interval_minutes").notNull().default(1440),     // 归集任务间隔（min），默认一天一次
  maxGasFee:        text("max_gas_fee"),                       // Gas费最大可接受值
  note:             text("note"),                              // 运营用途/审计说明
  updatedBy:        text("updated_by"),                        // 最近修改人
  lastRunAt:        integer("last_run_at"),                    // 上次执行该策略的时间 ms（间隔触发游标）
  lastImmediateScanAt: integer("last_immediate_scan_at"),       // 上次最高存储值超限巡检时间 ms（与常规间隔独立）
  // status: active（启用）| disabled（禁用）
  status:           text("status").notNull().default("active"),
  createdAt:        integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:        integer("updated_at").notNull().$defaultFn(() => Date.now()),
}, (t) => ({
  idxStrategyId: index("idx_cs_strategy_id").on(t.strategyId),
  uniqChainToken: uniqueIndex("idx_cs_chain_token_unique").on(t.chainId, t.token),
  idxChain:      index("idx_cs_chain").on(t.chainId),
  idxStatus:     index("idx_cs_status").on(t.status),
}));

export type CollectionStrategy    = typeof collectionStrategies.$inferSelect;
export type NewCollectionStrategy = typeof collectionStrategies.$inferInsert;

// ============================================================
// 统一链上任务日志（编排/审计层，§5 状态机 + §8.3 chain_task_log）
// 不替代各业务表自身状态，作为所有链上动作的统一溯源 + 重试 + 回滚载体。
// 数值状态机: 0 pending | 1 processing | 2 confirmed | 3 failed | 4 manual_review
// ============================================================
export const chainTaskLog = sqliteTable("chain_task_log", {
  id:           integer("id").primaryKey({ autoIncrement: true }),
  taskNo:       text("task_no").notNull().unique(),          // 唯一任务编号 CTL...
  userId:       text("user_id"),                             // 用户UID，可空（归集/结算可能无 user）
  // task_type: collection(归集)|bridge(跨链)|issue(发币)|recycle(回收)|settle(结算)|rebate(返佣)|activity(活动)
  taskType:     text("task_type").notNull(),
  signProvider: text("sign_provider").notNull(),             // privy | safeheron
  fromAddr:     text("from_addr"),
  toAddr:       text("to_addr"),
  amount:       text("amount").notNull().default("0"),       // 最小单位字符串
  currency:     text("currency").notNull(),                  // USDC | MUSD
  txHash:       text("tx_hash"),
  status:       integer("status").notNull().default(0),      // 数值状态机 0..4
  retryCount:   integer("retry_count").notNull().default(0),
  nextRetryAt:  integer("next_retry_at"),                    // ms，下次重试时间（status=3 时设置）
  lastError:    text("last_error"),
  abnormal:     integer("abnormal", { mode: "boolean" }).notNull().default(false), // 3 次失败后置 true
  rolledBack:   integer("rolled_back", { mode: "boolean" }).notNull().default(false),
  refTable:     text("ref_table"),                           // 关联业务表
  refId:        text("ref_id"),                              // 关联业务键
  tokenId:      text("token_id"),                            // 回滚 unfreeze 用
  chainId:      text("chain_id"),                            // SOL | ETH | TRON | BNB
  metadata:     text("metadata"),                            // JSON：重试派发所需原始参数
  createdAt:    integer("created_at").notNull().$defaultFn(() => Date.now()),
  updatedAt:    integer("updated_at").notNull().$defaultFn(() => Date.now()),
  confirmedAt:  integer("confirmed_at"),
}, (t) => ({
  idxTaskNo:    index("idx_ctl_task_no").on(t.taskNo),
  idxUser:      index("idx_ctl_user").on(t.userId),
  idxType:      index("idx_ctl_type").on(t.taskType),
  idxStatus:    index("idx_ctl_status").on(t.status),
  idxProvider:  index("idx_ctl_provider").on(t.signProvider),
  idxTxHash:    index("idx_ctl_tx_hash").on(t.txHash),
  // 重试 sweep 热路径：status=3 AND retry_count<3 AND next_retry_at<=now
  idxRetry:     index("idx_ctl_retry").on(t.status, t.retryCount, t.nextRetryAt),
  idxRef:       index("idx_ctl_ref").on(t.refTable, t.refId),
}));

export type ChainTask    = typeof chainTaskLog.$inferSelect;
export type NewChainTask = typeof chainTaskLog.$inferInsert;
