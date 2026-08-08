/// <reference types="better-sqlite3" />

import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  claimSafeheronMusdReclaim,
  markSafeheronMusdReclaimConfirmed,
  prepareSafeheronWithdrawalAccounting,
  reconcileSafeheronWithdrawalAccounting,
} from '../src/services/safeheron-withdrawal-accounting';

function createD1(sqlite: Database.Database) {
  const wrap = (sql: string, bindings: unknown[] = []) => ({
    bind: (...args: unknown[]) => wrap(sql, args),
    first: async <T>() => (sqlite.prepare(sql).get(...bindings) as T | undefined) ?? null,
    all: async <T>() => ({ results: sqlite.prepare(sql).all(...bindings) as T[] }),
    run: async () => {
      const result = sqlite.prepare(sql).run(...bindings);
      return { success: true, meta: { changes: result.changes } };
    },
    execute: () => sqlite.prepare(sql).run(...bindings),
  });
  return {
    prepare: (sql: string) => wrap(sql),
    batch: async (statements: Array<{ execute: () => unknown }>) => {
      sqlite.transaction(() => statements.forEach((statement) => statement.execute()))();
      return statements.map(() => ({ success: true }));
    },
  };
}

function createSchema(sqlite: Database.Database) {
  sqlite.exec(`
    CREATE TABLE user_balances (
      user_id TEXT NOT NULL,
      token_id TEXT NOT NULL,
      chain_id TEXT NOT NULL,
      balance TEXT NOT NULL,
      frozen_balance TEXT NOT NULL DEFAULT '0',
      last_updated INTEGER NOT NULL,
      UNIQUE(user_id, token_id)
    );
    CREATE TABLE withdrawals (
      withdraw_id TEXT PRIMARY KEY,
      transaction_id TEXT UNIQUE,
      user_id TEXT NOT NULL,
      wallet_id TEXT NOT NULL,
      chain_id TEXT NOT NULL,
      token_id TEXT NOT NULL,
      from_address TEXT NOT NULL,
      to_address TEXT NOT NULL,
      amount TEXT NOT NULL,
      fee TEXT,
      tx_hash TEXT,
      status TEXT NOT NULL,
      trade_account_id TEXT,
      route_type TEXT,
      musd_reclaim_tx_hash TEXT,
      chain_out_tx_hash TEXT,
      musd_reclaim_status TEXT,
      chain_out_status TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      submitted_at INTEGER,
      completed_at INTEGER
    );
    CREATE TABLE ledger_events (
      event_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      withdrawal_id TEXT,
      chain TEXT,
      token TEXT,
      amount TEXT,
      balance_before TEXT,
      balance_after TEXT,
      tx_hash TEXT,
      metadata TEXT,
      created_at INTEGER NOT NULL
    );
  `);
}

function input(withdrawalId: string) {
  return {
    withdrawalId,
    userId: '137619966',
    walletId: 'safeheron:hot-wallet',
    sourceChainId: 'SOL',
    sourceTokenId: 'SOL_USDT',
    fromAddress: 'hot-wallet',
    toAddress: 'external-wallet',
    amountMicro: '5000000',
    feeMicro: '10000',
  };
}

describe('Safeheron withdrawal accounting', () => {
  let sqlite: Database.Database;
  let env: any;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createSchema(sqlite);
    sqlite.prepare(`
      INSERT INTO user_balances (user_id, token_id, chain_id, balance, frozen_balance, last_updated)
      VALUES ('137619966', 'SOL_USDC', 'SOL', '15300000', '0', 1)
    `).run();
    env = { D1_SAFEHERON_DATABASE: createD1(sqlite) };
  });

  it('freezes once when Java retries the same requestId', async () => {
    await prepareSafeheronWithdrawalAccounting(env, input('WD-1'));
    await prepareSafeheronWithdrawalAccounting(env, input('WD-1'));

    expect(sqlite.prepare(`SELECT balance, frozen_balance FROM user_balances`).get()).toEqual({
      balance: '15300000',
      frozen_balance: '5000000',
    });
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM withdrawals`).get()).toEqual({ count: 1 });
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM ledger_events WHERE event_type='withdrawal_initiated'`).get()).toEqual({ count: 1 });
  });

  it('does not overcommit balance across concurrent withdrawal IDs', async () => {
    const first = { ...input('WD-A'), amountMicro: '10000000' };
    const second = { ...input('WD-B'), amountMicro: '10000000' };
    const results = await Promise.allSettled([
      prepareSafeheronWithdrawalAccounting(env, first),
      prepareSafeheronWithdrawalAccounting(env, second),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(sqlite.prepare(`SELECT frozen_balance FROM user_balances`).get()).toEqual({ frozen_balance: '10000000' });
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM withdrawals`).get()).toEqual({ count: 1 });
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM ledger_events WHERE event_type='withdrawal_initiated'`).get()).toEqual({ count: 1 });
  });

  it('rejects changed immutable fields and terminal requestId reuse', async () => {
    await prepareSafeheronWithdrawalAccounting(env, input('WD-CONFLICT'));
    await expect(prepareSafeheronWithdrawalAccounting(env, {
      ...input('WD-CONFLICT'),
      toAddress: 'different-wallet',
    })).rejects.toThrow('immutable fields changed');

    await reconcileSafeheronWithdrawalAccounting(env, 'withdraw:WD-CONFLICT', 'failed', null, 'cancelled');
    await expect(prepareSafeheronWithdrawalAccounting(env, input('WD-CONFLICT')))
      .rejects.toThrow('terminal and cannot be reused');
  });

  it('claims MUSD reclaim once and preserves the confirmed hash', async () => {
    await prepareSafeheronWithdrawalAccounting(env, input('WD-CLAIM'));
    await expect(claimSafeheronMusdReclaim(env, 'WD-CLAIM')).resolves.toBe('claimed');
    await expect(claimSafeheronMusdReclaim(env, 'WD-CLAIM')).resolves.toBe('in_flight');
    await markSafeheronMusdReclaimConfirmed(env, 'WD-CLAIM', 'reclaim-hash');
    await expect(claimSafeheronMusdReclaim(env, 'WD-CLAIM')).resolves.toBe('confirmed');
    expect(sqlite.prepare(`SELECT musd_reclaim_status, musd_reclaim_tx_hash FROM withdrawals`).get()).toEqual({
      musd_reclaim_status: 'confirmed',
      musd_reclaim_tx_hash: 'reclaim-hash',
    });
  });

  it('deducts a successful withdrawal exactly once', async () => {
    await prepareSafeheronWithdrawalAccounting(env, input('WD-2'));
    await reconcileSafeheronWithdrawalAccounting(env, 'withdraw:WD-2', 'success', 'chain-hash');
    await reconcileSafeheronWithdrawalAccounting(env, 'withdraw:WD-2', 'success', 'chain-hash');

    expect(sqlite.prepare(`SELECT balance, frozen_balance FROM user_balances`).get()).toEqual({
      balance: '10300000',
      frozen_balance: '0',
    });
    expect(sqlite.prepare(`SELECT status, tx_hash, chain_out_status FROM withdrawals`).get()).toEqual({
      status: 'completed',
      tx_hash: 'chain-hash',
      chain_out_status: 'confirmed',
    });
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM ledger_events WHERE event_type='withdrawal_completed'`).get()).toEqual({ count: 1 });
  });

  it('unfreezes a failed withdrawal without reducing balance', async () => {
    await prepareSafeheronWithdrawalAccounting(env, input('WD-3'));
    await reconcileSafeheronWithdrawalAccounting(env, 'withdraw:WD-3', 'failed', null, 'policy rejected');

    expect(sqlite.prepare(`SELECT balance, frozen_balance FROM user_balances`).get()).toEqual({
      balance: '15300000',
      frozen_balance: '0',
    });
    expect(sqlite.prepare(`SELECT status, chain_out_status FROM withdrawals`).get()).toEqual({
      status: 'failed',
      chain_out_status: 'failed',
    });
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM ledger_events WHERE event_type='withdrawal_failed'`).get()).toEqual({ count: 1 });
  });

  it('does not lose deductions when two withdrawals settle concurrently', async () => {
    await prepareSafeheronWithdrawalAccounting(env, input('WD-X'));
    await prepareSafeheronWithdrawalAccounting(env, input('WD-Y'));
    await Promise.all([
      reconcileSafeheronWithdrawalAccounting(env, 'withdraw:WD-X', 'success', 'hash-x'),
      reconcileSafeheronWithdrawalAccounting(env, 'withdraw:WD-Y', 'success', 'hash-y'),
    ]);

    expect(sqlite.prepare(`SELECT balance, frozen_balance FROM user_balances`).get()).toEqual({
      balance: '5300000',
      frozen_balance: '0',
    });
    expect(sqlite.prepare(`SELECT COUNT(*) AS count FROM withdrawals WHERE status='completed'`).get()).toEqual({ count: 2 });
  });
});
