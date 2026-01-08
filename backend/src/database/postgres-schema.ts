/**
 * PostgreSQL Database Schema using Drizzle ORM
 * Mars Protocol Tables - Substreams Real-time Event Indexing
 */

import {
  pgTable,
  text,
  timestamp,
  integer,
  decimal,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { relations } from 'drizzle-orm';

// Vault tables removed - no longer needed in this deployment

// Relations removed - no longer needed

// Type exports removed - no longer needed

// Historical data table removed - no longer needed

// ============================================================
// KV Store - Generic key-value storage for migrated Cloudflare KV data
// ============================================================

/**
 * KV Store Table - Generic key-value storage
 * Used for migrating Cloudflare Workers KV to PostgreSQL
 * Supports TTL and metadata for flexible data storage
 */
export const kvStore = pgTable('kv_store', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  expiresAt: timestamp('expires_at'),
  metadata: text('metadata'), // JSON string
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (table) => ({
  prefixIdx: index('idx_kv_prefix').on(table.key),
  expiresIdx: index('idx_kv_expires').on(table.expiresAt),
}));

export type KVStore = typeof kvStore.$inferSelect;
export type NewKVStore = typeof kvStore.$inferInsert;
