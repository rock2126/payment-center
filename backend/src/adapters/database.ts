/**
 * Database Adapter
 * 
 * 封装 PostgreSQL 连接，提供统一的数据库接口
 * 替代 Cloudflare D1Database
 */

import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import * as schema from '../database/schema'

export interface DatabaseAdapter {
  query: ReturnType<typeof drizzle>
  raw: postgres.Sql
  close: () => Promise<void>
}

/**
 * 创建数据库适配器
 * @param connectionString PostgreSQL 连接字符串
 * @returns DatabaseAdapter 实例
 */
export function createDatabaseAdapter(connectionString: string): DatabaseAdapter {
  // 创建 postgres 客户端
  const client = postgres(connectionString, {
    max: 10, // 最大连接数
    idle_timeout: 20,
    connect_timeout: 10,
  })

  // 创建 Drizzle ORM 实例
  const db = drizzle(client, { schema })

  return {
    query: db,
    raw: client,
    close: async () => {
      await client.end()
    }
  }
}

/**
 * 创建 Privy 数据库适配器（独立的数据库，用于 Privy 钱包操作）
 */
export function createPrivyDatabaseAdapter(connectionString: string): DatabaseAdapter {
  return createDatabaseAdapter(connectionString)
}
