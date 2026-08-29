/// <reference types="better-sqlite3" />

import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage,
  VersionedMessage,
} from '@solana/web3.js';
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import {
  claimMpcPayoutBroadcast,
  expireMpcPayoutIntentIfNeverBroadcast,
  getMpcPayoutIntent,
  markMpcPayoutIntentsByTxKey,
  prepareMpcPayoutIntent,
  resetMpcPayoutIntentAfterRpcRejection,
} from '../src/services/safeheron/mpc-payout-intent';
import { evaluateCosignerRequest } from '../src/services/safeheron/cosigner';
import {
  extractDurableNoncePubkey,
  findLegacyDurableNonce,
  isRecentBlockhashValid,
} from '../src/services/platform-payout';

const MUSD_MINT = new PublicKey('MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd');

function createD1(sqlite: Database.Database) {
  const wrap = (sql: string, bindings: unknown[] = []) => ({
    bind: (...args: unknown[]) => wrap(sql, args),
    first: async <T>() => (sqlite.prepare(sql).get(...bindings) as T | undefined) ?? null,
    all: async <T>() => ({ results: sqlite.prepare(sql).all(...bindings) as T[] }),
    run: async () => {
      const result = sqlite.prepare(sql).run(...bindings);
      return { success: true, meta: { changes: result.changes } };
    },
    execute: () => {
      const statement = sqlite.prepare(sql);
      if (statement.reader) return { success: true, results: statement.all(...bindings) };
      const result = statement.run(...bindings);
      return { success: true, meta: { changes: result.changes } };
    },
  });
  return {
    prepare: (sql: string) => wrap(sql),
    batch: async (statements: Array<{ execute: () => unknown }>) =>
      sqlite.transaction(() => statements.map((statement) => statement.execute()))(),
  };
}

function createSupportingSchema(sqlite: Database.Database) {
  sqlite.exec(`
    CREATE TABLE platform_wallets (
      wallet_id TEXT,
      safeheron_wallet_id TEXT,
      address TEXT NOT NULL
    );
    CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER);
    CREATE TABLE musd_deposit (musd_address TEXT);
  `);
}

function business(overrides: Record<string, string> = {}) {
  return {
    txKey: 'settle4_request1',
    customerRefId: 'mpc_settle4_request1',
    sourceAccountKey: 'safeheron-account-1',
    vaultAddress: Keypair.generate().publicKey.toBase58(),
    destinationAddress: Keypair.generate().publicKey.toBase58(),
    mintAddress: MUSD_MINT.toBase58(),
    amountBaseUnits: '21500000',
    ...overrides,
  };
}

function buildPayoutMessage(params: {
  payer: PublicKey;
  vault: PublicKey;
  destination: PublicKey;
  amount: bigint;
  blockhash: string;
  nonce?: PublicKey;
}): VersionedMessage {
  const sourceAta = getAssociatedTokenAddressSync(MUSD_MINT, params.vault);
  const destinationAta = getAssociatedTokenAddressSync(MUSD_MINT, params.destination);
  const instructions = [
    createAssociatedTokenAccountIdempotentInstruction(
      params.payer,
      sourceAta,
      params.vault,
      MUSD_MINT,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    ),
    createAssociatedTokenAccountIdempotentInstruction(
      params.payer,
      destinationAta,
      params.destination,
      MUSD_MINT,
      TOKEN_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    ),
    createTransferInstruction(sourceAta, destinationAta, params.vault, params.amount),
  ];
  if (params.nonce) {
    instructions.unshift(SystemProgram.nonceAdvance({
      noncePubkey: params.nonce,
      authorizedPubkey: params.payer,
    }));
  }
  return new TransactionMessage({
    payerKey: params.payer,
    recentBlockhash: params.blockhash,
    instructions,
  }).compileToV0Message();
}

describe('MPC payout intent', () => {
  let sqlite: Database.Database;
  let env: any;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createSupportingSchema(sqlite);
    env = { D1_SAFEHERON_DATABASE: createD1(sqlite) };
  });

  it('stores one canonical message before Safeheron when concurrent retries build different blockhashes', async () => {
    const b = business();
    const [first, second] = await Promise.all([
      prepareMpcPayoutIntent(env, {
        ...b,
        messageMode: 'recent',
        messageDataHex: '01020304',
        recentBlockhash: 'blockhash-a',
        lastValidBlockHeight: 100,
      }),
      prepareMpcPayoutIntent(env, {
        ...b,
        messageMode: 'recent',
        messageDataHex: '05060708',
        recentBlockhash: 'blockhash-b',
        lastValidBlockHeight: 101,
      }),
    ]);

    expect(first.messageDataHex).toBe(second.messageDataHex);
    expect(['01020304', '05060708']).toContain(first.messageDataHex);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM kv_store WHERE key LIKE 'mpc:payout:intent:%'").get())
      .toEqual({ count: 1 });
  });

  it('rejects reuse of a customerRefId with changed immutable business fields', async () => {
    const b = business();
    await prepareMpcPayoutIntent(env, {
      ...b,
      messageMode: 'recent',
      messageDataHex: '01020304',
      recentBlockhash: 'blockhash-a',
    });
    await expect(prepareMpcPayoutIntent(env, {
      ...b,
      amountBaseUnits: '21500001',
      messageMode: 'recent',
      messageDataHex: '01020304',
      recentBlockhash: 'blockhash-a',
    })).rejects.toThrow('immutable field amountBaseUnits changed');
  });

  it('leases broadcast once and refuses to expire a message whose send outcome may be unknown', async () => {
    const b = business();
    await prepareMpcPayoutIntent(env, {
      ...b,
      messageMode: 'recent',
      messageDataHex: '01020304',
      recentBlockhash: 'blockhash-a',
    });
    await expect(claimMpcPayoutBroadcast(env, b.customerRefId, 'tx-hash')).resolves.toEqual({
      claimed: true,
      firstAttempt: true,
    });
    await expect(claimMpcPayoutBroadcast(env, b.customerRefId, 'tx-hash')).resolves.toEqual({
      claimed: false,
      firstAttempt: false,
    });
    await expect(expireMpcPayoutIntentIfNeverBroadcast(env, b.customerRefId)).resolves.toBe(false);
    await expect(getMpcPayoutIntent(env, b.customerRefId)).resolves.toMatchObject({
      status: 'broadcasting',
      txHash: 'tx-hash',
    });
  });

  it('releases a definitive RPC rejection so the exact same signature can be retried', async () => {
    const b = business();
    await prepareMpcPayoutIntent(env, {
      ...b,
      messageMode: 'recent',
      messageDataHex: '01020304',
      recentBlockhash: 'blockhash-a',
    });
    await claimMpcPayoutBroadcast(env, b.customerRefId, 'tx-hash');
    await resetMpcPayoutIntentAfterRpcRejection(env, b.customerRefId, 'tx-hash');
    await expect(getMpcPayoutIntent(env, b.customerRefId)).resolves.toMatchObject({
      status: 'signed',
      txHash: null,
    });
    await expect(claimMpcPayoutBroadcast(env, b.customerRefId, 'tx-hash')).resolves.toEqual({
      claimed: true,
      firstAttempt: true,
    });
  });

  it('marks an abandoned MPC attempt cancelled when 9028 falls back to custodial transfer', async () => {
    const b = business();
    await prepareMpcPayoutIntent(env, {
      ...b,
      messageMode: 'recent',
      messageDataHex: '01020304',
      recentBlockhash: 'blockhash-a',
    });
    await markMpcPayoutIntentsByTxKey(env, b.txKey, 'cancelled', 'MPC_POLICY_9028_CUSTODIAL_FALLBACK');
    await expect(getMpcPayoutIntent(env, b.customerRefId)).resolves.toMatchObject({
      status: 'cancelled',
      terminalReason: 'MPC_POLICY_9028_CUSTODIAL_FALLBACK',
    });
  });
});

describe('MPC payout Co-Signer 1/1 binding', () => {
  let sqlite: Database.Database;
  let env: any;
  let sourceAccountKey: string;
  let payer: Keypair;
  let vault: Keypair;
  let destination: Keypair;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createSupportingSchema(sqlite);
    env = { D1_SAFEHERON_DATABASE: createD1(sqlite) };
    sourceAccountKey = 'safeheron-account-1';
    payer = Keypair.generate();
    vault = Keypair.generate();
    destination = Keypair.generate();
    sqlite.prepare('INSERT INTO platform_wallets (wallet_id, safeheron_wallet_id, address) VALUES (?, ?, ?)')
      .run('musd-ld', sourceAccountKey, vault.publicKey.toBase58());
    sqlite.prepare('INSERT INTO kv_store (key, value) VALUES (?, ?)')
      .run('solana:wallet:musd:address:user-1', destination.publicKey.toBase58());
  });

  async function prepare(amount = 21_500_000n) {
    const blockhash = Keypair.generate().publicKey.toBase58();
    const message = buildPayoutMessage({
      payer: payer.publicKey,
      vault: vault.publicKey,
      destination: destination.publicKey,
      amount,
      blockhash,
    });
    const dataHex = Buffer.from(message.serialize()).toString('hex');
    await prepareMpcPayoutIntent(env, {
      txKey: 'settle4_request1',
      customerRefId: 'mpc_settle4_request1',
      sourceAccountKey,
      vaultAddress: vault.publicKey.toBase58(),
      destinationAddress: destination.publicKey.toBase58(),
      mintAddress: MUSD_MINT.toBase58(),
      amountBaseUnits: amount.toString(),
      messageMode: 'recent',
      messageDataHex: dataHex,
      recentBlockhash: blockhash,
      lastValidBlockHeight: 123,
    });
    return dataHex;
  }

  function request(dataHex: string, customerRefId = 'mpc_settle4_request1') {
    return {
      approvalId: `approval-${customerRefId}`,
      type: 'MPC_SIGN' as const,
      detail: {
        customerRefId,
        sourceAccountKey,
        signAlg: 'ed25519',
        dataList: [{ data: dataHex }],
      },
    };
  }

  it('approves only a message exactly committed by the payout business flow', async () => {
    const dataHex = await prepare();
    await expect(evaluateCosignerRequest(request(dataHex), env)).resolves.toMatchObject({
      decision: 'APPROVE',
    });
  });

  it('rejects an unknown customerRefId even when the Solana transfer is otherwise valid', async () => {
    const dataHex = await prepare();
    await expect(evaluateCosignerRequest(request(dataHex, 'mpc_unknown'), env)).resolves.toMatchObject({
      decision: 'REJECT',
      reason: expect.stringContaining('不存在已持久化'),
    });
  });

  it('rejects changed signed bytes instead of trusting a known destination and amount limit', async () => {
    await prepare();
    const changed = buildPayoutMessage({
      payer: payer.publicKey,
      vault: vault.publicKey,
      destination: destination.publicKey,
      amount: 21_500_001n,
      blockhash: Keypair.generate().publicKey.toBase58(),
    });
    const changedHex = Buffer.from(changed.serialize()).toString('hex');
    await expect(evaluateCosignerRequest(request(changedHex), env)).resolves.toMatchObject({
      decision: 'REJECT',
      reason: expect.stringContaining('message 与业务 intent 不一致'),
    });
  });

  it('rejects a stale intent instead of auto-approving an abandoned business request forever', async () => {
    const dataHex = await prepare();
    sqlite.prepare(
      "UPDATE kv_store SET value = json_set(value, '$.createdAt', ?) WHERE key = 'mpc:payout:intent:mpc_settle4_request1'",
    ).run(Date.now() - 86_400_001);
    await expect(evaluateCosignerRequest(request(dataHex), env)).resolves.toMatchObject({
      decision: 'REJECT',
      reason: expect.stringContaining('超过自动审批有效期'),
    });
  });
});

describe('legacy durable nonce message detection', () => {
  it('only probes the deterministic legacy account and never creates a nonce for a new txKey', async () => {
    const methods: string[] = [];
    const result = await findLegacyDurableNonce(async (method) => {
      methods.push(method);
      return { result: { value: null } };
    }, 'brand-new-tx-key');
    expect(result).toBeNull();
    expect(methods).toEqual(['getAccountInfo']);
  });

  it('does not treat an RPC lookup failure as proof that a recent blockhash expired', async () => {
    await expect(isRecentBlockhashValid(async () => ({
      error: { code: -32000, message: 'upstream unavailable' },
    }), 'some-blockhash')).rejects.toThrow('isBlockhashValid query failed');
  });

  it('distinguishes new recent-blockhash messages from old nonceAdvance messages', () => {
    const payer = Keypair.generate();
    const vault = Keypair.generate();
    const destination = Keypair.generate();
    const blockhash = Keypair.generate().publicKey.toBase58();
    const recent = buildPayoutMessage({
      payer: payer.publicKey,
      vault: vault.publicKey,
      destination: destination.publicKey,
      amount: 1n,
      blockhash,
    });
    expect(extractDurableNoncePubkey(recent)).toBeNull();

    const nonce = Keypair.generate().publicKey;
    const durable = buildPayoutMessage({
      payer: payer.publicKey,
      vault: vault.publicKey,
      destination: destination.publicKey,
      amount: 1n,
      blockhash,
      nonce,
    });
    expect(extractDurableNoncePubkey(durable)).toBe(nonce.toBase58());
  });
});
