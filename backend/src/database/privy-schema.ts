import { pgTable, serial, text, timestamp, boolean, integer, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// ==================== Privy Wallet 充提系统表 ====================

// 表1: Privy钱包信息表
export const privyWallets = pgTable("privy_wallets", {
  id: serial("id").primaryKey(),
  walletId: text("wallet_id").notNull().unique(),
  privyWalletId: text("privy_wallet_id"), // Privy API wallet ID
  userId: text("user_id"), // Privy user ID (nullable for backward compatibility)
  vaultId: text("vault_id").notNull(),
  walletName: text("wallet_name").notNull(),
  walletType: text("wallet_type").default("MPC"),
  walletSubtype: text("wallet_subtype").default("Org-Controlled"),
  chainType: text("chain_type"), // 'solana', 'tron', 'evm'
  publicKey: text("public_key"), // Public key for certain chains
  status: text("status").default("active"), // active, inactive
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
}, (table) => [
  index("idx_wallet_id").on(table.walletId),
  index("idx_user_id").on(table.userId),
  index("idx_chain_type").on(table.chainType),
]);

// 表2: Privy地址表
export const privyAddresses = pgTable("privy_addresses", {
  id: serial("id").primaryKey(),
  walletId: text("wallet_id").notNull(), // Foreign key to privy_wallets (stored as text)
  chainId: text("chain_id").notNull(), // ETH, SOL, TRON, ARB, BASE, MATIC, BNB, HYPE
  address: text("address").notNull(),
  addressEncoding: text("address_encoding"),
  addressType: text("address_type").default("deposit"), // deposit, withdrawal
  isDefault: boolean("is_default").default(false),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
}, (table) => [
  index("idx_wallet_chain").on(table.walletId, table.chainId),
  index("idx_address").on(table.address),
]);

// 表3: 用户充值地址映射表
export const userDepositAddresses = pgTable("user_deposit_addresses", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(), // Privy user ID
  chainId: text("chain_id").notNull(), // ETH, SOL, TRON, ARB, BASE, MATIC, BNB, HYPE
  address: text("address").notNull(), // 用户专属充值地址
  walletId: text("wallet_id").notNull(), // Foreign key to privy_wallets
  addressIndex: integer("address_index"), // HD钱包派生索引
  status: text("status").default("active"), // active, inactive
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
}, (table) => [
  index("idx_user_chain").on(table.userId, table.chainId),
  index("idx_deposit_address").on(table.address),
  index("idx_wallet_addresses").on(table.walletId),
]);

// 表4: 用户余额表
export const userBalances = pgTable("user_balances", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(), // Privy user ID
  tokenId: text("token_id").notNull(), // ETH_USDC, SOL_USDC
  chainId: text("chain_id").notNull(),
  balance: text("balance").notNull().default("0"), // Decimal stored as string
  frozenBalance: text("frozen_balance").notNull().default("0"), // Pending withdrawals
  lastUpdated: timestamp("last_updated", { mode: "date" }).notNull().defaultNow(),
}, (table) => [
  index("idx_user_balances").on(table.userId),
  index("idx_token_balances").on(table.tokenId),
]);

// 表5: 充值记录表
export const deposits = pgTable("deposits", {
  id: serial("id").primaryKey(),
  depositId: text("deposit_id").notNull().unique(), // Internal ID
  transactionId: text("transaction_id").unique(), // Privy transaction ID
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
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { mode: "date" }),
}, (table) => [
  index("idx_deposit_user").on(table.userId),
  index("idx_deposit_to_addr").on(table.toAddress), // 通过地址查询用户
  index("idx_deposit_tx").on(table.transactionId),
  index("idx_deposit_status").on(table.status),
  index("idx_deposit_created").on(table.createdAt),
]);

// 表6: 提现记录表
export const withdrawals = pgTable("withdrawals", {
  id: serial("id").primaryKey(),
  withdrawId: text("withdraw_id").notNull().unique(),
  transactionId: text("transaction_id").unique(), // Privy transaction ID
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
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
  submittedAt: timestamp("submitted_at", { mode: "date" }), // 提交到Privy的时间
  completedAt: timestamp("completed_at", { mode: "date" }),
  
  // 审核相关
  approvedBy: text("approved_by"),
  approvedAt: timestamp("approved_at", { mode: "date" }),
  rejectionReason: text("rejection_reason"),
}, (table) => [
  index("idx_withdrawal_user").on(table.userId),
  index("idx_withdrawal_tx").on(table.transactionId),
  index("idx_withdrawal_status").on(table.status),
  index("idx_withdrawal_created").on(table.createdAt),
]);

// 表7: 交易日志表
export const transactionLogs = pgTable("transaction_logs", {
  id: serial("id").primaryKey(),
  transactionId: text("transaction_id").notNull().unique(), // Privy transaction ID
  eventType: text("event_type").notNull(), // webhook event type
  eventId: text("event_id"), // Privy event ID
  payload: text("payload").notNull(), // JSON payload
  processed: boolean("processed").default(false),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
}, (table) => [
  index("idx_tx_logs").on(table.transactionId),
  index("idx_event_type").on(table.eventType),
]);

// 表8: DeBridge 跨链桥接订单表
export const bridgeOrders = pgTable("bridge_orders", {
  id: serial("id").primaryKey(),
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
  // 关联的 Privy 充值/提现记录
  privyDepositId: text("privy_deposit_id"),
  privyTransactionId: text("privy_transaction_id"),
  privyWithdrawalId: text("privy_withdrawal_id"),
  // 两跳桥接相关（TRON → ETH → SOL）
  isTwoHop: boolean("is_two_hop").default(false),
  firstHopOrderId: text("first_hop_order_id"),      // 第一跳订单 ID
  secondHopOrderId: text("second_hop_order_id"),    // 第二跳订单 ID
  currentHop: integer("current_hop").default(1),    // 当前是第几跳
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { mode: "date" }),
}, (table) => [
  index("idx_bridge_order_id").on(table.orderId),
  index("idx_bridge_user").on(table.userId),
  index("idx_bridge_status").on(table.status),
  index("idx_bridge_type").on(table.type),
  index("idx_bridge_created").on(table.createdAt),
  index("idx_bridge_privy_deposit").on(table.privyDepositId),
]);

// ==================== Types ====================

export type PrivyWallet = typeof privyWallets.$inferSelect;
export type PrivyAddress = typeof privyAddresses.$inferSelect;
export type UserDepositAddress = typeof userDepositAddresses.$inferSelect;
export type UserBalance = typeof userBalances.$inferSelect;
export type Deposit = typeof deposits.$inferSelect;
export type Withdrawal = typeof withdrawals.$inferSelect;
export type TransactionLog = typeof transactionLogs.$inferSelect;
export type BridgeOrder = typeof bridgeOrders.$inferSelect;

export type NewPrivyWallet = typeof privyWallets.$inferInsert;
export type NewPrivyAddress = typeof privyAddresses.$inferInsert;
export type NewUserDepositAddress = typeof userDepositAddresses.$inferInsert;
export type NewUserBalance = typeof userBalances.$inferInsert;
export type NewDeposit = typeof deposits.$inferInsert;
export type NewWithdrawal = typeof withdrawals.$inferInsert;
export type NewTransactionLog = typeof transactionLogs.$inferInsert;
export type NewBridgeOrder = typeof bridgeOrders.$inferInsert;
