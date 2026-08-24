import type { Env } from '../../index';

export type MpcPayoutMessageMode = 'recent' | 'durable';
export type MpcPayoutIntentStatus =
  | 'pending'
  | 'submitted'
  | 'signed'
  | 'broadcasting'
  | 'expired'
  | 'rejected'
  | 'cancelled'
  | 'failed'
  | 'completed';

export interface MpcPayoutIntentBusiness {
  txKey: string;
  customerRefId: string;
  sourceAccountKey: string;
  vaultAddress: string;
  destinationAddress: string;
  mintAddress: string;
  amountBaseUnits: string;
}

export interface MpcPayoutIntent extends MpcPayoutIntentBusiness {
  messageMode: MpcPayoutMessageMode;
  messageDataHex: string;
  messageSha256: string;
  recentBlockhash: string;
  lastValidBlockHeight: number | null;
  status: MpcPayoutIntentStatus;
  safeheronTxKey: string | null;
  txHash: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PrepareMpcPayoutIntentInput extends MpcPayoutIntentBusiness {
  messageMode: MpcPayoutMessageMode;
  messageDataHex: string;
  recentBlockhash: string;
  lastValidBlockHeight?: number | null;
}

const TABLE_DDL = `CREATE TABLE IF NOT EXISTS mpc_payout_intents (
  customer_ref_id TEXT PRIMARY KEY,
  tx_key TEXT NOT NULL,
  source_account_key TEXT NOT NULL,
  vault_address TEXT NOT NULL,
  destination_address TEXT NOT NULL,
  mint_address TEXT NOT NULL,
  amount_base_units TEXT NOT NULL,
  message_mode TEXT NOT NULL CHECK (message_mode IN ('recent', 'durable')),
  message_data_hex TEXT NOT NULL,
  message_sha256 TEXT NOT NULL,
  recent_blockhash TEXT NOT NULL,
  last_valid_block_height INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'submitted', 'signed', 'broadcasting', 'expired',
    'rejected', 'cancelled', 'failed', 'completed'
  )),
  safeheron_tx_key TEXT,
  tx_hash TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`;

const INDEX_DDLS = [
  'CREATE INDEX IF NOT EXISTS idx_mpc_payout_intents_tx_key ON mpc_payout_intents(tx_key)',
  'CREATE INDEX IF NOT EXISTS idx_mpc_payout_intents_status ON mpc_payout_intents(status, updated_at)',
];

function requireDb(env: Env): D1Database {
  if (!env.D1_SAFEHERON_DATABASE) {
    throw new Error('[MpcPayoutIntent] D1_SAFEHERON_DATABASE is required before creating a Safeheron MPC Sign request');
  }
  return env.D1_SAFEHERON_DATABASE;
}

async function ensureTable(db: D1Database): Promise<void> {
  await db.prepare(TABLE_DDL).run();
  for (const ddl of INDEX_DDLS) await db.prepare(ddl).run();
}

function normalizeHex(raw: string): string {
  const value = raw.trim().toLowerCase().replace(/^0x/, '');
  if (!value || value.length % 2 !== 0 || !/^[0-9a-f]+$/.test(value)) {
    throw new Error('[MpcPayoutIntent] messageDataHex must be non-empty even-length hexadecimal');
  }
  return value;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function sha256HexOfMessageData(messageDataHex: string): Promise<string> {
  const hex = normalizeHex(messageDataHex);
  const digest = await crypto.subtle.digest('SHA-256', hexToBytes(hex));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function rowToIntent(row: Record<string, unknown>): MpcPayoutIntent {
  return {
    txKey: String(row.tx_key),
    customerRefId: String(row.customer_ref_id),
    sourceAccountKey: String(row.source_account_key),
    vaultAddress: String(row.vault_address),
    destinationAddress: String(row.destination_address),
    mintAddress: String(row.mint_address),
    amountBaseUnits: String(row.amount_base_units),
    messageMode: String(row.message_mode) as MpcPayoutMessageMode,
    messageDataHex: String(row.message_data_hex),
    messageSha256: String(row.message_sha256),
    recentBlockhash: String(row.recent_blockhash),
    lastValidBlockHeight: row.last_valid_block_height == null ? null : Number(row.last_valid_block_height),
    status: String(row.status) as MpcPayoutIntentStatus,
    safeheronTxKey: row.safeheron_tx_key == null ? null : String(row.safeheron_tx_key),
    txHash: row.tx_hash == null ? null : String(row.tx_hash),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

async function selectIntent(db: D1Database, customerRefId: string): Promise<MpcPayoutIntent | null> {
  const row = await db.prepare(
    `SELECT customer_ref_id, tx_key, source_account_key, vault_address, destination_address,
            mint_address, amount_base_units, message_mode, message_data_hex, message_sha256,
            recent_blockhash, last_valid_block_height, status, safeheron_tx_key, tx_hash,
            created_at, updated_at
       FROM mpc_payout_intents WHERE customer_ref_id = ? LIMIT 1`,
  ).bind(customerRefId).first<Record<string, unknown>>();
  return row ? rowToIntent(row) : null;
}

export function assertMpcPayoutIntentBusiness(
  intent: MpcPayoutIntent,
  expected: MpcPayoutIntentBusiness,
): void {
  const fields: Array<[keyof MpcPayoutIntentBusiness, string, string]> = [
    ['txKey', intent.txKey, expected.txKey],
    ['customerRefId', intent.customerRefId, expected.customerRefId],
    ['sourceAccountKey', intent.sourceAccountKey, expected.sourceAccountKey],
    ['vaultAddress', intent.vaultAddress, expected.vaultAddress],
    ['destinationAddress', intent.destinationAddress, expected.destinationAddress],
    ['mintAddress', intent.mintAddress, expected.mintAddress],
    ['amountBaseUnits', intent.amountBaseUnits, expected.amountBaseUnits],
  ];
  const changed = fields.find(([, actual, wanted]) => actual !== wanted);
  if (changed) {
    throw new Error(
      `[MpcPayoutIntent] immutable field ${String(changed[0])} changed for customerRefId=${expected.customerRefId}`,
    );
  }
}

/**
 * Persist the exact signable message before calling Safeheron.
 *
 * Concurrent retries can build different recent blockhash messages for the same slot. The first
 * insert wins and every caller receives that canonical message, so Safeheron and the Co-Signer
 * always see the bytes committed to D1 for this customerRefId.
 */
export async function prepareMpcPayoutIntent(
  env: Env,
  input: PrepareMpcPayoutIntentInput,
): Promise<MpcPayoutIntent> {
  if (!input.txKey.trim() || !input.customerRefId.trim()) {
    throw new Error('[MpcPayoutIntent] txKey and customerRefId are required');
  }
  if (!/^\d+$/.test(input.amountBaseUnits) || BigInt(input.amountBaseUnits) <= 0n) {
    throw new Error('[MpcPayoutIntent] amountBaseUnits must be a positive base-10 integer');
  }
  const messageDataHex = normalizeHex(input.messageDataHex);
  const messageSha256 = await sha256HexOfMessageData(messageDataHex);
  const db = requireDb(env);
  await ensureTable(db);
  const now = Date.now();
  await db.prepare(
    `INSERT INTO mpc_payout_intents (
       customer_ref_id, tx_key, source_account_key, vault_address, destination_address,
       mint_address, amount_base_units, message_mode, message_data_hex, message_sha256,
       recent_blockhash, last_valid_block_height, status, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
     ON CONFLICT(customer_ref_id) DO NOTHING`,
  ).bind(
    input.customerRefId,
    input.txKey,
    input.sourceAccountKey,
    input.vaultAddress,
    input.destinationAddress,
    input.mintAddress,
    input.amountBaseUnits,
    input.messageMode,
    messageDataHex,
    messageSha256,
    input.recentBlockhash,
    input.lastValidBlockHeight ?? null,
    now,
    now,
  ).run();

  const intent = await selectIntent(db, input.customerRefId);
  if (!intent) throw new Error(`[MpcPayoutIntent] failed to persist customerRefId=${input.customerRefId}`);
  assertMpcPayoutIntentBusiness(intent, input);
  return intent;
}

export async function getMpcPayoutIntent(env: Env, customerRefId: string): Promise<MpcPayoutIntent | null> {
  const db = requireDb(env);
  try {
    return await selectIntent(db, customerRefId);
  } catch (error: any) {
    if (!/no such table/i.test(String(error?.message ?? error))) throw error;
    await ensureTable(db);
    return null;
  }
}

export async function markMpcPayoutIntent(
  env: Env,
  customerRefId: string,
  status: MpcPayoutIntentStatus,
  detail: { safeheronTxKey?: string | null; txHash?: string | null } = {},
): Promise<void> {
  const db = requireDb(env);
  await ensureTable(db);
  await db.prepare(
    `UPDATE mpc_payout_intents
        SET status = CASE WHEN status = 'completed' THEN status ELSE ? END,
            safeheron_tx_key = COALESCE(?, safeheron_tx_key),
            tx_hash = COALESCE(?, tx_hash),
            updated_at = ?
      WHERE customer_ref_id = ?`,
  ).bind(status, detail.safeheronTxKey ?? null, detail.txHash ?? null, Date.now(), customerRefId).run();
}

/**
 * Acquire a short D1 lease before broadcasting. This prevents two Worker isolates from sending
 * different conclusions for the same signed message at the same time. Re-broadcasting the same
 * signature after a stale lease is safe and is needed when the first RPC response was lost.
 */
export async function claimMpcPayoutBroadcast(
  env: Env,
  customerRefId: string,
  txHash: string,
  leaseMs = 30_000,
): Promise<{ claimed: boolean; firstAttempt: boolean }> {
  const db = requireDb(env);
  await ensureTable(db);
  const now = Date.now();
  const first: any = await db.prepare(
    `UPDATE mpc_payout_intents
        SET status = 'broadcasting', tx_hash = ?, updated_at = ?
      WHERE customer_ref_id = ?
        AND status IN ('pending', 'submitted', 'signed')`,
  ).bind(txHash, now, customerRefId).run();
  if (Number(first?.meta?.changes ?? first?.changes ?? 0) > 0) {
    return { claimed: true, firstAttempt: true };
  }
  const retry: any = await db.prepare(
    `UPDATE mpc_payout_intents
        SET tx_hash = ?, updated_at = ?
      WHERE customer_ref_id = ?
        AND status = 'broadcasting'
        AND updated_at < ?`,
  ).bind(txHash, now, customerRefId, now - leaseMs).run();
  return {
    claimed: Number(retry?.meta?.changes ?? retry?.changes ?? 0) > 0,
    firstAttempt: false,
  };
}

/** Mark a signed recent-blockhash slot expired only if no broadcast was ever attempted. */
export async function expireMpcPayoutIntentIfNeverBroadcast(
  env: Env,
  customerRefId: string,
): Promise<boolean> {
  const db = requireDb(env);
  await ensureTable(db);
  const result: any = await db.prepare(
    `UPDATE mpc_payout_intents
        SET status = 'expired', updated_at = ?
      WHERE customer_ref_id = ?
        AND status IN ('pending', 'submitted', 'signed')
        AND tx_hash IS NULL`,
  ).bind(Date.now(), customerRefId).run();
  return Number(result?.meta?.changes ?? result?.changes ?? 0) > 0;
}

/** RPC returned a definitive JSON-RPC error, so the transaction was not accepted for broadcast. */
export async function resetMpcPayoutIntentAfterRpcRejection(
  env: Env,
  customerRefId: string,
  txHash: string,
): Promise<void> {
  const db = requireDb(env);
  await ensureTable(db);
  await db.prepare(
    `UPDATE mpc_payout_intents
        SET status = 'signed', tx_hash = NULL, updated_at = ?
      WHERE customer_ref_id = ? AND status = 'broadcasting' AND tx_hash = ?`,
  ).bind(Date.now(), customerRefId, txHash).run();
}
