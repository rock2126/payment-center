import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

describe('collection strategy chain/token uniqueness migration', () => {
  it('treats aliases and disabled rows as the same reserved strategy identity', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE collection_strategies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chain_id TEXT NOT NULL,
        token TEXT NOT NULL,
        status TEXT NOT NULL
      );
    `);
    const migration = readFileSync(
      new URL('../drizzle/safeheron/0017_collection_strategy_full_uniqueness.sql', import.meta.url),
      'utf8',
    );
    db.exec(migration);

    db.prepare('INSERT INTO collection_strategies (chain_id, token, status) VALUES (?, ?, ?)')
      .run('BSC', 'USDT', 'disabled');
    expect(() => db.prepare('INSERT INTO collection_strategies (chain_id, token, status) VALUES (?, ?, ?)')
      .run('BSC_BNB', 'usdt', 'active')).toThrow(/UNIQUE constraint failed/);
    db.close();
  });
});
