import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('0827 asset-admin prototype migration', () => {
  it('adds trusted rule audit and Gas top-up chain reference columns', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE gas_monitor_rules (id INTEGER PRIMARY KEY, account_key TEXT);
      CREATE TABLE gas_topup_records (id INTEGER PRIMARY KEY, account_key TEXT);
    `);
    db.exec(readFileSync(
      new URL('../drizzle/safeheron/0020_asset_admin_prototype_alignment.sql', import.meta.url),
      'utf8',
    ));
    const ruleColumns = db.prepare('PRAGMA table_info(gas_monitor_rules)').all().map((row: any) => row.name);
    const topupColumns = db.prepare('PRAGMA table_info(gas_topup_records)').all().map((row: any) => row.name);
    expect(ruleColumns).toContain('updated_by');
    expect(topupColumns).toEqual(expect.arrayContaining(['tx_key', 'from_account_name']));
  });
});
