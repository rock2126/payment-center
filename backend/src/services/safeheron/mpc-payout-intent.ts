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
  terminalReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PrepareMpcPayoutIntentInput extends MpcPayoutIntentBusiness {
  messageMode: MpcPayoutMessageMode;
  messageDataHex: string;
  recentBlockhash: string;
  lastValidBlockHeight?: number | null;
}

const KEY_PREFIX = 'mpc:payout:intent:';
const KEY_PREFIX_END = 'mpc:payout:intent;';

export function mpcPayoutIntentKey(customerRefId: string): string {
  return `${KEY_PREFIX}${customerRefId}`;
}

function requireDb(env: Env): D1Database {
  if (!env.D1_SAFEHERON_DATABASE) {
    throw new Error('[MpcPayoutIntent] D1_SAFEHERON_DATABASE is required before creating a Safeheron MPC Sign request');
  }
  return env.D1_SAFEHERON_DATABASE;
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

function parseIntent(value: string, key: string): MpcPayoutIntent {
  let parsed: any;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`[MpcPayoutIntent] corrupt JSON in kv_store key=${key}`);
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.customerRefId !== 'string') {
    throw new Error(`[MpcPayoutIntent] invalid intent payload in kv_store key=${key}`);
  }
  return {
    txKey: String(parsed.txKey),
    customerRefId: parsed.customerRefId,
    sourceAccountKey: String(parsed.sourceAccountKey),
    vaultAddress: String(parsed.vaultAddress),
    destinationAddress: String(parsed.destinationAddress),
    mintAddress: String(parsed.mintAddress),
    amountBaseUnits: String(parsed.amountBaseUnits),
    messageMode: parsed.messageMode as MpcPayoutMessageMode,
    messageDataHex: String(parsed.messageDataHex),
    messageSha256: String(parsed.messageSha256),
    recentBlockhash: String(parsed.recentBlockhash),
    lastValidBlockHeight: parsed.lastValidBlockHeight == null ? null : Number(parsed.lastValidBlockHeight),
    status: parsed.status as MpcPayoutIntentStatus,
    safeheronTxKey: parsed.safeheronTxKey == null ? null : String(parsed.safeheronTxKey),
    txHash: parsed.txHash == null ? null : String(parsed.txHash),
    terminalReason: parsed.terminalReason == null ? null : String(parsed.terminalReason),
    createdAt: Number(parsed.createdAt),
    updatedAt: Number(parsed.updatedAt),
  };
}

async function selectIntent(db: D1Database, customerRefId: string): Promise<MpcPayoutIntent | null> {
  const key = mpcPayoutIntentKey(customerRefId);
  const row = await db.prepare('SELECT value FROM kv_store WHERE key = ? LIMIT 1')
    .bind(key).first<{ value: string }>();
  return row ? parseIntent(row.value, key) : null;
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
 * Persist the exact signable message into the existing kv_store before calling Safeheron.
 * INSERT ... ON CONFLICT DO NOTHING makes the first concurrent message canonical.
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
  const now = Date.now();
  const candidate: MpcPayoutIntent = {
    ...input,
    lastValidBlockHeight: input.lastValidBlockHeight ?? null,
    messageDataHex,
    messageSha256: await sha256HexOfMessageData(messageDataHex),
    status: 'pending',
    safeheronTxKey: null,
    txHash: null,
    terminalReason: null,
    createdAt: now,
    updatedAt: now,
  };
  const db = requireDb(env);
  await db.prepare(
    `INSERT INTO kv_store (key, value, expires_at) VALUES (?, ?, NULL)
     ON CONFLICT(key) DO NOTHING`,
  ).bind(mpcPayoutIntentKey(input.customerRefId), JSON.stringify(candidate)).run();

  const intent = await selectIntent(db, input.customerRefId);
  if (!intent) throw new Error(`[MpcPayoutIntent] failed to persist customerRefId=${input.customerRefId}`);
  assertMpcPayoutIntentBusiness(intent, input);
  return intent;
}

export async function getMpcPayoutIntent(env: Env, customerRefId: string): Promise<MpcPayoutIntent | null> {
  return selectIntent(requireDb(env), customerRefId);
}

export async function markMpcPayoutIntent(
  env: Env,
  customerRefId: string,
  status: MpcPayoutIntentStatus,
  detail: { safeheronTxKey?: string | null; txHash?: string | null; terminalReason?: string | null } = {},
): Promise<void> {
  await requireDb(env).prepare(
    `UPDATE kv_store SET value = json_set(
       value,
       '$.status', CASE WHEN json_extract(value, '$.status') = 'completed' THEN 'completed' ELSE ? END,
       '$.safeheronTxKey', COALESCE(?, json_extract(value, '$.safeheronTxKey')),
       '$.txHash', COALESCE(?, json_extract(value, '$.txHash')),
       '$.terminalReason', COALESCE(?, json_extract(value, '$.terminalReason')),
       '$.updatedAt', ?
     ) WHERE key = ?`,
  ).bind(
    status,
    detail.safeheronTxKey ?? null,
    detail.txHash ?? null,
    detail.terminalReason ?? null,
    Date.now(),
    mpcPayoutIntentKey(customerRefId),
  ).run();
}

/** Mark every active attempt for a business txKey terminal, used by the 9028 custodial fallback. */
export async function markMpcPayoutIntentsByTxKey(
  env: Env,
  txKey: string,
  status: Extract<MpcPayoutIntentStatus, 'cancelled' | 'failed'>,
  terminalReason: string,
): Promise<void> {
  await requireDb(env).prepare(
    `UPDATE kv_store SET value = json_set(
       value, '$.status', ?, '$.terminalReason', ?, '$.updatedAt', ?
     )
     WHERE key >= ? AND key < ?
       AND json_extract(value, '$.txKey') = ?
       AND json_extract(value, '$.status') IN ('pending', 'submitted', 'signed')`,
  ).bind(status, terminalReason, Date.now(), KEY_PREFIX, KEY_PREFIX_END, txKey).run();
}

/** Acquire a short atomic lease before broadcasting the signed transaction. */
export async function claimMpcPayoutBroadcast(
  env: Env,
  customerRefId: string,
  txHash: string,
  leaseMs = 30_000,
): Promise<{ claimed: boolean; firstAttempt: boolean }> {
  const db = requireDb(env);
  const key = mpcPayoutIntentKey(customerRefId);
  const now = Date.now();
  const first: any = await db.prepare(
    `UPDATE kv_store SET value = json_set(
       value, '$.status', 'broadcasting', '$.txHash', ?, '$.updatedAt', ?
     )
     WHERE key = ? AND json_extract(value, '$.status') IN ('pending', 'submitted', 'signed')`,
  ).bind(txHash, now, key).run();
  if (Number(first?.meta?.changes ?? first?.changes ?? 0) > 0) {
    return { claimed: true, firstAttempt: true };
  }
  const retry: any = await db.prepare(
    `UPDATE kv_store SET value = json_set(value, '$.txHash', ?, '$.updatedAt', ?)
     WHERE key = ? AND json_extract(value, '$.status') = 'broadcasting'
       AND CAST(json_extract(value, '$.updatedAt') AS INTEGER) < ?`,
  ).bind(txHash, now, key, now - leaseMs).run();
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
  const result: any = await requireDb(env).prepare(
    `UPDATE kv_store SET value = json_set(value, '$.status', 'expired', '$.updatedAt', ?)
     WHERE key = ? AND json_extract(value, '$.status') IN ('pending', 'submitted', 'signed')
       AND json_extract(value, '$.txHash') IS NULL`,
  ).bind(Date.now(), mpcPayoutIntentKey(customerRefId)).run();
  return Number(result?.meta?.changes ?? result?.changes ?? 0) > 0;
}

/** RPC returned a definitive JSON-RPC error, so the transaction was not accepted for broadcast. */
export async function resetMpcPayoutIntentAfterRpcRejection(
  env: Env,
  customerRefId: string,
  txHash: string,
): Promise<void> {
  await requireDb(env).prepare(
    `UPDATE kv_store SET value = json_set(
       value, '$.status', 'signed', '$.txHash', NULL, '$.updatedAt', ?
     )
     WHERE key = ? AND json_extract(value, '$.status') = 'broadcasting'
       AND json_extract(value, '$.txHash') = ?`,
  ).bind(Date.now(), mpcPayoutIntentKey(customerRefId), txHash).run();
}
