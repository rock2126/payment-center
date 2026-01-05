# Cobo WaaS 2.0 出入金集成设计文档

**项目**: Mullet  
**版本**: v1.0  
**日期**: 2025-12-13  
**作者**: Technical Team

---

## 📋 目录

1. [需求分析](#需求分析)
2. [技术架构](#技术架构)
3. [系统设计](#系统设计)
4. [API设计](#api设计)
5. [数据库设计](#数据库设计)
6. [业务流程](#业务流程)
7. [安全方案](#安全方案)
8. [部署方案](#部署方案)
9. [风险评估](#风险评估)

---

## 🎯 需求分析

### 业务需求

1. **充币（Deposit）**
   - 用户可以从外部钱包充值USDC到平台
   - 支持多链：Ethereum、Solana、TRON
   - 实时监控充币状态
   - 自动入账到用户余额

2. **提币（Withdrawal）**
   - 用户可以提现USDC到外部钱包
   - 支持多链路由选择
   - 自动风控审核
   - 异步处理，状态通知

3. **余额管理**
   - 实时查询可用余额
   - 区分链上余额和可用余额
   - 锁定金额管理（Pending提现）

### 技术需求

1. **高可用性**: 99.9%+ 可用性
2. **低延迟**: API响应 < 500ms
3. **安全性**: 私钥安全、交易审核、风控
4. **可扩展性**: 支持新增链和代币
5. **可观测性**: 完整的日志和监控

---

## 🏗️ 技术架构

### Cobo MPC钱包架构

```
┌─────────────────────────────────────────────────────────────┐
│                    Mullet Frontend                          │
│  (React + Privy + usePrivyInfo)                            │
└────────────┬────────────────────────────────────────────────┘
             │ HTTPS
             ▼
┌─────────────────────────────────────────────────────────────┐
│           Cloudflare Workers (Hono)                         │
│  ┌─────────────────────────────────────────────────────┐   │
│  │  Cobo Service Layer                                 │   │
│  │  - CoboClient (Auth + API)                          │   │
│  │  - WalletService (Create/List/Balance)              │   │
│  │  - TransactionService (Deposit/Withdraw)            │   │
│  │  - WebhookHandler (Real-time notifications)        │   │
│  └─────────────────────────────────────────────────────┘   │
│                                                              │
│  ┌─────────────────────────────────────────────────────┐   │
│  │  Business Logic                                      │   │
│  │  - User Balance Management                          │   │
│  │  - Transaction History                              │   │
│  │  - Risk Control                                     │   │
│  └─────────────────────────────────────────────────────┘   │
│                                                              │
│  Storage: D1 (SQLite) + KV Cache                           │
└────────────┬────────────────────────────────────────────────┘
             │ WaaS API + Webhook
             ▼
┌─────────────────────────────────────────────────────────────┐
│                 Cobo WaaS 2.0 Platform                      │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐     │
│  │  MPC Vault   │  │  Wallets     │  │  Addresses   │     │
│  │              │  │              │  │              │     │
│  │ - Main Key   │  │ - Wallet 1   │  │ - ETH addr   │     │
│  │ - Sign Key   │  │ - Wallet 2   │  │ - SOL addr   │     │
│  │ - Recovery   │  │ - Wallet 3   │  │ - TRON addr  │     │
│  └──────────────┘  └──────────────┘  └──────────────┘     │
│                                                              │
│  TSS Node (Signing):                                        │
│  - Cobo (Private Key Share 1)                              │
│  - Your Team (Private Key Share 2) via Cobo Guard         │
└─────────────────────────────────────────────────────────────┘
```

### 私钥分片架构

```
Main Group (主控私钥):
  - Cobo TSS Node (1/2)
  - Your Mobile Signer (1/2) - Cobo Guard iOS App
  - Threshold: 2/2 (Both required for signing)

Signing Group (签名私钥) - Optional:
  - Cobo TSS Node (1/2)
  - Your Server Signer (1/2) - Self-hosted TSS Node
  - Threshold: 2/2

Recovery Group (恢复私钥) - Recommended:
  - Offline backup for disaster recovery
```

### 服务端签名人（TSS Node）架构

服务端签名人是一个服务器节点，使用门限签名方案（TSS）自动化交易签名，无需人工干预。这可以大幅提升交易处理效率，特别适合高频交易场景。

#### TSS Node 核心组件

```
┌─────────────────────────────────────────────────────────────┐
│                    TSS Node (服务端签名人)                   │
│  ┌──────────────────────────────────────────────────────┐  │
│  │  1. TSS逻辑层                                         │  │
│  │     - 私钥分片生成                                    │  │
│  │     - 交易/消息签名                                   │  │
│  │     - 密钥重新共享                                    │  │
│  └──────────────────────────────────────────────────────┘  │
│                                                              │
│  ┌──────────────────────────────────────────────────────┐  │
│  │  2. Secrets.db (加密存储)                            │  │
│  │     - 私钥分片                                        │  │
│  │     - 回调私钥                                        │  │
│  └──────────────────────────────────────────────────────┘  │
│                                                              │
│  ┌──────────────────────────────────────────────────────┐  │
│  │  3. 嵌入式风控模块                                    │  │
│  │     - 本地风控规则                                    │  │
│  │     - 快速拒绝/批准                                   │  │
│  └──────────────────────────────────────────────────────┘  │
│                                                              │
│  ┌──────────────────────────────────────────────────────┐  │
│  │  4. 回调风控模块                                      │  │
│  │     - 发送请求到Callback服务器                        │  │
│  │     - JWT认证                                         │  │
│  │     - 根据响应决策                                    │  │
│  └──────────────────────────────────────────────────────┘  │
│                                                              │
│  ┌──────────────────────────────────────────────────────┐  │
│  │  5. 配置管理                                          │  │
│  │     - 风控规则                                        │  │
│  │     - Callback服务器配置                              │  │
│  │     - 系统环境配置                                    │  │
│  └──────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
                          │
                          ↓
            ┌─────────────────────────────┐
            │  TSS Node Callback 服务器   │
            │  - 自定义风控规则           │
            │  - JWT签名验证              │
            │  - 实时批准/拒绝            │
            └─────────────────────────────┘
```

#### 两种风控机制

**1. 嵌入式风控（本地规则）**
- 在TSS Node内部直接执行
- 快速响应，无网络延迟
- 适合简单规则（如金额阈值）

**2. 回调风控（远程服务器）**
- 调用外部Callback服务器
- 支持复杂业务逻辑
- 可集成外部数据源

**风控决策逻辑**:
```
任务请求 → 嵌入式风控检查 → 回调风控检查 → 最终决策

如果任一环节拒绝 → 整个操作被拒绝
只有全部批准 → 操作继续执行
```

#### Mullet使用场景建议

**当前阶段（MVP）**: 使用Cobo Guard（移动端签名）
- ✅ 快速上线，无需部署TSS Node
- ✅ 移动端审批，安全可控
- ❌ 需要人工操作，无法自动化

**未来优化（高频交易）**: 部署自托管TSS Node
- ✅ 完全自动化签名
- ✅ 支持高频交易（>1000笔/天）
- ✅ 自定义风控规则
- ❌ 需要服务器部署和维护

**TSS Node部署参考**:
```bash
# 1. 下载TSS Node包
# 参考: https://www.cobo.com/developers/v2_cn/guides/mpc-wallets/server-co-signer/tss-node-deployment

# 2. 配置Callback服务器（可选）
# GitHub模板: https://github.com/CoboGlobal/cobo-mpc-callback-server-v2-template

# 3. 配置风控规则
# - 嵌入式规则: 单笔 < 1000 USDC自动批准
# - 回调规则: 调用Mullet风控API验证

# 4. 启动TSS Node
./tss-node --config config.yaml

# 5. 在Cobo Portal绑定TSS Node
# Portal → MPC钱包 → 添加签名私钥组 → 服务端签名人
```

---

## 🎨 系统设计

### 1. Wallet管理策略

#### 方案A: 单钱包多链 (推荐)
```
Organization
  └── Vault "Mullet-Production"
      └── Wallet "Mullet-Main"
          ├── ETH Address: 0x1234...
          ├── SOL Address: 5678...
          └── TRON Address: T1234...
```

**优点**:
- 简化管理
- 统一余额视图
- 降低Gas成本

**缺点**:
- 单点风险（可通过Vault级别风控缓解）

#### 方案B: 多钱包分链
```
Organization
  └── Vault "Mullet-Production"
      ├── Wallet "Mullet-ETH"
      ├── Wallet "Mullet-SOL"
      └── Wallet "Mullet-TRON"
```

**优点**:
- 风险隔离
- 独立风控策略

**缺点**:
- 管理复杂
- 需要跨钱包转账

**最终选择**: **方案A** - 单钱包多链，通过Cobo Portal配置Vault级别风控

---

### 2. 地址分配策略

#### 方案A: 统一充币地址
```
所有用户充币 → 同一个链的同一个地址
ETH: 0xAAAA...
SOL: 5555...
```

**优点**:
- 简化管理
- 降低链上成本
- 无需地址池

**缺点**:
- 需要memo/txid关联用户

#### 方案B: 用户独立地址(推荐)
```
User A:
  ETH: 0x1111...
  SOL: 2222...

User B:
  ETH: 0x3333...
  SOL: 4444...
```

**优点**:
- 用户隔离
- 易于追踪

**缺点**:
- 地址池管理复杂
- HD钱包派生成本

**最终选择**: **方案B** - 独立充币地址, 隔离和追踪

---

### 3. 充币流程设计（用户独立地址方案）

```mermaid
sequenceDiagram
    participant User
    participant Frontend
    participant Backend
    participant Cobo
    participant Blockchain

    User->>Frontend: 请求充币地址
    Frontend->>Backend: GET /api/deposit/address?chain=ETH&userId=xxx
    Backend->>Backend: 查询用户专属地址
    
    alt 地址不存在
        Backend->>Cobo: API: createAddresses()
        Cobo-->>Backend: 返回新地址
        Backend->>Backend: 保存用户地址映射
    end
    
    Backend-->>Frontend: 返回用户专属地址
    Frontend-->>User: 显示地址和二维码

    User->>Blockchain: 发起转账到专属地址
    Blockchain->>Cobo: 检测到交易
    Cobo->>Backend: Webhook: transaction.created
    Backend->>Backend: 通过to_address查询userId
    Backend->>Backend: 更新交易状态: Pending

    Blockchain->>Blockchain: 区块确认中...
    Cobo->>Backend: Webhook: transaction.updated (Confirming)
    Backend->>Backend: 更新交易状态

    Blockchain->>Cobo: 达到确认数
    Cobo->>Backend: Webhook: transaction.succeeded
    Backend->>Backend: 增加用户余额
    Backend->>Frontend: WebSocket推送
    Frontend-->>User: 显示充值成功
```

---

### 4. 提币流程设计

```mermaid
sequenceDiagram
    participant User
    participant Frontend
    participant Backend
    participant Cobo
    participant CoboGuard
    participant Blockchain

    User->>Frontend: 发起提币申请
    Frontend->>Backend: POST /api/withdraw {amount, toAddress, chain}
    Backend->>Backend: 1. 验证余额
    Backend->>Backend: 2. 锁定金额
    Backend->>Backend: 3. 风控检查
    
    Backend->>Cobo: API: transferToken()
    Cobo-->>Backend: {transaction_id, status: Submitted}
    Backend->>Backend: 保存交易记录
    Backend-->>Frontend: {withdrawId, status: Pending}

    Cobo->>Backend: Callback: 二次确认请求
    Backend->>Backend: 验证交易合法性
    Backend-->>Cobo: Response: "ok"

    Cobo->>CoboGuard: 发送签名请求
    CoboGuard->>CoboGuard: 管理员批准
    CoboGuard-->>Cobo: 签名完成

    Cobo->>Blockchain: 广播交易
    Cobo->>Backend: Webhook: transaction.succeeded
    Backend->>Backend: 更新状态 + 解锁/扣除余额
    Backend->>Frontend: WebSocket推送
    Frontend-->>User: 提现成功
```

---

### 5. 地址管理策略（用户独立地址）

#### 地址创建流程
```typescript
// 当用户首次请求充值地址时触发
async function getOrCreateDepositAddress(userId: string, chainId: string) {
  // 1. 查询是否已存在
  let address = await db.query(
    'SELECT * FROM user_deposit_addresses WHERE user_id = ? AND chain_id = ?',
    [userId, chainId]
  );
  
  if (address) {
    return address; // 返回已有地址
  }
  
  // 2. 通过Cobo API创建新地址
  const response = await coboClient.wallets.createAddresses({
    wallet_id: WALLET_ID,
    chain_id: chainId,
    count: 1,
    encoding: getAddressEncoding(chainId) // ETH: ENCODING_EIP55
  });
  
  // 3. 保存地址映射
  await db.insert('user_deposit_addresses', {
    user_id: userId,
    chain_id: chainId,
    address: response.addresses[0],
    wallet_id: WALLET_ID,
    address_index: response.start_index,
    created_at: Date.now()
  });
  
  return response.addresses[0];
}
```

#### 地址查询优化
```typescript
// 通过地址反查用户ID（处理Webhook时）
async function getUserByDepositAddress(address: string): Promise<string | null> {
  const mapping = await db.query(
    'SELECT user_id FROM user_deposit_addresses WHERE address = ?',
    [address]
  );
  
  return mapping?.user_id || null;
}
```

#### 地址池管理
- **按需创建**: 不预先生成地址池，用户请求时实时创建
- **缓存策略**: 创建后永久保存，用户后续请求直接返回
- **容量规划**: HD钱包支持 2^31 个地址派生，理论支持20亿+用户
- **监控告警**: 单钱包地址数 > 100万时触发扩容提醒

---

## 🔌 API设计

### 充值相关API

#### 1. 获取充值地址（用户独立地址）
```http
GET /api/v1/deposit/address
Query Params:
  - chain: string (ETH | SOL | TRON)
  - userId: string (必需)

Response:
{
  "success": true,
  "data": {
    "address": "0x1234...",           // 用户专属地址
    "chain": "ETH",
    "userId": "user_123",             // 地址归属用户
    "isNew": false,                   // 是否新创建的地址
    "qrCode": "data:image/png;base64,..."
  }
}

说明:
- 每个用户在每条链上有唯一的充值地址
- 首次请求时自动通过Cobo API创建地址
- 后续请求返回已存在的地址
- 无需memo字段，通过地址直接关联用户
```

#### 2. 查询充值记录
```http
GET /api/v1/deposit/history
Query Params:
  - userId: string
  - status?: Pending | Completed | Failed
  - limit?: number
  - offset?: number

Response:
{
  "success": true,
  "data": {
    "deposits": [
      {
        "depositId": "dep_123",
        "transactionId": "cobo_tx_456",
        "chain": "ETH",
        "tokenId": "ETH_USDC",
        "amount": "100.00",
        "fromAddress": "0xabc...",
        "toAddress": "0x123...",
        "txHash": "0xdef...",
        "status": "Completed",
        "confirmations": 12,
        "requiredConfirmations": 12,
        "createdAt": "2025-12-13T10:00:00Z",
        "completedAt": "2025-12-13T10:05:00Z"
      }
    ],
    "total": 50,
    "limit": 10,
    "offset": 0
  }
}
```

### 提现相关API

#### 3. 发起提现
```http
POST /api/v1/withdraw
Body:
{
  "userId": "user_123",
  "chain": "ETH",
  "tokenId": "ETH_USDC",
  "toAddress": "0xabc...",
  "amount": "50.00",
  "memo": "Optional memo for destination"
}

Response:
{
  "success": true,
  "data": {
    "withdrawId": "wd_789",
    "transactionId": "cobo_tx_999",
    "status": "Pending",
    "estimatedFee": "2.50",
    "estimatedArrival": "2025-12-13T10:15:00Z"
  }
}
```

#### 4. 查询提现记录
```http
GET /api/v1/withdraw/history
Query Params:
  - userId: string
  - status?: Pending | Processing | Completed | Failed
  - limit?: number
  - offset?: number

Response:
{
  "success": true,
  "data": {
    "withdrawals": [
      {
        "withdrawId": "wd_789",
        "transactionId": "cobo_tx_999",
        "chain": "SOL",
        "tokenId": "SOL_USDC",
        "amount": "50.00",
        "fee": "2.50",
        "toAddress": "5678...",
        "txHash": "abc123...",
        "status": "Completed",
        "createdAt": "2025-12-13T10:00:00Z",
        "completedAt": "2025-12-13T10:10:00Z"
      }
    ],
    "total": 30,
    "limit": 10,
    "offset": 0
  }
}
```

### 余额相关API

#### 5. 查询用户余额
```http
GET /api/v1/balance
Query Params:
  - userId: string
  - tokenIds?: ETH_USDC,SOL_USDC,TRON_USDC

Response:
{
  "success": true,
  "data": {
    "balances": [
      {
        "tokenId": "ETH_USDC",
        "chain": "ETH",
        "symbol": "USDC",
        "balance": "1000.00",           // 总余额
        "availableBalance": "950.00",   // 可用余额
        "frozenBalance": "50.00"        // 冻结金额(Pending提现)
      },
      {
        "tokenId": "SOL_USDC",
        "chain": "SOL",
        "symbol": "USDC",
        "balance": "500.00",
        "availableBalance": "500.00",
        "frozenBalance": "0.00"
      }
    ],
    "totalUSD": "1450.00"
  }
}
```

### Webhook回调API

#### 6. Cobo Webhook接收
```http
POST /api/v1/webhooks/cobo
Headers:
  - BIZ-TIMESTAMP: 1702456789000
  - BIZ-RESP-SIGNATURE: <signature>

Body:
{
  "event_type": "wallets.transaction.succeeded",
  "event_id": "evt_123",
  "created_timestamp": 1702456789000,
  "data": {
    "transaction_id": "tx_456",
    "wallet_id": "wallet_main",
    "transaction_type": "Deposit",
    "status": "Completed",
    "token_id": "ETH_USDC",
    "amount": "100.00",
    "source_address": "0xabc...",
    "destination_address": "0x123...",
    "tx_hash": "0xdef..."
  }
}

Response:
{
  "success": true,
  "message": "Webhook processed"
}
```

#### 7. Cobo Callback确认
```http
POST /api/v1/callbacks/cobo
Headers:
  - BIZ-TIMESTAMP: 1702456789000
  - BIZ-RESP-SIGNATURE: <signature>

Body:
{
  "callback_type": "transaction.withdraw",
  "transaction_id": "tx_789",
  "wallet_id": "wallet_main",
  "amount": "50.00",
  "to_address": "0xabc..."
}

Response:
"ok"  // 批准交易
或
{
  "error": "Insufficient balance"  // 拒绝交易
}
```

---

## 💾 数据库设计

### D1 (SQLite) Schema

#### 表1: cobo_wallets
```sql
CREATE TABLE cobo_wallets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wallet_id TEXT UNIQUE NOT NULL,           -- Cobo wallet ID
  vault_id TEXT NOT NULL,                   -- Cobo vault ID
  wallet_name TEXT NOT NULL,
  wallet_type TEXT DEFAULT 'MPC',
  wallet_subtype TEXT DEFAULT 'Org-Controlled',
  status TEXT DEFAULT 'active',             -- active, inactive
  created_at INTEGER NOT NULL,              -- Unix timestamp (ms)
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_wallet_id ON cobo_wallets(wallet_id);
```

#### 表2: cobo_addresses
```sql
CREATE TABLE cobo_addresses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  wallet_id TEXT NOT NULL,                  -- Foreign key to cobo_wallets
  chain_id TEXT NOT NULL,                   -- ETH, SOL, TRON
  address TEXT NOT NULL,
  address_encoding TEXT,                    -- Cobo address encoding
  address_type TEXT DEFAULT 'deposit',      -- deposit, withdrawal
  is_default BOOLEAN DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  
  UNIQUE(chain_id, address)
);

CREATE INDEX idx_wallet_chain ON cobo_addresses(wallet_id, chain_id);
CREATE INDEX idx_address ON cobo_addresses(address);
```

#### 表3: user_deposit_addresses (用户充值地址映射)
```sql
CREATE TABLE user_deposit_addresses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,                    -- Privy user ID
  chain_id TEXT NOT NULL,                   -- ETH, SOL, TRON
  address TEXT NOT NULL,                    -- 用户专属充值地址
  wallet_id TEXT NOT NULL,                  -- Foreign key to cobo_wallets
  address_index INTEGER,                    -- HD钱包派生索引
  status TEXT DEFAULT 'active',             -- active, inactive
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  
  UNIQUE(user_id, chain_id),                -- 每个用户每条链唯一地址
  UNIQUE(chain_id, address)                 -- 地址全局唯一
);

CREATE INDEX idx_user_chain ON user_deposit_addresses(user_id, chain_id);
CREATE INDEX idx_deposit_address ON user_deposit_addresses(address);
CREATE INDEX idx_wallet_addresses ON user_deposit_addresses(wallet_id);
```

#### 表4: user_balances
```sql
CREATE TABLE user_balances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,                    -- Privy user ID
  token_id TEXT NOT NULL,                   -- ETH_USDC, SOL_USDC
  chain_id TEXT NOT NULL,
  balance TEXT NOT NULL DEFAULT '0',        -- Decimal stored as string
  frozen_balance TEXT NOT NULL DEFAULT '0', -- Pending withdrawals
  available_balance TEXT GENERATED ALWAYS AS (
    CAST(balance AS REAL) - CAST(frozen_balance AS REAL)
  ) STORED,
  last_updated INTEGER NOT NULL,
  
  UNIQUE(user_id, token_id)
);

CREATE INDEX idx_user_balances ON user_balances(user_id);
CREATE INDEX idx_token_balances ON user_balances(token_id);
```

#### 表5: deposits
```sql
CREATE TABLE deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  deposit_id TEXT UNIQUE NOT NULL,          -- Internal ID
  transaction_id TEXT UNIQUE,               -- Cobo transaction ID
  user_id TEXT NOT NULL,                    -- 通过to_address查询得到
  wallet_id TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  token_id TEXT NOT NULL,
  from_address TEXT NOT NULL,
  to_address TEXT NOT NULL,                 -- 用户专属地址
  amount TEXT NOT NULL,
  tx_hash TEXT,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending, confirming, completed, failed
  confirmations INTEGER DEFAULT 0,
  required_confirmations INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX idx_deposit_user ON deposits(user_id);
CREATE INDEX idx_deposit_to_addr ON deposits(to_address);  -- 通过地址查询用户
CREATE INDEX idx_deposit_tx ON deposits(transaction_id);
CREATE INDEX idx_deposit_status ON deposits(status);
CREATE INDEX idx_deposit_created ON deposits(created_at DESC);
```

#### 表6: withdrawals
```sql
CREATE TABLE withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  withdraw_id TEXT UNIQUE NOT NULL,
  transaction_id TEXT UNIQUE,               -- Cobo transaction ID
  user_id TEXT NOT NULL,
  wallet_id TEXT NOT NULL,
  chain_id TEXT NOT NULL,
  token_id TEXT NOT NULL,
  from_address TEXT NOT NULL,
  to_address TEXT NOT NULL,
  amount TEXT NOT NULL,
  fee TEXT,
  tx_hash TEXT,
  memo TEXT,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending, submitted, processing, completed, failed
  risk_status TEXT,                         -- approved, rejected, manual_review
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  submitted_at INTEGER,                     -- 提交到Cobo的时间
  completed_at INTEGER,
  
  -- 审核相关
  approved_by TEXT,
  approved_at INTEGER,
  rejection_reason TEXT
);

CREATE INDEX idx_withdrawal_user ON withdrawals(user_id);
CREATE INDEX idx_withdrawal_tx ON withdrawals(transaction_id);
CREATE INDEX idx_withdrawal_status ON withdrawals(status);
CREATE INDEX idx_withdrawal_created ON withdrawals(created_at DESC);
```

#### 表7: transaction_logs
```sql
CREATE TABLE transaction_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id TEXT NOT NULL,             -- Cobo transaction ID
  event_type TEXT NOT NULL,                 -- webhook event type
  event_id TEXT,                            -- Cobo event ID
  payload TEXT NOT NULL,                    -- JSON payload
  processed BOOLEAN DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_tx_logs ON transaction_logs(transaction_id);
CREATE INDEX idx_event_type ON transaction_logs(event_type);
```

---

## 🔐 安全方案

### 1. API密钥管理

```typescript
// Environment Variables (wrangler.toml)
[vars]
COBO_API_KEY = "989e880cee9356c9b662341cc05825455ef902a5f52303c609b5e8e6fa977c1b"
NODE_ENV = "production"
COBO_DEFAULT_VAULT_ID = "2136f674-39ed-4e03-82b1-e6f5ac1b1769"  // vault_user
COBO_WALLET_ID = "4887566c-3311-46a3-9dc7-16183e72d4f5"  // wallet_jong

// Secrets (use: wrangler secret put)
COBO_API_SECRET = "af5d5f914507e05b5d2ee79a21a0eb1fab4345ad4ec095e0da2e0ef84dc55aa6"
```

**注意事项**:
- ✅ API Secret **必须**使用`wrangler secret`存储
- ✅ 已使用生产环境配置
- ✅ 定期轮换密钥（每90天）
- ❌ 禁止将密钥提交到Git

**可用钱包清单**:

| 钱包名称 | Wallet ID | Vault | Vault ID | 用途建议 |
|---------|-----------|-------|----------|---------|
| wallet_ld | `a33483d9-8a50-4845-a847-e03db881662b` | vault_mullet | `337ba2a7-f245-41ef-826d-e07b4f15195f` | **主钱包**（充提） |
| wallet_gov | `59bac893-73b4-401c-9204-b0c5b784b402` | vault_mullet | `337ba2a7-f245-41ef-826d-e07b4f15195f` | 备用/治理 |
| wallet_jong | `4887566c-3311-46a3-9dc7-16183e72d4f5` | vault_user | `2136f674-39ed-4e03-82b1-e6f5ac1b1769` | 测试/个人 |
| wallet_yingwen | `8456aeb1-51f1-4582-9f4d-7213f7818203` | vault_user | `2136f674-39ed-4e03-82b1-e6f5ac1b1769` | 测试/个人 |
| wallet_nada | `9b3950db-184c-4285-b845-4feef738036c` | vault_user | `2136f674-39ed-4e03-82b1-e6f5ac1b1769` | 测试/个人 |

**说明**:
- 使用 **wallet_ld** 作为生产环境主钱包
- vault_mullet 下的2个钱包共享同一个Vault风控策略
- vault_user 下的3个钱包可用于测试或团队成员独立使用

---

### 2. Webhook签名验证

```typescript
// 验证Cobo Webhook签名
function verifyCoboWebhook(
  timestamp: string,
  signature: string,
  payload: string,
  apiSecret: string
): boolean {
  const content = `${timestamp}|${payload}`;
  const hash = crypto
    .createHmac('sha256', apiSecret)
    .update(content)
    .digest('hex');
  
  return hash === signature;
}
```

---

### 3. 风控策略

#### 充值风控
- ✅ 最小充值金额限制（如10 USDC）
- ✅ 单笔充值金额上限（如10,000 USDC）
- ✅ 黑名单地址过滤（from_address检查）
- ✅ 链上交易确认数要求（ETH: 12, SOL: 32, TRON: 19）
- ✅ 地址归属验证（to_address必须属于某个已注册用户）
- ✅ 重复充值检测（同一tx_hash只处理一次）

#### 提现风控
- ✅ 单笔提现限额（如1,000 USDC）
- ✅ 日提现总额限制（如10,000 USDC）
- ✅ 白名单地址机制
- ✅ 大额提现人工审核（>5,000 USDC需Cobo Guard批准）
- ✅ 提现频率限制（每小时最多3笔）
- ✅ 余额验证（可用余额检查）

#### 地址管理风控
- ✅ 地址创建限流（每用户每小时最多创建3个地址）
- ✅ 地址池监控（预警地址使用率 > 80%）
- ✅ 异常地址检测（充值来源地址黑名单）

#### Cobo Portal风控配置
```
交易策略规则示例:
1. 单笔提现 > 1000 USDC → 需要Approver批准
2. 目标地址不在白名单 → 需要Manager批准
3. 24小时内提现总额 > 10000 USDC → 自动拒绝
```

---

### 4. 幂等性保证

```typescript
// 使用request_id确保幂等性
const requestId = `withdraw-${userId}-${Date.now()}-${randomUUID()}`;

await coboClient.transactions.transferToken({
  request_id: requestId,  // Cobo会缓存此ID，重复请求返回相同结果
  // ... other params
});
```

---

## 🚀 部署方案

### 1. Cobo Portal配置步骤

#### Step 1: 创建账户并设置Cobo Guard
1. 访问 [Cobo Portal Dev](https://portal.dev.cobo.com) （测试）
2. 使用激活链接创建账户
3. iOS设备安装**Cobo Guard** App
4. 绑定Cobo Guard到账户

#### Step 2: 创建MPC Vault
1. Portal → MPC钱包 → 创建主控私钥
2. 配置私钥分片持有者:
   - **Cobo** (固定持有1/2)
   - **Your Mobile Signer** - 选择自己的Cobo Guard账户
3. Cobo Guard上生成私钥分片（约需1-2分钟）
4. **强烈建议**: 备份私钥分片到安全位置

#### Step 3: 创建钱包
1. Vault创建成功后，系统自动创建Default钱包
2. 可选：创建额外钱包用于隔离
   ```
   钱包名称: Mullet-Main
   启用自动代币归集: ❌ (暂不需要)
   ```

#### Step 4: 生成充值地址（按需通过API创建）
1. **不需要预先生成大量地址**
2. 地址创建策略：
   ```typescript
   // 当用户首次请求充值地址时通过API创建
   // Cobo API: POST /v2/wallets/{wallet_id}/addresses
   {
     "chain_id": "ETH",
     "count": 1,  // 每次为用户创建1个地址
     "encoding": "ENCODING_EIP55"  // ETH地址编码
   }
   ```
3. 地址缓存：
   - 保存到user_deposit_addresses表
   - 建立用户ID和地址的映射关系
   - 支持快速查询用户的专属充值地址

4. 地址管理：
   - 每个用户在每条链上只有一个充值地址
   - 首次请求时创建，后续直接返回已有地址
   - 定期检查地址池使用情况

#### Step 5: 配置风控策略
1. Portal → 团队 → 交易策略
2. 创建策略规则:
   ```yaml
   规则1 - 小额自动批准:
     条件: 单笔 ≤ 100 USDC
     动作: 自动批准
   
   规则2 - 中额人工审核:
     条件: 100 < 单笔 ≤ 1000 USDC
     动作: 需要Approver批准
   
   规则3 - 大额拒绝:
     条件: 单笔 > 1000 USDC
     动作: 自动拒绝 + 发送通知
   ```

#### Step 6: 注册API Key
1. Portal → 开发者 → API密钥 → 创建
2. 上传公钥: `576ba6940c373060c732b73d52097013810e476af1cd90f2bdcf05c3e5fc398d`
3. 选择角色: **Spender** (需要发起提现)
4. 配置权限范围:
   - Wallet Type: MPC
   - Vault: Mullet-Production
5. 保存API Key ID

---

### 2. Backend部署

#### Step 1: 安装依赖
```bash
cd /Users/jong-un/mullet-projects/backend
npm install cobo-waas2
```

#### Step 2: 配置环境变量
```bash
# 编辑 wrangler.toml
[vars]
COBO_API_KEY = "989e880cee9356c9b662341cc05825455ef902a5f52303c609b5e8e6fa977c1b"
COBO_ENV = "production"
COBO_DEFAULT_VAULT_ID = "2136f674-39ed-4e03-82b1-e6f5ac1b1769"  # vault_user
COBO_WALLET_ID = "4887566c-3311-46a3-9dc7-16183e72d4f5"  # wallet_jong

# 设置Secret
echo "af5d5f914507e05b5d2ee79a21a0eb1fab4345ad4ec095e0da2e0ef84dc55aa6" | \
  wrangler secret put COBO_API_SECRET
```

#### Step 3: 初始化数据库
```bash
# 生成migration
npm run generate:d1

# 应用migration
npm run migrate:d1:local  # 本地测试
npm run migrate:d1:prod   # 生产环境
```

#### Step 4: 配置Webhook Endpoint
1. 部署Worker获取URL: `https://your-worker.workers.dev`
2. Cobo Portal → 开发者 → Webhook
3. 添加Endpoint: `https://your-worker.workers.dev/api/v1/webhooks/cobo`
4. 订阅事件:
   - `wallets.transaction.created`
   - `wallets.transaction.updated`
   - `wallets.transaction.succeeded`
   - `wallets.transaction.failed`

#### Step 5: 配置Callback Endpoint
1. Cobo Portal → 开发者 → Callback
2. 添加URL: `https://your-worker.workers.dev/api/v1/callbacks/cobo`
3. 用途: 提现二次确认

---

### 3. 测试流程

#### 充值测试（用户独立地址）
```bash
# 1. 获取用户专属充值地址（首次会自动创建）
curl "https://your-worker.workers.dev/api/v1/deposit/address?chain=ETH&userId=test_user"

# 返回示例:
# {
#   "success": true,
#   "data": {
#     "address": "0xABC123...",
#     "chain": "ETH",
#     "userId": "test_user",
#     "isNew": true
#   }
# }

# 2. 从测试水龙头获取测试币
# Sepolia Testnet Faucet: https://sepoliafaucet.com

# 3. 发送测试USDC到用户专属地址（无需memo）

# 4. 等待Webhook通知，查看余额
curl "https://your-worker.workers.dev/api/v1/balance?userId=test_user"

# 5. 验证地址归属
# 系统会通过to_address自动识别用户，无需手动关联
```

#### 提现测试
```bash
# 1. 发起提现
curl -X POST https://your-worker.workers.dev/api/v1/withdraw \
  -H "Content-Type: application/json" \
  -d '{
    "userId": "test_user",
    "chain": "ETH",
    "tokenId": "ETH_USDC",
    "toAddress": "0x...",
    "amount": "10.00"
  }'

# 2. Cobo Guard收到签名请求，批准

# 3. 查看交易状态
curl https://your-worker.workers.dev/api/v1/withdraw/history?userId=test_user
```

---

## ⚠️ 风险评估

### 技术风险

| 风险 | 影响 | 概率 | 缓解措施 |
|------|------|------|----------|
| 私钥泄露 | 高 | 低 | - MPC分片存储<br>- Cobo Guard物理隔离<br>- 定期轮换密钥 |
| Webhook丢失 | 中 | 中 | - 主动轮询备份<br>- 重试机制<br>- 告警监控 |
| 充值未入账 | 高 | 低 | - 地址映射验证<br>- 手动补录功能<br>- 用户申诉流程 |
| 地址耗尽 | 中 | 低 | - HD钱包支持海量派生<br>- 地址池监控<br>- 自动扩容机制 |
| 地址映射错误 | 高 | 极低 | - 数据库唯一约束<br>- 创建时双重验证<br>- 定期审计 |
| 重复提现 | 高 | 低 | - 幂等性保证(request_id)<br>- 数据库唯一约束<br>- 余额锁定机制 |
| Cobo服务中断 | 高 | 极低 | - 多环境部署<br>- 降级方案（只读模式）<br>- SLA保证 |

### 业务风险

| 风险 | 影响 | 缓解措施 |
|------|------|----------|
| Gas费波动 | 中 | - Fee Station预充值<br>- 动态费率调整<br>- 用户承担部分Gas |
| 跨链流动性 | 中 | - 多链余额监控<br>- 自动再平衡机制 |
| 地址管理成本 | 低 | - 按需创建地址<br>- 缓存复用机制<br>- 批量创建优化 |
| 监管合规 | 高 | - KYC集成<br>- 交易限额<br>- AML检查 |

---

## 📊 监控指标

### 关键指标

```yaml
充值监控:
  - 充值成功率: > 99%
  - 充值到账时间: ETH < 5min, SOL < 1min
  - 未确认充值数量: < 10笔
  - 地址创建成功率: > 99.9%
  - 活跃充值地址数: 实时统计

提现监控:
  - 提现成功率: > 98%
  - 提现处理时间: < 10min
  - Pending提现数量: < 5笔
  - Gas费用消耗: < $100/day

系统监控:
  - API响应时间: p99 < 500ms
  - Webhook处理延迟: < 10s
  - 数据库余额一致性: 100%
  - 地址映射准确率: 100%
```

### 告警规则

```yaml
Critical:
  - Webhook超过5分钟未处理
  - 提现卡住超过30分钟
  - 链上余额与数据库差异 > 1%
  - 地址创建失败率 > 1%

Warning:
  - 充值确认时间超过预期2倍
  - Gas费余额 < 阈值
  - API错误率 > 1%
  - 同一用户1小时内创建地址 > 3次
```

---

## 📝 项目计划（1周冲刺）

### Day 1-2: 核心基础设施
**目标**: 完成基础架构和核心API

- [x] Cobo账户配置
- [x] API密钥生成和注册
- [x] Vault和钱包创建
  - [x] vault_mullet (2个钱包): wallet_ld, wallet_gov
  - [x] vault_user (3个钱包): wallet_jong, wallet_yingwen, wallet_nada
  - [x] 共5个MPC钱包，全部Org-Controlled类型
- [ ] 数据库Schema设计和Migration
  - [ ] 创建D1数据库表（7张表）
  - [ ] 初始化索引和约束
  - [ ] 本地测试数据准备
- [ ] Cobo SDK集成
  - [ ] 安装 `cobo-waas2` SDK
  - [ ] 实现CoboClient认证层
  - [ ] 封装WalletService、TransactionService
- [ ] 核心API开发
  - [ ] GET /api/v1/deposit/address（地址创建和查询）
  - [ ] GET /api/v1/balance（余额查询）
  - [ ] POST /api/v1/withdraw（提现发起）
  - [ ] GET /api/v1/deposit/history（充值记录）
  - [ ] GET /api/v1/withdraw/history（提现记录）

### Day 3-4: Webhook和集成测试
**目标**: 完成实时通知和端到端测试

- [ ] Webhook处理
  - [ ] POST /api/v1/webhooks/cobo（接收Cobo通知）
  - [ ] 签名验证实现
  - [ ] 事件处理器（transaction.created/updated/succeeded/failed）
  - [ ] 余额自动更新逻辑
- [ ] Callback端点
  - [ ] POST /api/v1/callbacks/cobo（提现二次确认）
  - [ ] 风控规则实现
- [x] 前端集成
  - [x] 充值页面UI（地址展示、二维码）
  - [x] 提现页面UI（金额输入、地址验证）
  - [x] 余额展示组件
  - [x] WebSocket实时通知
- [ ] 测试网测试
  - [ ] Sepolia测试网充值测试
  - [ ] SOL Devnet充值测试
  - [ ] 提现流程完整测试
  - [ ] Webhook处理验证

### Day 5-6: 优化和增强
**目标**: 性能优化和高级功能

- [ ] 性能优化
  - [ ] API响应时间优化（目标 < 300ms）
  - [ ] 数据库查询索引优化
  - [ ] KV缓存层实现（地址缓存、余额缓存）
  - [ ] 并发处理优化
- [ ] 交易历史查询优化
  - [ ] 分页查询性能调优
  - [ ] 复合索引优化
  - [ ] 导出功能（CSV/Excel）
- [ ] Gas费优化
  - [ ] Fee Station配置和充值
  - [ ] 动态Gas价格获取
  - [ ] Gas费用监控面板
- [ ] 风控增强
  - [ ] 自动风控规则引擎
  - [ ] 黑名单/白名单管理
  - [ ] 异常交易告警
  - [ ] 大额提现多签审批（Cobo Guard）
- [ ] 管理后台Dashboard
  - [ ] 实时交易监控面板
  - [ ] 用户余额统计
  - [ ] 充提数据分析
  - [ ] 系统健康检查

### Day 7: 生产部署和上线
**目标**: 主网部署和全面监控

- [ ] 主网部署准备
  - [ ] 环境变量配置（生产环境）
  - [ ] API密钥轮换为主网密钥
  - [ ] 数据库Migration（生产D1）
  - [ ] Webhook URL注册（生产域名）
- [ ] 安全审计
  - [ ] API密钥安全检查
  - [ ] Webhook签名验证测试
  - [ ] 幂等性测试
  - [ ] SQL注入和XSS防护检查
- [ ] 压力测试
  - [ ] 并发API测试（1000 req/s）
  - [ ] Webhook处理能力测试
  - [ ] 数据库性能测试
  - [ ] Worker内存和CPU监控
- [ ] 监控和告警
  - [ ] Cloudflare Analytics配置
  - [ ] Sentry错误监控集成
  - [ ] 关键指标Dashboard
  - [ ] 告警规则配置（PagerDuty/钉钉）
  - [ ] 日志聚合和查询
- [ ] 灰度发布
  - [ ] 10% 用户流量测试
  - [ ] 监控指标验证
  - [ ] 100% 流量切换
  - [ ] 回滚预案准备

---

## 🚀 快速启动清单

### ✅ Day 1-2 实施状态（已完成 - 2025-12-13）

**数据库部署**
```bash
# 1. D1 数据库已创建
Database ID: 92a1d8b6-70d2-4a1b-a0fb-c130295c7498
Database Name: d1-cobo-database
Region: APAC

# 2. 数据库迁移已应用
Migration: 0000_curved_lightspeed.sql
Tables Created: 7 (cobo_wallets, cobo_addresses, user_deposit_addresses, 
                   user_balances, deposits, withdrawals, transaction_logs)
Status: ✅ Applied to both local and production
```

**密钥部署**
```bash
# Cloudflare Workers Secrets (已部署 - 使用 Ed25519 格式)
✅ COBO_API_KEY = 989e880cee9356c9b662341cc05825455ef902a5f52303c609b5e8e6fa977c1b
✅ COBO_API_SECRET = af5d5f914507e05b5d2ee79a21a0eb1fab4345ad4ec095e0da2e0ef84dc55aa6

# Local Development (.dev.vars 已配置)
COBO_API_KEY=989e880cee9356c9b662341cc05825455ef902a5f52303c609b5e8e6fa977c1b
COBO_API_SECRET=af5d5f914507e05b5d2ee79a21a0eb1fab4345ad4ec095e0da2e0ef84dc55aa6
COBO_ENV=production
COBO_DEFAULT_VAULT_ID=2136f674-39ed-4e03-82b1-e6f5ac1b1769
COBO_WALLET_ID=4887566c-3311-46a3-9dc7-16183e72d4f5

✅ 签名算法修复完成:
- 使用 Web Crypto API 进行双重 SHA256 哈希
- 使用 keyPair.secretKey (64 字节) 而不是手动拼接
- 签名时使用完整路径（包含 /v2 前缀）
```

**SDK 和代码实现**
```bash
# 1. 自定义 HTTP Client 实现（Workers 兼容）
Package: tweetnacl (Ed25519 签名)

# 2. 核心文件已创建并测试通过
✅ src/database/privy-schema.ts (7 tables schema)
✅ src/services/cobo/http-client.ts (自定义 HTTP Client, Ed25519 签名)
✅ src/services/cobo/wallet.service.ts (地址管理)
✅ src/services/cobo/transaction.service.ts (充提管理)
✅ src/api/privy.api.ts (API handlers)
✅ src/routes/privy-routes.ts (路由定义)

# 3. API 端点已实现并测试通过
✅ GET  /api/cobo/deposit/address - 获取充值地址（用户独立地址）
✅ GET  /api/cobo/balance - 查询用户余额
✅ POST /api/cobo/withdraw - 发起提现
✅ GET  /api/cobo/deposit/history - 充值历史
✅ GET  /api/cobo/withdraw/history - 提现历史
✅ POST /api/cobo/webhook - Cobo 回调处理

# 4. 已验证功能
✅ 充值地址创建成功（API 返回 200）
✅ 用户地址映射正确存储
✅ 地址复用机制正常工作
✅ Ed25519 签名算法正确实现
```

**测试环境配置**
```bash
# Vault: vault_user (生产环境)
Vault ID: 2136f674-39ed-4e03-82b1-e6f5ac1b1769

# Wallet: wallet_jong (已验证可用)
Wallet ID: 4887566c-3311-46a3-9dc7-16183e72d4f5

# 测试结果（2025-12-13）
✅ 充值地址创建成功
   - 首次请求: isNew=true, 成功创建地址
   - 重复请求: isNew=false, 返回缓存地址
✅ Cobo API 认证通过（200 OK）
✅ 数据库地址映射正常保存
```

### 立即开始（Day 1 上午）- 已完成 ✅
```bash
# 1. 安装依赖
cd /Users/jong-un/mullet-projects/backend
npm install cobo-waas2 @cobo/cobo-waas2

# 2. 配置环境变量
cat >> wrangler.toml << EOF
[vars]
COBO_API_KEY = "989e880cee9356c9b662341cc05825455ef902a5f52303c609b5e8e6fa977c1b"
COBO_ENV = "production"
COBO_DEFAULT_VAULT_ID = "2136f674-39ed-4e03-82b1-e6f5ac1b1769"
COBO_WALLET_ID = "4887566c-3311-46a3-9dc7-16183e72d4f5"
EOF

# 3. 设置Secret
echo "af5d5f914507e05b5d2ee79a21a0eb1fab4345ad4ec095e0da2e0ef84dc55aa6" | \
  wrangler secret put COBO_API_SECRET

# 4. 创建数据库Migration
npm run generate:d1

# 5. 应用Migration
npm run migrate:d1:local
```

### 关键里程碑检查点
- ✅ **Day 1-2 完成 (2025-12-13)**: 
  - 数据库创建和迁移完成
  - 自定义 HTTP Client 实现完成（Ed25519 签名）
  - 核心服务层实现完成（CoboHttpClient, WalletService, TransactionService）
  - 6个 API 端点实现并测试通过
  - 本地开发环境配置完成
  - **签名问题修复**: 使用 Web Crypto API + keyPair.secretKey
  - **充值地址创建验证通过**: 用户独立地址机制正常工作
  
- ✅ **Day 2 额外完成**: 
  - 修复 Ed25519 签名算法实现
  - 修复签名路径问题（需包含 /v2 前缀）
  - 验证 Cobo API 认证成功
  - 测试充值地址创建和缓存机制
  
- ✅ **Day 3 完成 (2025-12-13)**: 
  - Webhook签名验证实现（Ed25519）
  - Webhook事件处理器完成（4种事件类型）
  - API路由更新为 /api/v1/*
  - Webhook路由: /api/v1/webhooks/cobo 和 /api/v1/callbacks/cobo
  - 测试验证通过（签名验证正常工作）
  
- 🔄 **Day 3-4 进行中**: 前端充值页面集成对接
- ⏳ **Day 4 EOD**: 测试网充提完整流程打通，前端集成完成
- ⏳ **Day 6 EOD**: 所有优化完成，管理后台可用，压测通过
- ⏳ **Day 7 EOD**: 主网上线，监控正常，无Critical告警

---

## 🎯 下一步行动（Day 3）

### 1. Webhook 处理实现
```typescript
// 实现 Cobo Webhook 处理逻辑
// src/api/privy.api.ts

// 1. 签名验证
async handleWebhook(request: Request) {
  const timestamp = request.headers.get('BIZ-TIMESTAMP');
  const signature = request.headers.get('BIZ-RESP-SIGNATURE');
  const payload = await request.text();
  
  // 验证签名
  if (!this.verifyWebhookSignature(timestamp, signature, payload)) {
    throw new Error('Invalid webhook signature');
  }
  
  // 处理事件
  const event = JSON.parse(payload);
  await this.processWebhookEvent(event);
}

// 2. 事件处理
- transaction.created - 记录交易创建
- transaction.updated - 更新交易状态
- transaction.succeeded - 更新用户余额
- transaction.failed - 处理失败交易

# 测试 Webhook
curl -X POST http://localhost:8787/api/cobo/webhook \
  -H "BIZ-TIMESTAMP: $(date +%s)000" \
  -H "BIZ-RESP-SIGNATURE: xxx" \
  -d '{"event_type":"wallets.transaction.succeeded"}'
```

### 2. 前端集成对接
```typescript
// 前端调用示例

// 1. 获取充值地址
const getDepositAddress = async (chainId: string) => {
  const response = await fetch(
    `/api/cobo/deposit/address?userId=${userId}&chainId=${chainId}&walletId=${walletId}`
  );
  const data = await response.json();
  // { address: "0x...", chainId: "ETH", isNew: false }
};

// 2. 查询余额
const getBalance = async () => {
  const response = await fetch(`/api/cobo/balance?userId=${userId}`);
  const data = await response.json();
};

// 3. 发起提现
const withdraw = async (params) => {
  const response = await fetch('/api/cobo/withdraw', {
    method: 'POST',
    body: JSON.stringify(params)
  });
};
```

### 3. Cobo Portal 配置

#### 3.1 开启 Trading 权限（必须）

**自动归集功能需要 Trading API 权限，请按以下步骤配置：**

```
1. 登录 Cobo Portal: https://portal.cobo.com
2. 进入 [Developer] → [API Keys]
3. 找到您的 API Key → 点击 [Edit]
4. 在权限列表中勾选:
   ✅ Trading - Quote (交易报价)
   ✅ Trading - Trade (执行交易)
5. 保存配置
6. 验证权限是否生效:
   ```bash
   # 使用 Cobo CLI 测试
   cobo version  # 检查 CLI 版本
   cobo env      # 确认环境为 prod
   cobo auth     # 确认认证方式为 apikey
   ```

---

## 创建 MPC 组织控制钱包

### 前置条件

1. **创建 Vault**（在 Cobo Portal 手动创建）
   - 登录 [Cobo Portal](https://portal.cobo.com)
   - MPC Wallets → Vaults → Create Vault
   - 选择 "Organization-Controlled"
   - 完成 TSS 密钥生成流程

2. **获取 Vault ID**
   ```javascript
   const response = await client.wallets.listMpcVaults({
     vault_type: 'Org-Controlled'
   });
   console.log(response.data);
   ```

### API 调用

**端点**: `POST /v2/wallets`

**请求体**:
```json
{
  "name": "Mullet MPC Wallet",
  "wallet_type": "MPC",
  "wallet_subtype": "Org-Controlled",
  "vault_id": "your-vault-id-from-portal",
  "enable_auto_sweep": false
}
```

**示例代码**:
```javascript
const response = await client.wallets.createWallet({
  name: "Mullet MPC Wallet",
  wallet_type: "MPC",
  wallet_subtype: "Org-Controlled",
  vault_id: "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
  enable_auto_sweep: false
});

console.log('Created Wallet ID:', response.data.wallet_id);
```

### 钱包类型说明

**MPC Wallet Subtypes**:
- `Org-Controlled`: 组织控制钱包（适合平台充提）
  - 私钥由组织的 TSS 节点控制
  - 支持 API 自动化操作
  - 适合 WaaS 平台使用

- `User-Controlled`: 用户控制钱包（适合去中心化场景）
  - 私钥分片由用户设备持有
  - 需要用户授权每笔交易
  - 适合自托管钱包应用

**我们当前使用**:
- Wallet ID: `4887566c-3311-46a3-9dc7-16183e72d4f5`
- Type: MPC
- Subtype: Org-Controlled
- 用途: 用户充值地址池

**⚠️ 权限说明**：
- `Trading - Quote`: 获取代币兑换汇率（Swap 前必须调用）
- `Trading - Trade`: 执行代币兑换交易（自动归集核心功能）
- 没有这些权限会导致 `403 Forbidden` 错误

#### 3.2 Gas 费配置（自动资助）

**Cobo 钱包的 Gas 费处理机制**：
```
1. Cobo Portal 提供 Gas Station 功能
2. 在 [Wallets] → [Gas Station] 配置:
   - 启用自动充值
   - 设置最低余额阈值（如 0.01 ETH）
   - 设置自动充值金额（如 0.1 ETH）
3. 当钱包 Gas 不足时，Cobo 自动从主钱包补充
```

**手动检查 Gas 余额**：
```bash
# 检查 Ethereum Gas (ETH)
curl https://api.mulletfinance.xyz/api/v1/balance?userId=test&chainId=ETH&tokenId=ETH_ETH

# 检查 Solana Gas (SOL)
curl https://api.mulletfinance.xyz/api/v1/balance?userId=test&chainId=SOL&tokenId=SOL_SOL

# 检查 TRON Gas (TRX)
curl https://api.mulletfinance.xyz/api/v1/balance?userId=test&chainId=TRON&tokenId=TRON_TRX
```

**⚠️ 重要提示**：
- 每个充值地址都需要少量 Gas 才能执行 Swap 和转账
- 建议在 Cobo Portal 提前充值足够的 Gas 代币到主钱包
- 如果 Gas 不足，自动归集会失败（但不会丢失资金）

#### 3.3 Webhook 配置
```bash
# 1. 部署到生产环境
npm run deploy

# 2. 在 Cobo Portal 配置 Webhook
# URL: https://api.mulletfinance.xyz/api/v1/webhooks/cobo
# Events: 
#   - wallets.transaction.created
#   - wallets.transaction.updated  
#   - wallets.transaction.succeeded
#   - wallets.transaction.failed

# 3. IP 白名单配置
# 添加 Cloudflare Workers 出站 IP:
#   - IPv4: 0.0.0.0/0
#   - IPv6: ::/0
# 或者通过 /api/my-ip 查询具体 IP 后精确配置

# 4. 测试 Webhook
# 在 Cobo Portal 发送测试事件验证接收
```

### 4. 部署到生产环境
```bash
# 部署 Worker
npm run deploy

# 验证生产环境
curl https://your-worker.workers.dev/api/cobo/balance?userId=test&tokenId=ETH
```

---

## ⚡ 加速建议

### 并行开发策略
1. **后端 + 前端并行**: 
   - 后端先mock数据提供API
   - 前端基于API文档开发UI
   - 第3天联调对接

2. **测试驱动开发**:
   - 先写测试用例
   - 再实现功能
   - 保证代码质量

3. **复用现有代码**:
   - Privy用户认证已有
   - D1数据库配置已有
   - Hono路由框架已有

### 风险缓解
- **技术风险**: 提前准备Cobo SDK示例代码
- **时间风险**: 砍掉非核心功能（如跨链平衡）
- **质量风险**: 自动化测试覆盖率 > 80%

---

## 📝 每日站会议程

### 每日9:00 AM（15分钟）
1. 昨日完成情况
2. 今日工作计划
3. 阻塞问题讨论
4. 资源协调

### 关键决策点
- **Day 2**: 是否需要调整API设计？
- **Day 4**: 测试结果是否满意？是否需要延期？
- **Day 6**: 是否ready for生产部署？

---

## 📚 参考文档

1. **Cobo官方文档**
   - [WaaS 2.0 API Reference](https://www.cobo.com/developers/v2/api-references/overview/introduction)
   - [MPC钱包集成指南](https://www.cobo.com/developers/v2_cn/guides/mpc-wallets/get-started-ocw)
   - [Webhook和Callback](https://www.cobo.com/developers/v2_cn/guides/webhooks-callbacks/introduction)
   - [服务端签名人（TSS Node）](https://www.cobo.com/developers/v2_cn/guides/mpc-wallets/server-co-signer/tss-node-overview)
   - [TSS Node部署指南](https://www.cobo.com/developers/v2_cn/guides/mpc-wallets/server-co-signer/tss-node-deployment)
   - [风控机制配置](https://www.cobo.com/developers/v2_cn/guides/mpc-wallets/server-co-signer/risk-control-mechanisms)

2. **SDK Repository**
   - [cobo-waas2-js-sdk](https://github.com/CoboGlobal/cobo-waas2-js-sdk)
   - [Callback服务器模板](https://github.com/CoboGlobal/cobo-mpc-callback-server-v2-template)

3. **Portal Manuals**
   - [快速入门指南](https://manuals.cobo.com/cn/portal/quick-start-guide-mpc)
   - [提现流程](https://manuals.cobo.com/cn/portal/transfers/from-mpc-wallets)
   - [私钥分片备份](https://www.cobo.com/developers/v2_cn/guides/mpc-wallets/server-co-signer/key-shares-backup)
   - [灾难恢复选项](https://www.cobo.com/developers/v2_cn/guides/mpc-wallets/server-co-signer/disaster-recovery-overview)

---

## 👥 联系方式

- **技术支持**: support@cobo.com
- **销售咨询**: sales@cobo.com
- **开发者社区**: [GitHub Discussions](https://github.com/CoboGlobal/cobo-waas2-js-sdk/discussions)

---

**文档版本**: v1.2  
**最后更新**: 2025-12-13 18:00  
**更新内容**: 
- Day 1-2 实施完成并测试通过
- Ed25519 签名算法修复完成
- 充值地址创建功能验证通过
- 更新下一步行动计划（Day 3: Webhook 实现）

**下次Review**: 2025-12-14（Day 3 结束后）
