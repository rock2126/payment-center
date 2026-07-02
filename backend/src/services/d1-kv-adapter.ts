/**
 * D1KVAdapter - D1 database backed replacement for Cloudflare KV Namespace
 *
 * Provides the same get/put/delete/list interface as KVNamespace but uses
 * Cloudflare D1 (SQLite) for storage, which is dramatically cheaper:
 *   KV:  $0.50/million reads, $5/million writes
 *   D1:  $0.001/million reads, $1/million writes (~500x cheaper for reads)
 *
 * Requires `kv_store` table (see drizzle/migrations/0009_kv_store.sql).
 */

export class D1KVAdapter {
  constructor(private db: D1Database) {}

  async get(key: string): Promise<string | null> {
    const row = await this.db
      .prepare('SELECT value, expires_at FROM kv_store WHERE key = ?')
      .bind(key)
      .first<{ value: string; expires_at: number | null }>();

    if (!row) return null;

    if (row.expires_at !== null && row.expires_at < Math.floor(Date.now() / 1000)) {
      // Expired — lazy delete
      await this.db.prepare('DELETE FROM kv_store WHERE key = ?').bind(key).run();
      return null;
    }

    return row.value;
  }

  async put(
    key: string,
    value: string,
    options?: { expirationTtl?: number; expiration?: number }
  ): Promise<void> {
    let expires_at: number | null = null;

    if (options?.expiration) {
      expires_at = options.expiration; // absolute unix timestamp
    } else if (options?.expirationTtl) {
      expires_at = Math.floor(Date.now() / 1000) + options.expirationTtl;
    }

    await this.db
      .prepare('INSERT OR REPLACE INTO kv_store (key, value, expires_at) VALUES (?, ?, ?)')
      .bind(key, value, expires_at)
      .run();
  }

  async delete(key: string): Promise<void> {
    await this.db.prepare('DELETE FROM kv_store WHERE key = ?').bind(key).run();
  }

  /**
   * Batched get for many keys — collapses N sequential round trips into
   * ceil(N/CHUNK_SIZE) queries via `WHERE key IN (...)`. Use this instead of
   * `Promise.all(keys.map(k => get(k)))`, which fires one D1 connection per
   * key and can exhaust D1's concurrent-connection limit under load.
   */
  async getMany(keys: string[]): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    const uniqueKeys = [...new Set(keys)];
    if (uniqueKeys.length === 0) return result;

    const now = Math.floor(Date.now() / 1000);
    const CHUNK_SIZE = 90; // D1's hard cap is 100 bound params per query, not SQLite's 999

    for (let i = 0; i < uniqueKeys.length; i += CHUNK_SIZE) {
      const chunk = uniqueKeys.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(',');
      const { results } = await this.db
        .prepare(`SELECT key, value, expires_at FROM kv_store WHERE key IN (${placeholders})`)
        .bind(...chunk)
        .all<{ key: string; value: string; expires_at: number | null }>();

      for (const row of results ?? []) {
        // Matches get()'s boundary exactly: expired is `expires_at < now`, so valid is `>= now`.
        if (row.expires_at === null || row.expires_at >= now) {
          result.set(row.key, row.value);
        }
      }
    }

    return result;
  }

  async list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ keys: Array<{ name: string }>; list_complete: boolean; cursor?: string }> {
    const now = Math.floor(Date.now() / 1000);
    const parts: string[] = ['SELECT key FROM kv_store WHERE (expires_at IS NULL OR expires_at > ?)'];
    const binds: (string | number)[] = [now];

    if (options?.prefix) {
      parts.push('AND key LIKE ?');
      binds.push(options.prefix.replace(/%/g, '\\%') + '%');
    }

    const limit = options?.limit ?? 1000;
    parts.push('ORDER BY key LIMIT ?');
    binds.push(limit + 1); // fetch one extra to detect if list is complete

    const result = await this.db
      .prepare(parts.join(' '))
      .bind(...binds)
      .all<{ key: string }>();

    const rows = result.results ?? [];
    const list_complete = rows.length <= limit;
    const keys = rows.slice(0, limit).map((r) => ({ name: r.key }));

    return { keys, list_complete };
  }
}
