/**
 * Safeheron D1 Database Schema
 *
 * 存储 Safeheron 企业钱包相关数据：
 *   - safeheron_transactions — 交易记录
 *   - musd_issuances         — MUSD 发放记录（防重复）
 *   - partner_api_keys       — 第三方合作伙伴 API Keys
 *   - tron_energy_rentals    — Tron Energy 租赁记录
 *
 * 注意：withdrawals 表在 privy-schema.ts（主 D1），此处新增字段
 * 通过 migration SQL 追加。
 */

import { integer, sqliteTable, text, index, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

// ==================== Safeheron 交易记录 ====================

export const safeheronTransactions = sqliteTable('safeheron_transactions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  txKey: text('tx_key').notNull().unique(),       // 业务幂等 key
  safeheronTxId: text('safeheron_tx_id').unique(), // Safeheron 内部 ID
  walletId: text('wallet_id').notNull(),
  walletType: text('wallet_type').notNull(),       // hot | warm | gas_station
  fromAddress: text('from_address').notNull(),
  toAddress: text('to_address').notNull(),
  amount: text('amount').notNull(),
  coin: text('coin').notNull(),                   // SOL_USDC, TRON_USDT …
  chainType: text('chain_type').notNull(),         // SOL, TRON, ETH …
  txHash: text('tx_hash'),
  status: text('status').notNull().default('pending'),
  note: text('note'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
  index('idx_sf_tx_key').on(table.txKey),
  index('idx_sf_wallet').on(table.walletId),
  index('idx_sf_status').on(table.status),
  index('idx_sf_chain').on(table.chainType),
]);

// ==================== MUSD 发放记录 ====================

export const musdIssuances = sqliteTable('musd_issuances', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull(),
  depositTxHash: text('deposit_tx_hash').notNull().unique(), // 防重复
  musdTxHash: text('musd_tx_hash'),
  amount: text('amount').notNull(),              // 发放数量（6 位精度字符串）
  status: text('status').notNull().default('pending'), // pending | confirmed | failed
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull()
    .$defaultFn(() => new Date()),
  confirmedAt: integer('confirmed_at', { mode: 'timestamp_ms' }),
}, (table) => [
  index('idx_musd_user').on(table.userId),
  uniqueIndex('idx_musd_deposit_tx').on(table.depositTxHash),
  index('idx_musd_status').on(table.status),
]);

// ==================== MUSD 到账表（Java 轮询回调 trade-core 用）====================
// 入金 → 发放 MUSD → Safeheron 确认 MUSD tx 上链成功 → 本表 confirmed。
// Java 轮询本表 confirmed 且未 notified 的行，用【MUSD 钱包地址 + MUSD tx】回调 trade-core 上账。
// 与 deposits 表结构对齐：一笔入金对应一条 MUSD 到账记录（deposit_tx_hash 唯一防重）。
export const musdDeposits = sqliteTable('musd_deposit', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tradeAccountId: text('trade_account_id').notNull(),      // 交易账户 ID（回调 trade-core 用）
  musdAddress: text('musd_address').notNull(),             // 用户 MUSD 交易钱包地址（回调地址）
  musdTxHash: text('musd_tx_hash'),                        // MUSD 发放交易签名（确认后回填真实链上 tx）
  amount: text('amount').notNull(),                        // MUSD 数量（6 位精度字符串，= 入金额 1:1）
  coinKey: text('coin_key').notNull().default('SOL_USDC'), // 原始入金 coinKey（trade-core 区分链/币）
  depositTxHash: text('deposit_tx_hash').notNull().unique(),// 关联入金 tx（唯一防重，= musd_issuances key）
  safeheronTxKey: text('safeheron_tx_key'),                // MUSD 发放的 Safeheron txKey/customerRefId（webhook 确认时按此匹配）
  chainNetwork: text('chain_network'),                     // 原始入金链网络（Solana/Ethereum/Tron）
  contractAddress: text('contract_address'),               // 原始链上该币合约地址
  status: text('status').notNull().default('pending'),     // pending | confirmed | failed
  notifiedAt: integer('notified_at', { mode: 'timestamp_ms' }), // Java 回调 trade-core 成功的时间（null=未通知）
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull()
    .$defaultFn(() => new Date()),
  confirmedAt: integer('confirmed_at', { mode: 'timestamp_ms' }),
}, (table) => [
  index('idx_musddep_trade_acc').on(table.tradeAccountId),
  uniqueIndex('idx_musddep_deposit_tx').on(table.depositTxHash),
  // Java 轮询：confirmed 且 notified_at 为空
  index('idx_musddep_status_notified').on(table.status, table.notifiedAt),
  // webhook 确认按 Safeheron txKey 匹配
  index('idx_musddep_sf_txkey').on(table.safeheronTxKey),
]);

// ==================== 第三方合作伙伴 API Key ====================

export const partnerApiKeys = sqliteTable('partner_api_keys', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  partnerId: text('partner_id').notNull(),
  keyHash: text('key_hash').notNull().unique(),    // SHA-256 hash of actual key
  permissions: text('permissions').notNull().default('[]'), // JSON array
  rateLimit: integer('rate_limit').notNull().default(100),  // req/min
  webhookUrl: text('webhook_url'),
  webhookSecret: text('webhook_secret'),
  webhookEvents: text('webhook_events'),           // JSON array of event types
  isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
  index('idx_partner_id').on(table.partnerId),
  uniqueIndex('idx_partner_key_hash').on(table.keyHash),
]);

// ==================== Tron Energy 租赁记录 ====================

export const tronEnergyRentals = sqliteTable('tron_energy_rentals', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  targetAddress: text('target_address').notNull(),
  energyAmount: integer('energy_amount').notNull(),
  durationHours: integer('duration_hours').notNull(),
  costTrx: text('cost_trx'),
  provider: text('provider'),                      // tronergy | justnetwork
  rentalTxHash: text('rental_tx_hash'),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }),
  status: text('status').notNull().default('pending'), // pending | active | expired
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
  index('idx_rental_address').on(table.targetAddress),
  index('idx_rental_status').on(table.status),
  index('idx_rental_expires').on(table.expiresAt),
]);
