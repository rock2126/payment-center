/// <reference types="better-sqlite3" />

import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';
import { evaluateCosignerRequest } from '../src/services/safeheron/cosigner';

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

describe('MUSD Treasury Co-Signer binding', () => {
  let sqlite: Database.Database;
  let env: any;

  beforeEach(() => {
    sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE safeheron_transactions (
        tx_key TEXT PRIMARY KEY, wallet_id TEXT, to_address TEXT, amount TEXT, coin TEXT, status TEXT
      );
      CREATE TABLE platform_wallets (
        wallet_id TEXT, safeheron_wallet_id TEXT, address TEXT, type TEXT, status TEXT
      );
      CREATE TABLE musd_treasury_topup_records (
        customer_ref_id TEXT PRIMARY KEY, wallet_type TEXT, amount TEXT
      );
      CREATE TABLE musd_treasury_topup_rules (
        wallet_type TEXT PRIMARY KEY, enabled INTEGER, max_once TEXT
      );
    `);
    sqlite.prepare('INSERT INTO platform_wallets VALUES (?, ?, ?, ?, ?)')
      .run('manager-wallet', 'manager-account', 'manager-address', 'musd_manager', 'active');
    sqlite.prepare('INSERT INTO musd_treasury_topup_rules VALUES (?, ?, ?)')
      .run('musd_manager', 1, '10000');
    sqlite.prepare('INSERT INTO safeheron_transactions VALUES (?, ?, ?, ?, ?, ?)')
      .run('musdtopup_ref1', 'treasury-account', 'manager-account', '100', 'MUSD_SPLTOKEN_SOLANA_MAINNET', 'pending');
    sqlite.prepare('INSERT INTO musd_treasury_topup_records VALUES (?, ?, ?)')
      .run('musdtopup_ref1', 'musd_manager', '100');
    env = {
      D1_SAFEHERON_DATABASE: createD1(sqlite),
      SAFEHERON_MUSD_TREASURY_WALLET_ID: 'treasury-account',
      MUSD_TREASURY_AUTO_TOPUP_ENABLED: 'true',
    };
  });

  function request(overrides: Record<string, unknown> = {}) {
    return {
      approvalId: `approval-${Math.random()}`,
      type: 'TRANSACTION' as const,
      detail: {
        txKey: 'safeheron-tx-1',
        customerRefId: 'musdtopup_ref1',
        coinKey: 'MUSD_SPLTOKEN_SOLANA_MAINNET',
        txAmount: '100.000000',
        sourceAccountKey: 'treasury-account',
        sourceAccountType: 'VAULT_ACCOUNT',
        destinationAccountKey: 'manager-account',
        destinationAccountType: 'VAULT_ACCOUNT',
        transactionStatus: 'SUBMITTED',
        ...overrides,
      },
    };
  }

  it('approves an exact DB-first Treasury to platform Vault instruction', async () => {
    await expect(evaluateCosignerRequest(request(), env)).resolves.toMatchObject({ decision: 'APPROVE' });
  });

  it('rejects destination or amount changes even when they remain under the policy limit', async () => {
    await expect(evaluateCosignerRequest(request({ destinationAccountKey: 'other-account' }), env))
      .resolves.toMatchObject({ decision: 'REJECT', reason: expect.stringContaining('四个 MUSD 平台钱包') });
    await expect(evaluateCosignerRequest(request({ txAmount: '101' }), env))
      .resolves.toMatchObject({ decision: 'REJECT', reason: expect.stringContaining('金额与 DB 业务单不一致') });
  });

  it('rejects an existing instruction after its per-wallet rule is disabled', async () => {
    sqlite.prepare('UPDATE musd_treasury_topup_rules SET enabled = 0').run();
    await expect(evaluateCosignerRequest(request(), env))
      .resolves.toMatchObject({ decision: 'REJECT', reason: expect.stringContaining('规则未开启') });
  });

  it('never lets the Treasury source fall back to generic amount approval', async () => {
    await expect(evaluateCosignerRequest(request({ customerRefId: 'unbound_ref' }), env))
      .resolves.toMatchObject({ decision: 'REJECT', reason: expect.stringContaining('musdtopup_') });
  });
});
