/// <reference types="better-sqlite3" />

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ privyGet: vi.fn() }));

vi.mock('@privy-io/node', () => ({
  PrivyClient: class {
    transactions() { return { get: mocks.privyGet }; }
  },
}));

vi.mock('../src/cron/collection-executor', () => ({
  applyFailStreakUpdates: vi.fn(async () => undefined),
}));

import { reconcileCollectionReceipts } from '../src/cron/collection-receipt-reconciler';

function createD1(sqlite: Database.Database) {
  const wrap = (sql: string, bindings: unknown[] = []) => ({
    bind: (...args: unknown[]) => wrap(sql, args),
    first: async <T>() => (sqlite.prepare(sql).get(...bindings) as T | undefined) ?? null,
    all: async <T>() => ({ results: sqlite.prepare(sql).all(...bindings) as T[] }),
    raw: async <T>() => sqlite.prepare(sql).raw(true).all(...bindings) as T[],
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

function createSchema(sqlite: Database.Database) {
  sqlite.exec(`
    CREATE TABLE collection_tasks (
      task_id TEXT PRIMARY KEY, chain_id TEXT NOT NULL, token TEXT NOT NULL,
      total_amount TEXT NOT NULL, planned_amount TEXT, actual_amount TEXT,
      gas_amount TEXT, gas_currency TEXT, success_count INTEGER NOT NULL,
      fail_count INTEGER NOT NULL, status TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE collection_transactions (
      tx_id TEXT PRIMARY KEY, task_id TEXT, tx_hash TEXT, provider_tx_id TEXT,
      from_address TEXT, amount TEXT NOT NULL, gas_fee TEXT, status TEXT NOT NULL,
      collected_at INTEGER, err_code TEXT, err_msg TEXT, updated_at INTEGER NOT NULL
    );
    CREATE TABLE gas_transactions (
      tx_id TEXT PRIMARY KEY, tx_hash TEXT, gas_amount TEXT, status TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
}

describe('collection receipt reconciliation for Privy sponsored EVM', () => {
  let sqlite: Database.Database;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    createSchema(sqlite);
    sqlite.prepare(`INSERT INTO collection_tasks
      (task_id,chain_id,token,total_amount,planned_amount,actual_amount,gas_amount,gas_currency,success_count,fail_count,status,updated_at)
      VALUES ('task-1','ETH','USDT','0','0','0','0',NULL,0,0,'running',1)`).run();
    sqlite.prepare(`INSERT INTO collection_transactions
      (tx_id,task_id,tx_hash,provider_tx_id,from_address,amount,gas_fee,status,collected_at,err_code,err_msg,updated_at)
      VALUES ('tx-1','task-1',NULL,'privy-tx-1','0xsource','88',NULL,'on_chain_confirming',1,NULL,NULL,1)`).run();
    sqlite.prepare(`INSERT INTO gas_transactions (tx_id,tx_hash,gas_amount,status,updated_at)
      VALUES ('tx-1',NULL,NULL,'on_chain_confirming',1)`).run();

    mocks.privyGet.mockResolvedValue({ status: 'confirmed', transaction_hash: '0xchainhash' });
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
      if (body.method === 'eth_getTransactionReceipt') {
        return Response.json({ result: { status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x3b9aca00', blockNumber: '0x10' } });
      }
      if (body.method === 'eth_getBlockByNumber') {
        return Response.json({ result: { timestamp: '0x64' } });
      }
      throw new Error(`unexpected RPC method: ${body.method}`);
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    sqlite.close();
  });

  it('recovers the final chain hash before confirming the collection', async () => {
    const result = await reconcileCollectionReceipts({
      D1_SAFEHERON_DATABASE: createD1(sqlite),
      ANKR_API_KEY: 'test-key',
      PRIVY_APP_ID: 'test-app',
      PRIVY_APP_SECRET: 'test-secret',
    } as never);

    expect(result).toMatchObject({ scanned: 1, confirmed: 1, failed: 0 });
    expect(mocks.privyGet).toHaveBeenCalledWith('privy-tx-1');
    expect(sqlite.prepare('SELECT tx_hash, status, err_code FROM collection_transactions WHERE tx_id=?')
      .get('tx-1')).toEqual({ tx_hash: '0xchainhash', status: 'confirmed', err_code: null });
    expect(sqlite.prepare('SELECT tx_hash, status FROM gas_transactions WHERE tx_id=?')
      .get('tx-1')).toEqual({ tx_hash: '0xchainhash', status: 'confirmed' });
    expect(sqlite.prepare('SELECT status, actual_amount, success_count, fail_count FROM collection_tasks WHERE task_id=?')
      .get('task-1')).toEqual({ status: 'completed', actual_amount: '88', success_count: 1, fail_count: 0 });
  });
});
