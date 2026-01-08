# 🚀 Cloudflare Workers → Standalone 迁移状态

## ✅ 已完成

### 1. 代码清理
- ✅ 删除 Cloudflare Workers 依赖包
  - `@cloudflare/containers`
  - `agents`  
  - `better-sqlite3`
- ✅ 删除 Cloudflare 特定代码
  - `src/containers/` (Substreams Indexer)
  - `src/mcp/` (MCP Agent with Durable Objects)
- ✅ 移除代码引用
  - `server.ts` 中的 D1Agent 和 createIndexerRoutes

### 2. 数据库重命名
- ✅ COBO → PRIVY 完整重命名
  - 所有表名、字段名、函数名
  - 环境变量 (COBO_DATABASE_URL → PRIVY_DATABASE_URL)
  - 文件名 (cobo-schema.ts → privy-schema.ts)

### 3. Docker 配置
- ✅ Docker Compose 配置 (`docker-compose.standalone.yml`)
- ✅ Dockerfile 多阶段构建
- ✅ PostgreSQL 16 + Redis 7 容器
- ✅ 网络和volume配置
- ✅ 修复 Redis 密码参数错误

### 4. 本地运行验证
- ✅ Bun v1.3.5 安装
- ✅ 本地编译运行成功
  - 服务启动：http://localhost:3000
  - 健康检查通过：`{"status":"healthy","runtime":"bun"}`
  - PostgreSQL 连接成功
  - Redis 连接成功

### 5. 主数据库迁移
- ✅ mars_backend 数据库创建
- ✅ 运行 Drizzle 迁移 (3个文件)
- ✅ 创建了6张表：
  - mars_user_positions
  - mars_vault_deposits
  - mars_vault_rebalances
  - mars_vault_states
  - mars_vault_swaps
  - mars_vault_withdrawals

---

## ⏳ 进行中

### 6. Privy 数据库迁移 【当前任务】

**问题**：
- `src/database/privy-schema.ts` 使用 SQLite schema
- 迁移文件 (`drizzle/cobo/*.sql`) 为 D1/SQLite 格式
- PostgreSQL 不支持 `AUTOINCREMENT` 语法

**需要的操作**：
1. 转换 `privy-schema.ts` 从 SQLite → PostgreSQL
   ```typescript
   // Before: SQLite
   import { sqliteTable, integer } from "drizzle-orm/sqlite-core";
   id: integer("id").primaryKey({ autoIncrement: true })
   
   // After: PostgreSQL
   import { pgTable, serial } from "drizzle-orm/pg-core";
   id: serial("id").primaryKey()
   ```

2. 重新生成 Privy 数据库迁移
   ```bash
   bun drizzle-kit generate --config=drizzle.config.privy.ts
   ```

3. 执行迁移到 mars_privy 数据库
   ```bash
   cat drizzle/privy/*.sql | docker-compose -f docker-compose.standalone.yml exec -T postgres psql -U mars -d mars_privy
   ```

**影响的表** (9张)：
- privy_wallets
- privy_addresses
- user_deposit_addresses
- user_balances
- deposits
- withdrawals
- transaction_logs
- bridge_orders

---

## 📋 待处理

### 7. KV → Redis 迁移 【高优先级】

**影响范围**：52+ 处 `env.KV` 调用

#### 文件清单：

**A. tron-bridge-processor.ts** (12处)
```typescript
// KV 用途：两步桥接任务状态存储
await env.KV?.get('bridge-tasks:pending')
await env.KV?.put('bridge-tasks:pending', JSON.stringify(stillPending))
await env.KV?.get(`bridge-task:${taskId}`)
await env.KV?.put(`bridge-task:${taskId}`, JSON.stringify(taskData))
```
**迁移方案**：
- 使用 Redis Hash 存储任务详情
- 使用 Redis List 管理pending队列
- 设置24小时TTL

**B. transaction-tracker.ts** (8处)
```typescript
// KV 用途：交易状态追踪
await env.KV?.put(`tx:status:${chain}:${txHash}`, ...)
await env.KV?.get(`tx:status:${chain}:${txHash}`)
await env.KV?.list({ prefix, limit })
```
**迁移方案**：
- Redis Hash 存储交易状态
- Redis SCAN 替代 list()
- 设置适当 TTL

**C. tron-wallet.ts** (18处)
```typescript
// KV 用途：Trade Account → Wallet 映射
await c.env.KV?.get(`tron:wallet:trade-account:${tradeAccountId}`)
await c.env.KV?.put(`tron:wallet:address:${walletId}`, wallet.address)
await c.env.KV?.put(`tron:wallet:publicKey:${walletId}`, wallet.public_key)
await c.env.KV?.put(`tron:wallet:by-address:${wallet.address}`, tradeAccountId)
```
**迁移方案**：
- 考虑迁移到 PostgreSQL (privy_wallets/privy_addresses表)
- 或使用 Redis Hash 做缓存层
- 数据库为主，Redis为辅

**D. privy-routes.ts** (8处)
```typescript
// KV 用途：Solana Wallet 映射
await c.env.KV?.get(`solana:wallet:trade-account:${accountId}`)
await c.env.KV?.put(`solana:wallet:address:${wallet.id}`, wallet.address)
await c.env.KV?.put(`solana:wallet:by-address:${wallet.address}`, accountId)
```
**迁移方案**：
- 同上，优先使用 PostgreSQL
- Redis 做读缓存

**E. deposit-monitor.ts** (6处)
```typescript
// KV 用途：存款监控、余额变化追踪
await env.KV?.list({ prefix: walletPrefix, limit: 1000 })
await env.KV?.get(balanceKey)
await env.KV?.put(balanceKey, currentBalance)
await env.KV?.put(eventKey, JSON.stringify(depositRecord), { expirationTtl: 86400 * 7 })
```
**迁移方案**：
- 余额数据存入 user_balances 表
- 存款事件存入 deposits 表
- Redis 仅做缓存

---

### 8. 适配器完善

**需要实现的 KV 替代方案**：

创建 `src/adapters/kv.ts`：
```typescript
export interface KVAdapter {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(options: { prefix: string; limit?: number }): Promise<{ keys: Array<{ name: string }> }>;
}

// PostgreSQL 版本
export class PostgreSQLKVAdapter implements KVAdapter {
  // 实现...
}

// Redis 版本
export class RedisKVAdapter implements KVAdapter {
  // 实现...
}
```

---

## 🎯 下一步行动

### 立即执行（优先级1）：
1. ✅ 转换 `privy-schema.ts` 到 PostgreSQL
2. ✅ 重新生成 Privy 数据库迁移
3. ✅ 执行 Privy 数据库迁移

### 短期（优先级2）：
4. 实现 Redis/PostgreSQL KV 适配器
5. 迁移 tron-wallet.ts KV调用到数据库
6. 迁移 privy-routes.ts KV调用到数据库

### 中期（优先级3）：
7. 迁移 transaction-tracker.ts 到 Redis
8. 迁移 tron-bridge-processor.ts 到 Redis
9. 迁移 deposit-monitor.ts 到 PostgreSQL + Redis

### 验证（最终）：
10. 完整功能测试
11. Docker Compose 端到端测试
12. 性能压测

---

## 📊 迁移进度

- [x] 代码清理 (100%)
- [x] 数据库重命名 (100%)
- [x] Docker 配置 (100%)
- [x] 本地运行验证 (100%)
- [x] 主数据库迁移 (100%)
- [ ] Privy 数据库迁移 (0%)
- [ ] KV → Redis/PostgreSQL (0%)
- [ ] 适配器实现 (0%)
- [ ] 端到端测试 (0%)

**总体进度**: 50% ▓▓▓▓▓░░░░░

---

## 🐛 已知问题

1. ~~Redis 密码参数错误~~ ✅ 已修复
2. ~~Docker 缓存层包含已删除代码~~ ✅ 本地运行验证通过
3. Privy schema 仍为 SQLite 格式 ⏳ 进行中
4. 大量 KV 调用未迁移 ⏳ 待处理

---

## 💡 技术决策

### 数据持久化策略：
- **PostgreSQL**: 
  - 用户钱包映射 (privy_wallets, privy_addresses)
  - 充提记录 (deposits, withdrawals)
  - 用户余额 (user_balances)
  - 桥接订单 (bridge_orders)
  
- **Redis**:
  - 临时状态 (桥接任务队列)
  - 交易追踪 (tx status, 短期TTL)
  - 读缓存 (钱包映射的缓存层)
  - 会话数据

### KV 迁移原则：
1. 需要持久化的 → PostgreSQL
2. 临时/短期的 → Redis (带TTL)
3. 高频读的 → PostgreSQL + Redis缓存
4. 列表/扫描操作 → 优先PostgreSQL (Redis SCAN 为辅)

---

更新时间：2026-01-08 22:50
