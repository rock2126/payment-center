/**
 * D1-backed KV helper — drop-in replacement for Cloudflare KV Namespace.
 * Uses the kv_store table created by migration 0009_kv_store.sql.
 */

export class KvD1 {
  constructor(private db: D1Database) {}

  async get(key: string): Promise<string | null> {
    const now = Math.floor(Date.now() / 1000);
    const row = await this.db
      .prepare('SELECT value, expires_at FROM kv_store WHERE key = ?')
      .bind(key)
      .first<{ value: string; expires_at: number | null }>();
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at <= now) {
      // Expired — clean up and return null
      await this.db.prepare('DELETE FROM kv_store WHERE key = ?').bind(key).run();
      return null;
    }
    return row.value;
  }

  async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    const expires_at = options?.expirationTtl
      ? Math.floor(Date.now() / 1000) + options.expirationTtl
      : null;
    await this.db
      .prepare(
        'INSERT INTO kv_store (key, value, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at',
      )
      .bind(key, value, expires_at)
      .run();
  }

  async delete(key: string): Promise<void> {
    await this.db.prepare('DELETE FROM kv_store WHERE key = ?').bind(key).run();
  }
}
