/// <reference types="better-sqlite3" />

import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/index';
import { backfillSafeheronMusdTxs, classifyMusdTxTypes } from '../src/services/musd-tx-log';

function createD1(sqlite: Database.Database) {
  const execute = (sql: string, bindings: unknown[], mode: 'get' | 'all' | 'run') => {
    const numbered = /\?\d+/.test(sql);
    const normalizedSql = numbered ? sql.replace(/\?(\d+)/g, '@p$1') : sql;
    const statement = sqlite.prepare(normalizedSql);
    const args = numbered
      ? [Object.fromEntries(bindings.map((value, index) => [`p${index + 1}`, value]))]
      : bindings;
    return statement[mode](...args as any[]);
  };
  const wrap = (sql: string, bindings: unknown[] = []) => ({
    bind: (...args: unknown[]) => wrap(sql, args),
    first: async <T>() => (execute(sql, bindings, 'get') as T | undefined) ?? null,
    all: async <T>() => ({ results: execute(sql, bindings, 'all') as T[] }),
    raw: async <T>() => sqlite.prepare(sql).raw(true).all(...bindings) as T[],
    run: async () => {
      const result = execute(sql, bindings, 'run') as Database.RunResult;
      return { success: true, meta: { changes: result.changes } };
    },
  });
  return { prepare: (sql: string) => wrap(sql) };
}

function createSchema(sqlite: Database.Database) {
  sqlite.exec(`
    CREATE TABLE safeheron_transactions (
      tx_key TEXT PRIMARY KEY,
      tx_hash TEXT,
      from_address TEXT,
      to_address TEXT,
      amount TEXT NOT NULL,
      status TEXT NOT NULL,
      coin TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE musd_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      signature TEXT NOT NULL UNIQUE,
      tx_hash TEXT,
      from_address TEXT,
      to_address TEXT,
      amount TEXT NOT NULL DEFAULT '0',
      gas_fee TEXT,
      memo TEXT,
      trade_account_id TEXT,
      related_order_id TEXT,
      status TEXT NOT NULL,
      type TEXT,
      traded_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE platform_wallets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      wallet_id TEXT NOT NULL UNIQUE,
      wallet_name TEXT,
      avatar_url TEXT,
      type TEXT NOT NULL,
      safeheron_wallet_id TEXT,
      coin_key TEXT,
      wallet_purpose TEXT,
      chain_id TEXT,
      address TEXT NOT NULL,
      balance TEXT NOT NULL DEFAULT '0',
      max_capacity TEXT,
      health_capacity TEXT,
      weight_order INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      last_sync_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE musd_treasury_topup_records (
      customer_ref_id TEXT PRIMARY KEY,
      wallet_type TEXT NOT NULL
    );
  `);
  const insertWallet = sqlite.prepare(`
    INSERT INTO platform_wallets
      (wallet_id, type, address, balance, status, created_at, updated_at)
    VALUES (?, ?, ?, '0', 'active', 1, 1)
  `);
  for (const type of ['musd_manager', 'musd_ld', 'musd_agent', 'musd_activity']) {
    insertWallet.run(`wallet-${type}`, type, `address-${type}`);
  }
}

describe('MUSD Treasury auto top-up transaction classification', () => {
  let sqlite: Database.Database;
  let env: Env;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createSchema(sqlite);
    env = {
      D1_SAFEHERON_DATABASE: createD1(sqlite),
      MUSD_TREASURY_WALLET_ADDRESS: 'treasury-real-address',
    } as unknown as Env;
  });

  it('writes treasury_topup immediately when backfilling a musdtopup_ Safeheron transaction', async () => {
    sqlite.prepare(`
      INSERT INTO safeheron_transactions
        (tx_key, tx_hash, from_address, to_address, amount, status, coin, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'musdtopup_ref1', 'topup-signature', '', 'accountsotpi3b8-manager',
      '1.11', 'success', 'MUSD_SPLTOKEN_SOLANA_MAINNET', 123,
    );
    sqlite.prepare('INSERT INTO musd_treasury_topup_records VALUES (?, ?)')
      .run('musdtopup_ref1', 'musd_manager');

    await expect(backfillSafeheronMusdTxs(env)).resolves.toEqual({ inserted: 1 });
    expect(sqlite.prepare('SELECT type, amount, from_address, to_address FROM musd_transactions WHERE signature = ?').get('topup-signature'))
      .toEqual({
        type: 'treasury_topup',
        amount: '1110000',
        from_address: 'treasury-real-address',
        to_address: 'address-musd_manager',
      });
  });

  it('repairs historical top-ups classified as other without touching unrelated other transactions', async () => {
    sqlite.prepare(`
      INSERT INTO safeheron_transactions
        (tx_key, tx_hash, from_address, to_address, amount, status, coin, updated_at)
      VALUES ('musdtopup_old', 'old-topup-signature', '', 'accountsotpi3b8-manager', '38.45', 'success', 'MUSD', 100)
    `).run();
    sqlite.prepare('INSERT INTO musd_treasury_topup_records VALUES (?, ?)')
      .run('musdtopup_old', 'musd_manager');
    const insertMusd = sqlite.prepare(`
      INSERT INTO musd_transactions
        (signature, tx_hash, from_address, to_address, amount, status, type, traded_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'confirmed', 'other', 100, 100, 100)
    `);
    insertMusd.run('old-topup-signature', 'old-topup-signature', '', 'accountsotpi3b8-manager', '38450000');
    insertMusd.run('user-transfer-signature', 'user-transfer-signature', 'user-a', 'user-b', '1000000');

    await expect(classifyMusdTxTypes(env)).resolves.toEqual({ classified: 1 });
    expect(sqlite.prepare('SELECT signature, type, from_address, to_address FROM musd_transactions ORDER BY id').all()).toEqual([
      {
        signature: 'old-topup-signature',
        type: 'treasury_topup',
        from_address: 'treasury-real-address',
        to_address: 'address-musd_manager',
      },
      {
        signature: 'user-transfer-signature',
        type: 'other',
        from_address: 'user-a',
        to_address: 'user-b',
      },
    ]);
    await expect(classifyMusdTxTypes(env)).resolves.toEqual({ classified: 0 });
  });
});
