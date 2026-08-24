/**
 * Safeheron D1 Database Schema
 *
 * 存储 Safeheron 企业钱包相关数据：
 *   - safeheron_transactions — 交易记录
 *   - musd_deposit           — MUSD 到账记录（防重复，回调 trade-core 用）
 *   - partner_api_keys       — 第三方合作伙伴 API Keys
 *   - tron_energy_rentals    — Tron Energy 租赁记录
 *
 * 注意：withdrawals 表在 privy-schema.ts（主 D1），此处新增字段
 * 通过 migration SQL 追加。
 */

import { integer, sqliteTable, text, index, uniqueIndex, real } from 'drizzle-orm/sqlite-core';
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
  // Safeheron 的 transactionSubStatus 原文，失败原因就在这里（如「交易失败，请先配置交易策略」）。
  // status 只有 pending/processing/broadcasting/confirming/success/failed/rejected 七个值，
  // 光看它无法区分「为什么失败」，排查只能去控制台一笔笔点开。见 drizzle/safeheron/0002_*.sql。
  subStatus: text('sub_status'),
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
  depositTxHash: text('deposit_tx_hash').notNull().unique(),// 关联入金 tx（唯一防重键）
  safeheronTxKey: text('safeheron_tx_key'),                // MUSD 发放的 Safeheron txKey/customerRefId（webhook 确认时按此匹配）
  chainNetwork: text('chain_network'),                     // 原始入金链网络（Solana/Ethereum/Tron）
  contractAddress: text('contract_address'),               // 原始链上该币合约地址
  // pending | confirmed | failed | merged（累计小额并入触发笔发放，终态：
  // 经济上由触发行的累计总额代表，不进 Java 轮询/webhook/对账，key 记 merged:{txKey} 溯源）
  status: text('status').notNull().default('pending'),
  // 是否已发放 MUSD：0 = 未达(交易账户,链+币种)累计最低入金额，暂不发放、仅累计
  //（safeheron_tx_key 为 null，Java/webhook/对账均不会碰）；累计达标时被原子认领转 merged。
  musdIssued: integer('musd_issued').notNull().default(1),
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
  provider: text('provider'),                      // catfee（主用） | tronsave（备用）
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

/**
 * Co-Signer 每小时累计支出明细账（USD）。
 *
 * 2026-07-26 审计：此前累计放在模块级 `Map`（内存），而 Cloudflare 每个 isolate 各自一份
 * 且不断回收，导致 POLICY 里写的 $100k/小时上限从未真正生效 —— 攻击者只要每笔略低于
 * 单笔限额就能无限次提走。改成 D1 明细账：
 *   · 主键 approvalId ⇒ 同一 approvalId 的重复回调不二次累加（Co-Signer 会反复回调同一审批）
 *   · 「先占额度再放行」：同一 batch（隐式事务）内 INSERT 后立刻 SUM 回读，
 *     并发 isolate 不会都读到自增前的值
 *   · hourBucket = floor(unix_ms / 3600000)
 */
export const cosignerSpendLedger = sqliteTable('cosigner_spend_ledger', {
  approvalId: text('approval_id').primaryKey(),
  accountKey: text('account_key').notNull(),
  hourBucket: integer('hour_bucket').notNull(),
  amountUsd: real('amount_usd').notNull(),
  walletTag: text('wallet_tag'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
  index('idx_cosigner_spend_bucket').on(table.accountKey, table.hourBucket),
]);

/**
 * Safeheron 回调重放拦截 + Co-Signer 决定缓存。
 *
 * 2026-07-26 审计：webhook 签名验了但没有时间窗也没有 nonce，一条被截获的已签名
 * deposit 回调可以无限重放、反复触发归集。
 *   · webhook 路径：sigDigest = SHA-256(sig)，处理前占位（decision 为空）、成功置
 *     'processed'、失败释放 ⇒ 重放不会二次触发 handleDeposit，但真实投递失败仍可重试。
 *   · cosigner 路径：主键用逻辑键 `cosigner:{approvalId}`，decision 存 APPROVE/REJECT ⇒
 *     同一审批的重复回调复用同一决定（不重复评估、不重复占额度、也不会把重试误拒）。
 */
export const safeheronCallbackSeen = sqliteTable('safeheron_callback_seen', {
  sigDigest: text('sig_digest').primaryKey(),
  kind: text('kind').notNull(),                    // webhook | cosigner
  ref: text('ref'),                                // txKey / approvalId，便于人工溯源
  decision: text('decision'),                      // 空=处理中占位 | processed | APPROVE | REJECT
  seenAt: integer('seen_at', { mode: 'timestamp_ms' }).notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
  index('idx_sf_callback_seen_at').on(table.seenAt),
]);

/** Safeheron MPC Sign 创建前持久化的精确业务意图（Co-Signer 1/1 自动审批依据）。 */
export const mpcPayoutIntents = sqliteTable('mpc_payout_intents', {
  customerRefId: text('customer_ref_id').primaryKey(),
  txKey: text('tx_key').notNull(),
  sourceAccountKey: text('source_account_key').notNull(),
  vaultAddress: text('vault_address').notNull(),
  destinationAddress: text('destination_address').notNull(),
  mintAddress: text('mint_address').notNull(),
  amountBaseUnits: text('amount_base_units').notNull(),
  messageMode: text('message_mode').notNull(),            // recent | durable(legacy)
  messageDataHex: text('message_data_hex').notNull(),
  messageSha256: text('message_sha256').notNull(),
  recentBlockhash: text('recent_blockhash').notNull(),
  lastValidBlockHeight: integer('last_valid_block_height'),
  status: text('status').notNull().default('pending'),
  safeheronTxKey: text('safeheron_tx_key'),
  txHash: text('tx_hash'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull()
    .$defaultFn(() => new Date()),
}, (table) => [
  index('idx_mpc_payout_intents_tx_key').on(table.txKey),
  index('idx_mpc_payout_intents_status').on(table.status, table.updatedAt),
]);
