import { integer, sqliteTable, text, real, index } from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";
import { relations, sql } from "drizzle-orm";


// User Account & API Management System

// 用户账户表
export const users = sqliteTable("users", {
 id: text("id").$defaultFn(() => nanoid()).primaryKey(),
	email: text("email").notNull().unique(),
	username: text("username").unique(),
	name: text("name"),
	avatar: text("avatar"),
	company: text("company"),
	website: text("website"),
	bio: text("bio"),
	walletAddress: text("wallet_address"), // 可选的钱包地址绑定
	status: text("status", { enum: ["active", "suspended", "pending"] }).default("pending"),
	emailVerified: integer("email_verified", { mode: "boolean" }).default(false),
	createdAt: integer("created_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
	updatedAt: integer("updated_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
	lastLoginAt: integer("last_login_at", { mode: "timestamp_ms" }),
}, (table) => [
	index("users_email_idx").on(table.email),
	index("users_username_idx").on(table.username),
	index("users_wallet_idx").on(table.walletAddress),
	index("users_status_idx").on(table.status),
]);

// API密钥表
export const apiKeys = sqliteTable("api_keys", {
 id: text("id").$defaultFn(() => nanoid()).primaryKey(),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	keyHash: text("key_hash").notNull().unique(), // 存储API密钥的哈希值
	keyPrefix: text("key_prefix").notNull(), // 存储密钥前缀用于显示 (如: "dex_xxx...")
	name: text("name").notNull(), // 用户自定义的密钥名称
	description: text("description"), // 密钥用途描述
	tier: text("tier", { enum: ["free", "basic", "pro", "enterprise"] }).default("free"),
	status: text("status", { enum: ["active", "suspended", "revoked"] }).default("active"),
	permissions: text("permissions").notNull(), // JSON数组，存储权限列表
	rateLimitPerHour: integer("rate_limit_per_hour").default(1000), // 每小时请求限制
	rateLimitPerDay: integer("rate_limit_per_day").default(10000), // 每日请求限制
	allowedIps: text("allowed_ips"), // JSON数组，允许的IP地址
	allowedDomains: text("allowed_domains"), // JSON数组，允许的域名
	expiresAt: integer("expires_at", { mode: "timestamp_ms" }), // 过期时间，null表示永不过期
	lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }),
	createdAt: integer("created_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
	updatedAt: integer("updated_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
	index("api_keys_user_idx").on(table.userId),
	index("api_keys_hash_idx").on(table.keyHash),
	index("api_keys_status_idx").on(table.status),
	index("api_keys_tier_idx").on(table.tier),
	index("api_keys_expires_idx").on(table.expiresAt),
]);

// 权限定义表
export const permissions = sqliteTable("permissions", {
 id: text("id").$defaultFn(() => nanoid()).primaryKey(),
	name: text("name").notNull().unique(), // 权限名称，如: "dex:pools:read"
	description: text("description").notNull(),
	category: text("category").notNull(), // 权限分类，如: "dex", "admin", "analytics"
	tier: text("tier", { enum: ["free", "basic", "pro", "enterprise"] }).notNull(), // 需要的最低tier
	isActive: integer("is_active", { mode: "boolean" }).default(true),
	createdAt: integer("created_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
	index("permissions_name_idx").on(table.name),
	index("permissions_category_idx").on(table.category),
	index("permissions_tier_idx").on(table.tier),
]);

// 用户申请记录表（API密钥申请）
export const applications = sqliteTable("applications", {
 id: text("id").$defaultFn(() => nanoid()).primaryKey(),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	type: text("type", { enum: ["api_key", "tier_upgrade", "permission_request"] }).notNull(),
	requestedTier: text("requested_tier", { enum: ["basic", "pro", "enterprise"] }),
	requestedPermissions: text("requested_permissions"), // JSON数组
	reason: text("reason").notNull(), // 申请理由
	useCase: text("use_case"), // 使用场景描述
	expectedVolume: text("expected_volume"), // 预期请求量
	status: text("status", { enum: ["pending", "approved", "rejected", "processing"] }).default("pending"),
	reviewedBy: text("reviewed_by").references(() => users.id),
	reviewComment: text("review_comment"),
	submittedAt: integer("submitted_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
	reviewedAt: integer("reviewed_at", { mode: "timestamp_ms" }),
}, (table) => [
	index("applications_user_idx").on(table.userId),
	index("applications_status_idx").on(table.status),
	index("applications_type_idx").on(table.type),
	index("applications_submitted_idx").on(table.submittedAt),
]);

// API 调用日志表
export const apiUsage = sqliteTable("api_usage", {
	id: text("id").$defaultFn(() => nanoid()).primaryKey(),
	apiKeyId: text("api_key_id").notNull().references(() => apiKeys.id, { onDelete: "cascade" }),
	userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
	endpoint: text("endpoint").notNull(),
	method: text("method").notNull(),
	statusCode: integer("status_code").notNull(),
	responseTime: integer("response_time"),
	requestSize: integer("request_size"),
	responseSize: integer("response_size"),
	userAgent: text("user_agent"),
	ipAddress: text("ip_address"),
	chain: text("chain"),
	errorMessage: text("error_message"),
	timestamp: integer("timestamp").notNull(),
	date: text("date").notNull(),
});

// D1StateStore 的存储表（见 src/services/d1-state-store.ts），用 D1 保存应用状态。
export const kvStore = sqliteTable("kv_store", {
	key: text("key").primaryKey(),
	value: text("value").notNull(),
	expiresAt: integer("expires_at"), // NULL 表示永不过期
});

// Relations
export const usersRelations = relations(users, ({ many }) => ({
	apiKeys: many(apiKeys),
	applications: many(applications),
}));

export const apiKeysRelations = relations(apiKeys, ({ one }) => ({
	user: one(users, {
		fields: [apiKeys.userId],
		references: [users.id],
	}),
}));

export const applicationsRelations = relations(applications, ({ one }) => ({
	user: one(users, {
		fields: [applications.userId],
		references: [users.id],
	}),
	reviewer: one(users, {
		fields: [applications.reviewedBy],
		references: [users.id],
	}),
}));

// Types
export type User = typeof users.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;
export type Permission = typeof permissions.$inferSelect;
export type Application = typeof applications.$inferSelect;

// MLP 金库行情历史表
// TVL 历史表 (Total Value Locked)
export const mlpTvlData = sqliteTable("mlp_tvl_data", {
  id: text("id").$defaultFn(() => nanoid()).primaryKey(),
  protocol: text("protocol").notNull(), // mxlp
  asset: text("asset").notNull(), // USDC, USDT, SOL, etc.
  tvl: text("tvl").notNull(), // 总锁仓价值 (使用text存储大数值)
  tvlUsd: real("tvl_usd").notNull(), // USD价值
  timestamp: integer("timestamp", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  index("mlp_tvl_protocol_idx").on(table.protocol),
  index("mlp_tvl_asset_idx").on(table.asset),
  index("mlp_tvl_timestamp_idx").on(table.timestamp),
  index("mlp_tvl_composite_idx").on(table.protocol, table.asset, table.timestamp),
]);

// APY 历史表 (Annual Percentage Yield)
export const mlpApyData = sqliteTable("mlp_apy_data", {
  id: text("id").$defaultFn(() => nanoid()).primaryKey(),
  protocol: text("protocol").notNull(), // mxlp
  asset: text("asset").notNull(),
  rawApy: real("raw_apy").notNull(), // 原始APY
  platformFee: real("platform_fee").notNull(), // 平台费率
  netApy: real("net_apy").notNull(), // 扣除费用后的净APY
  timestamp: integer("timestamp", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  index("mlp_apy_protocol_idx").on(table.protocol),
  index("mlp_apy_asset_idx").on(table.asset),
  index("mlp_apy_timestamp_idx").on(table.timestamp),
  index("mlp_apy_composite_idx").on(table.protocol, table.asset, table.timestamp),
]);

// 类型定义
export type MlpTvlData = typeof mlpTvlData.$inferSelect;
export type MlpApyData = typeof mlpApyData.$inferSelect;

// ==================== MLP 金库交易 & 积分表 ====================

/**
 * MLP金库交易记录表
 * 记录用户申购 / 赎回 / 取消赎回 MXLP 的历史
 */
export const mlpVaultTransactions = sqliteTable("mlp_vault_transactions", {
  id: text("id").$defaultFn(() => nanoid()).primaryKey(),
  walletAddress: text("wallet_address").notNull(),
  txType: text("tx_type", { enum: ["subscribe", "redeem", "cancel_redeem"] }).notNull(),
  status: text("status", {
    enum: ["pending", "confirmed", "failed", "cancelled"],
  }).default("pending"),

  // 金额（存储原始 lamport 字符串以避免精度损失）
  usdcAmount: text("usdc_amount"),       // USDC 金额（lamports）
  mlpAmount: text("mlp_amount"),         // MXLP 金额（lamports）
  mlpPrice: real("mlp_price"),           // 交易时 MLP 价格（human-readable）

  // 详情
  settlementType: text("settlement_type"), // trading_account | wallet
  pointsConsumed: integer("points_consumed").default(0),
  fee: real("fee"),                        // 手续费（USD）
  slippageBps: integer("slippage_bps"),

  // 链上信息
  signature: text("signature"),           // Solana 交易签名

  // 错误信息
  errorMessage: text("error_message"),

  // 时间戳
  createdAt: integer("created_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  index("mlp_vault_tx_wallet_idx").on(table.walletAddress),
  index("mlp_vault_tx_type_idx").on(table.txType),
  index("mlp_vault_tx_status_idx").on(table.status),
  index("mlp_vault_tx_created_idx").on(table.createdAt),
  index("mlp_vault_tx_sig_idx").on(table.signature),
]);

/**
 * MLP积分余额表
 * 每个钱包地址一条记录
 */
export const mlpPoints = sqliteTable("mlp_points", {
  id: text("id").$defaultFn(() => nanoid()).primaryKey(),
  walletAddress: text("wallet_address").notNull().unique(),
  balance: integer("balance").notNull().default(0),       // 当前可用积分
  totalEarned: integer("total_earned").notNull().default(0),
  totalSpent: integer("total_spent").notNull().default(0),
  expireAt: integer("expire_at", { mode: "timestamp_ms" }), // 积分过期时间（null 表示永不过期）
  lastCollectedAt: integer("last_collected_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  index("mlp_points_wallet_idx").on(table.walletAddress),
]);

/**
 * MLP积分明细表
 */
export const mlpPointsRecords = sqliteTable("mlp_points_records", {
  id: text("id").$defaultFn(() => nanoid()).primaryKey(),
  walletAddress: text("wallet_address").notNull(),
  type: text("type", { enum: ["earn", "spend"] }).notNull(),
  amount: integer("amount").notNull(),
  source: text("source"),           // holding_reward | subscribe_use | daily_reward …
  relatedTxId: text("related_tx_id"),
  description: text("description"),
  expireAt: integer("expire_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
  index("mlp_pts_rec_wallet_idx").on(table.walletAddress),
  index("mlp_pts_rec_type_idx").on(table.type),
  index("mlp_pts_rec_created_idx").on(table.createdAt),
]);

// Types
export type MlpVaultTransaction = typeof mlpVaultTransactions.$inferSelect;
export type MlpPoints = typeof mlpPoints.$inferSelect;
export type MlpPointsRecord = typeof mlpPointsRecords.$inferSelect;
