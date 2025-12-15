import { integer, sqliteTable, text, index } from "drizzle-orm/sqlite-core";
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
  status: text("status").default("active"), // active, inactive
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_user_chain").on(table.userId, table.chainId),
  index("idx_deposit_address").on(table.address),
  index("idx_wallet_addresses").on(table.walletId),
]);

// 表4: 用户余额表
export const userBalances = sqliteTable("user_balances", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(), // Privy user ID
  tokenId: text("token_id").notNull(), // ETH_USDC, SOL_USDC
  chainId: text("chain_id").notNull(),
  balance: text("balance").notNull().default("0"), // Decimal stored as string
  frozenBalance: text("frozen_balance").notNull().default("0"), // Pending withdrawals
  lastUpdated: integer("last_updated", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_user_balances").on(table.userId),
  index("idx_token_balances").on(table.tokenId),
]);

// 表5: 充值记录表
export const deposits = sqliteTable("deposits", {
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
}, (table) => [
  index("idx_withdrawal_user").on(table.userId),
  index("idx_withdrawal_tx").on(table.transactionId),
  index("idx_withdrawal_status").on(table.status),
  index("idx_withdrawal_created").on(table.createdAt),
]);

// 表7: 交易日志表
export const transactionLogs = sqliteTable("transaction_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  transactionId: text("transaction_id").notNull().unique(), // Cobo transaction ID
  eventType: text("event_type").notNull(), // webhook event type
  eventId: text("event_id"), // Cobo event ID
  payload: text("payload").notNull(), // JSON payload
  processed: integer("processed", { mode: "boolean" }).default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
}, (table) => [
  index("idx_tx_logs").on(table.transactionId),
  index("idx_event_type").on(table.eventType),
]);

// ==================== Types ====================

export type CoboWallet = typeof coboWallets.$inferSelect;
export type CoboAddress = typeof coboAddresses.$inferSelect;
export type UserDepositAddress = typeof userDepositAddresses.$inferSelect;
export type UserBalance = typeof userBalances.$inferSelect;
export type Deposit = typeof deposits.$inferSelect;
export type Withdrawal = typeof withdrawals.$inferSelect;
export type TransactionLog = typeof transactionLogs.$inferSelect;

export type NewCoboWallet = typeof coboWallets.$inferInsert;
export type NewCoboAddress = typeof coboAddresses.$inferInsert;
export type NewUserDepositAddress = typeof userDepositAddresses.$inferInsert;
export type NewUserBalance = typeof userBalances.$inferInsert;
export type NewDeposit = typeof deposits.$inferInsert;
export type NewWithdrawal = typeof withdrawals.$inferInsert;
export type NewTransactionLog = typeof transactionLogs.$inferInsert;
