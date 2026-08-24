import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  classifyPrivyTrackedTransaction,
  normalizePrivyBroadcastIdentity,
} from '../src/services/privy-transaction-tracking';

describe('Privy sponsored collection transaction tracking', () => {
  it('keeps the recovery identifiers when sponsored EVM returns an empty chain hash', () => {
    expect(normalizePrivyBroadcastIdentity({
      hash: '',
      transaction_id: 'privy-tx-1',
      user_operation_hash: '0xuser-op',
    })).toEqual({
      txHash: null,
      providerTxId: 'privy-tx-1',
      userOperationHash: '0xuser-op',
    });
  });

  it('recovers the final chain hash from a tracked Privy transaction', () => {
    expect(classifyPrivyTrackedTransaction({
      status: 'confirmed',
      transaction_hash: '0xchain-hash',
    })).toEqual({ kind: 'hash', txHash: '0xchain-hash' });
  });

  it('keeps broadcasted transactions pending and maps real Privy failures to terminal errors', () => {
    expect(classifyPrivyTrackedTransaction({ status: 'broadcasted', transaction_hash: null }))
      .toEqual({ kind: 'pending', status: 'broadcasted' });
    expect(classifyPrivyTrackedTransaction({ status: 'execution_reverted', transaction_hash: null }))
      .toMatchObject({ kind: 'failed', errCode: 'PRIVY_EXECUTION_REVERTED' });
  });

  it('adds nullable provider identifiers with uniqueness for non-empty transaction IDs', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE collection_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT);`);
    db.exec(readFileSync(
      new URL('../drizzle/safeheron/0018_privy_sponsored_collection_tracking.sql', import.meta.url),
      'utf8',
    ));
    db.prepare('INSERT INTO collection_transactions (provider_tx_id) VALUES (?)').run(null);
    db.prepare('INSERT INTO collection_transactions (provider_tx_id) VALUES (?)').run(null);
    db.prepare('INSERT INTO collection_transactions (provider_tx_id) VALUES (?)').run('privy-tx-1');
    expect(() => db.prepare('INSERT INTO collection_transactions (provider_tx_id) VALUES (?)').run('privy-tx-1'))
      .toThrow(/UNIQUE constraint failed/);
    db.close();
  });
});
