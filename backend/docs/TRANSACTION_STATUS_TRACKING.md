# 交易状态跟踪指南

## 概述

本文档介绍如何跟踪充币和提币交易的状态，支持两种方式：
1. **Webhook 事件订阅**：实时接收交易状态变化通知
2. **API 轮询查询**：主动查询交易列表和详情

---

## 方式一：Webhook 事件订阅

### 支持的事件类型

| 事件类型 | 触发时机 | 用途 |
|---------|---------|------|
| `wallets.transaction.created` | 交易创建时 | 记录交易初始状态 |
| `wallets.transaction.updated` | 交易状态更新时 | 跟踪确认数变化 |
| `wallets.transaction.succeeded` | 交易成功完成时 | 处理充值/提现成功 |
| `wallets.transaction.failed` | 交易失败时 | 处理异常情况 |

### Webhook 配置

在 Cobo Portal 中配置 Webhook URL：
```
https://your-domain.com/api/v1/webhooks/cobo
```

### 事件数据结构示例

#### transaction.created
```json
{
  "event_type": "wallets.transaction.created",
  "data": {
    "transaction_id": "e1458e82-9ae1-4512-8b49-7dc127df3577",
    "type": "Deposit",
    "wallet_id": "4887566c-3311-46a3-9dc7-16183e72d4f5",
    "token_id": "ETH_USDT",
    "destination": {
      "address": "0x24efee3c958a288f4ec0fb6b771112ee334b290d",
      "amount": "19"
    },
    "source": {
      "addresses": ["0x28c6c06298d514db089934071355e5743bf21d60"]
    }
  }
}
```

#### transaction.updated
```json
{
  "event_type": "wallets.transaction.updated",
  "data": {
    "transaction_id": "e1458e82-9ae1-4512-8b49-7dc127df3577",
    "status": "Confirming",
    "confirmed_num": 32,
    "confirming_threshold": 64,
    "transaction_hash": "0xa279999c20c5712146fc9c73c7e0497b20a89eca57e29a0971bccb3c41577b6f"
  }
}
```

#### transaction.succeeded
```json
{
  "event_type": "wallets.transaction.succeeded",
  "data": {
    "transaction_id": "e1458e82-9ae1-4512-8b49-7dc127df3577",
    "status": "Completed",
    "confirmed_num": 64,
    "transaction_hash": "0xa279999c20c5712146fc9c73c7e0497b20a89eca57e29a0971bccb3c41577b6f"
  }
}
```

### 后端处理逻辑

当前实现的 Webhook 处理器：

1. **创建事件**：记录交易到 `transaction_logs` 表
2. **更新事件**：更新确认数和哈希
3. **成功事件**：
   - 更新 `deposits` 表（充值）
   - 更新 `user_balances` 表
   - 触发自动归集到 Solana USDC
4. **失败事件**：标记交易失败

---

## 方式二：API 查询

### 1. 查询交易列表

**端点**: `GET /api/v1/transactions`

**查询参数**:

| 参数 | 类型 | 说明 | 示例 |
|-----|------|------|------|
| `types` | string | 交易类型（逗号分隔） | `Deposit`, `Withdraw` |
| `statuses` | string | 状态（逗号分隔） | `Confirming`, `Completed`, `Failed` |
| `walletIds` | string | 钱包ID（逗号分隔） | `4887566c-3311-46a3-9dc7-16183e72d4f5` |
| `chainIds` | string | 链ID（逗号分隔） | `ETH`, `SOL`, `TRON` |
| `tokenIds` | string | 代币ID（逗号分隔） | `ETH_USDT`, `SOL_USDC` |
| `addresses` | string | 地址（逗号分隔） | `0x24ef...290d` |
| `transactionHashes` | string | 交易哈希（逗号分隔） | `0xa279...7b6f` |
| `limit` | number | 限制数量（默认20） | `10` |
| `before` | string | 分页游标（向前） | - |
| `after` | string | 分页游标（向后） | - |

**示例请求**:

```bash
# 查询所有充值交易（包括确认中和已完成）
curl "https://api.mulletfinance.xyz/api/v1/transactions?types=Deposit&statuses=Confirming,Completed&limit=10"

# 查询特定钱包的 ETH 链充值
curl "https://api.mulletfinance.xyz/api/v1/transactions?walletIds=4887566c-3311-46a3-9dc7-16183e72d4f5&chainIds=ETH&types=Deposit"

# 查询特定地址的交易
curl "https://api.mulletfinance.xyz/api/v1/transactions?addresses=0x24efee3c958a288f4ec0fb6b771112ee334b290d"

# 查询特定交易哈希
curl "https://api.mulletfinance.xyz/api/v1/transactions?transactionHashes=0xa279999c20c5712146fc9c73c7e0497b20a89eca57e29a0971bccb3c41577b6f"
```

**响应示例**:

```json
{
  "success": true,
  "data": {
    "data": [
      {
        "transaction_id": "e1458e82-9ae1-4512-8b49-7dc127df3577",
        "wallet_id": "4887566c-3311-46a3-9dc7-16183e72d4f5",
        "type": "Deposit",
        "status": "Completed",
        "chain_id": "ETH",
        "token_id": "ETH_USDT",
        "destination": {
          "address": "0x24efee3c958a288f4ec0fb6b771112ee334b290d",
          "amount": "19"
        },
        "confirmed_num": 64,
        "confirming_threshold": 64,
        "transaction_hash": "0xa279999c20c5712146fc9c73c7e0497b20a89eca57e29a0971bccb3c41577b6f",
        "block_info": {
          "block_number": 24004495,
          "block_timestamp": 1765638731000
        },
        "created_timestamp": 1765638742619,
        "updated_timestamp": 1765639520097
      }
    ],
    "pagination": {
      "before": "",
      "after": "5wi1jiTm6djuijgz8CFxvVzoMZ3shSsPx",
      "total_count": 7
    }
  }
}
```

### 2. 查询单个交易详情

**端点**: `GET /api/v1/transactions/:transactionId`

**示例请求**:

```bash
curl "https://api.mulletfinance.xyz/api/v1/transactions/e1458e82-9ae1-4512-8b49-7dc127df3577"
```

**响应示例**:

```json
{
  "success": true,
  "data": {
    "transaction_id": "e1458e82-9ae1-4512-8b49-7dc127df3577",
    "type": "Deposit",
    "status": "Completed",
    "token_id": "ETH_USDT",
    "destination": {
      "amount": "19",
      "address": "0x24efee3c958a288f4ec0fb6b771112ee334b290d"
    },
    "confirmed_num": 64,
    "confirming_threshold": 64,
    "transaction_hash": "0xa279999c20c5712146fc9c73c7e0497b20a89eca57e29a0971bccb3c41577b6f",
    "timeline": [
      {
        "status": "Confirming",
        "finished": true,
        "finished_timestamp": 1765638742000
      },
      {
        "status": "Completed",
        "finished": true,
        "finished_timestamp": 1765639520000
      }
    ]
  }
}
```

---

## 前端集成示例

### 充值后查询交易状态

```typescript
// 1. 用户充值后，前端获取充值地址
const depositAddress = "0x24efee3c958a288f4ec0fb6b771112ee334b290d";

// 2. 轮询查询该地址的交易
async function checkDepositStatus() {
  const response = await fetch(
    `/api/v1/transactions?addresses=${depositAddress}&types=Deposit&statuses=Confirming,Completed&limit=5`
  );
  const data = await response.json();
  
  if (data.success && data.data.data.length > 0) {
    const latestTx = data.data.data[0];
    
    // 显示交易状态
    switch (latestTx.status) {
      case 'Confirming':
        showStatus(`确认中 (${latestTx.confirmed_num}/${latestTx.confirming_threshold})`);
        break;
      case 'Completed':
        showStatus('充值成功', latestTx.destination.amount);
        break;
      case 'Failed':
        showStatus('充值失败');
        break;
    }
    
    return latestTx;
  }
  
  return null;
}

// 3. 每10秒轮询一次
const pollInterval = setInterval(async () => {
  const tx = await checkDepositStatus();
  
  if (tx?.status === 'Completed' || tx?.status === 'Failed') {
    clearInterval(pollInterval); // 停止轮询
  }
}, 10000);
```

### 显示充值历史

```typescript
async function getDepositHistory(walletId: string) {
  const response = await fetch(
    `/api/v1/transactions?walletIds=${walletId}&types=Deposit&statuses=Completed&limit=20`
  );
  const data = await response.json();
  
  return data.data.data.map((tx: any) => ({
    id: tx.transaction_id,
    time: new Date(tx.created_timestamp),
    amount: tx.destination.amount,
    token: tx.token_id,
    txHash: tx.transaction_hash,
    confirmations: tx.confirmed_num,
  }));
}
```

### 实时通知（WebSocket 方案）

如果后端支持 WebSocket，可以实时推送交易状态变化：

```typescript
// 前端订阅交易状态更新
const ws = new WebSocket('wss://api.mulletfinance.xyz/ws');

ws.onmessage = (event) => {
  const update = JSON.parse(event.data);
  
  if (update.type === 'transaction.updated') {
    updateTransactionUI(update.data);
  }
};
```

---

## 交易状态说明

| 状态 | 说明 |
|-----|------|
| `Confirming` | 确认中（区块链正在确认） |
| `Completed` | 已完成（确认数达到阈值） |
| `Failed` | 失败（交易失败或超时） |
| `Pending` | 等待中（交易已创建，等待广播） |

---

## 最佳实践

### 1. Webhook 优先
- 使用 Webhook 接收实时通知
- 减少 API 轮询频率
- 降低服务器负载

### 2. API 轮询作为备选
- 前端轮询间隔：10-30秒
- 充值成功后停止轮询
- 超时处理：30分钟无更新则提示用户

### 3. 状态展示
- **Confirming**: 显示确认进度条 `(32/64)`
- **Completed**: 显示成功图标和金额
- **Failed**: 显示失败原因和联系客服

### 4. 数据库记录
- Webhook 收到交易后写入 `transaction_logs` 表
- 前端查询时从数据库读取
- 实时性和持久性兼顾

---

## 测试示例

### 本地测试

```bash
# 1. 查询充值交易
curl "http://localhost:8787/api/v1/transactions?types=Deposit&statuses=Confirming,Completed&limit=5"

# 2. 查询特定交易详情
curl "http://localhost:8787/api/v1/transactions/e1458e82-9ae1-4512-8b49-7dc127df3577"

# 3. 查询特定钱包的交易
curl "http://localhost:8787/api/v1/transactions?walletIds=4887566c-3311-46a3-9dc7-16183e72d4f5"
```

### 生产环境测试

```bash
# 替换为生产域名
curl "https://api.mulletfinance.xyz/api/v1/transactions?types=Deposit&limit=10"
```

---

## 相关文档

- [Cobo Webhook 事件类型](https://www.cobo.com/developers/v2/guides/webhooks-callbacks/webhook-event-types)
- [Cobo Transaction API](https://www.cobo.com/developers/v2/api-references/wallets/list-all-transactions)
- [后端实现代码](../src/services/cobo/wallet.service.ts)
