# Tron 两步桥接 - Cron 架构设计

## 🎯 架构概述

由于 Cloudflare Workers 有执行时间限制（30秒），Tron 两步桥接（Solana → BSC → Tron）采用异步 Cron Job 架构，而不是在请求内轮询等待。

## 📊 工作流程

```
用户发起提现 → 第一步交易 → 保存任务到 KV → 立即返回响应
                    ↓
         Cron Job (每 2 分钟)
                    ↓
        检查第一步是否完成 → 执行第二步 → 更新任务状态
```

### 第一步：用户请求（POST /api/solana-wallet-bridge/withdraw）

1. **接收提现请求**
   - 验证用户 token
   - 检查最小金额（Tron: $20 USDT）
   - 获取用户的 Solana 和 BSC Server Wallet

2. **创建第一步交易（Solana → BSC）**
   - 调用 deBridge API 创建订单
   - 使用 Privy Node SDK 签名并发送 Solana 交易
   - 获取交易哈希和订单 ID

3. **保存任务到 KV**
   ```typescript
   const taskId = `tron-bridge:${Date.now()}:${tradeAccountId}`;
   const taskData = {
     taskId,
     tradeAccountId,
     step1: {
       txHash: "...",
       orderId: "...",
       timestamp: Date.now(),
       route: "Solana → BSC"
     },
     step2: {
       status: "pending",
       targetChain: "Tron",
       destinationAddress: "...",
       targetToken: "USDT",
       amount: "20000000",
       bscWalletId: "...",
       bscWalletAddress: "0x...",
       retryCount: 0
     },
     createdAt: Date.now(),
     updatedAt: Date.now()
   };
   ```

4. **添加到待处理队列**
   ```typescript
   const pendingTasks = await KV.get('bridge-tasks:pending');
   const taskIds = pendingTasks ? JSON.parse(pendingTasks) : [];
   taskIds.push(taskId);
   await KV.put('bridge-tasks:pending', JSON.stringify(taskIds));
   ```

5. **立即返回响应**
   ```json
   {
     "success": true,
     "message": "Step 1 completed. Step 2 will be processed automatically.",
     "taskId": "tron-bridge:1735689600000:user123",
     "step1": {
       "txHash": "5x...",
       "orderId": "0x...",
       "route": "Solana → BSC",
       "explorerUrl": "https://solscan.io/tx/5x..."
     },
     "step2": {
       "status": "pending",
       "route": "BSC → Tron",
       "estimatedTime": "10-20 minutes"
     },
     "estimatedTotalTime": "10-20 minutes"
   }
   ```

### 第二步：Cron Job 处理（每 2 分钟执行）

**文件**: `/backend/src/cron/tron-bridge-processor.ts`

**Cron 配置**: `wrangler.toml`
```toml
[triggers]
crons = [
  "*/2 * * * *",  # Every 2 minutes
]
```

**处理流程**:

1. **读取待处理任务列表**
   ```typescript
   const pendingTasksJson = await KV.get('bridge-tasks:pending');
   const taskIds = JSON.parse(pendingTasksJson);
   ```

2. **逐个处理任务**
   ```typescript
   for (const taskId of taskIds) {
     const processed = await processTask(taskId, env, privyNode);
     if (!processed) {
       stillPending.push(taskId); // 继续等待
     }
   }
   ```

3. **检查第一步订单状态**
   ```typescript
   const statusUrl = `https://api.dln.trade/v1.0/dln/order/${orderId}`;
   const orderStatus = await fetch(statusUrl).then(r => r.json());
   
   if (orderStatus.status === 'Fulfilled') {
     // 执行第二步
   } else {
     // 继续等待（增加 retryCount）
   }
   ```

4. **执行第二步交易（BSC → Tron）**
   - 调用 deBridge API 创建 BSC → Tron 订单
   - 使用 Privy Node SDK 签名并发送 BSC 交易
   - 更新任务状态为 `completed`

5. **更新 KV 存储**
   ```typescript
   taskData.step2.status = 'completed';
   taskData.step2.txHash = result.hash;
   taskData.step2.orderId = orderId;
   taskData.step2.completedAt = Date.now();
   await KV.put(`bridge-task:${taskId}`, JSON.stringify(taskData));
   ```

6. **从待处理队列移除**
   ```typescript
   const stillPending = taskIds.filter(id => id !== completedTaskId);
   await KV.put('bridge-tasks:pending', JSON.stringify(stillPending));
   ```

## 🔍 任务状态查询

**API**: `GET /api/solana-wallet-bridge/task/:taskId`

**响应示例**:
```json
{
  "success": true,
  "task": {
    "taskId": "tron-bridge:1735689600000:user123",
    "tradeAccountId": "user123",
    "step1": {
      "txHash": "5x...",
      "orderId": "0x...",
      "timestamp": 1735689600000,
      "route": "Solana → BSC"
    },
    "step2": {
      "status": "completed",
      "targetChain": "Tron",
      "destinationAddress": "TR7...",
      "targetToken": "USDT",
      "amount": "20000000",
      "bscWalletId": "wallet-123",
      "bscWalletAddress": "0xabc...",
      "txHash": "0xdef...",
      "orderId": "0x456...",
      "completedAt": 1735690200000,
      "retryCount": 3
    },
    "createdAt": 1735689600000,
    "updatedAt": 1735690200000
  }
}
```

## ⚙️ 配置参数

### 任务过期时间
- **24 小时**: 超过此时间的任务自动标记为 `failed`
- KV TTL: 24 小时（自动清理）

### 重试策略
- **最大重试次数**: 100 次（约 3 小时，每 2 分钟检查一次）
- **重试间隔**: 2 分钟（Cron 执行周期）

### 最小金额
- **Tron**: $20 USDT（因为两步桥接费用更高）
- **其他链**: $10 USDC/USDT

## 📝 KV 存储结构

### 任务数据
- **Key**: `bridge-task:{taskId}`
- **Value**: JSON（任务详情）
- **TTL**: 86400 秒（24 小时）

### 待处理队列
- **Key**: `bridge-tasks:pending`
- **Value**: JSON 数组（taskId 列表）
- **更新**: Cron 每次执行后更新

## 🎨 任务状态流转

```
pending → processing → completed
   ↓
failed (超时/取消/错误)
```

### 状态说明
- **pending**: 等待第一步完成
- **processing**: 正在执行第二步
- **completed**: 两步都成功
- **failed**: 任务失败（过期/取消/错误）

## 🚀 部署清单

1. **更新 wrangler.toml**
   ```toml
   [triggers]
   crons = [
     "*/2 * * * *",  # Tron 两步桥接
   ]
   ```

2. **部署 Worker**
   ```bash
   cd backend
   wrangler deploy
   ```

3. **测试 Cron**
   ```bash
   # 手动触发 Cron（测试环境）
   wrangler dev --test-scheduled
   ```

4. **监控日志**
   ```bash
   wrangler tail
   ```

## 📊 前端集成

```typescript
// 1. 发起提现
const response = await fetch('/api/solana-wallet-bridge/withdraw', {
  method: 'POST',
  headers: {
    'Authorization': `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    tradeAccountId: 'user123',
    targetChain: 'Tron',
    targetToken: 'USDT',
    destinationAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    amount: '20000000',
  }),
});

const result = await response.json();
const taskId = result.taskId;

// 2. 轮询任务状态（每 30 秒）
const checkStatus = setInterval(async () => {
  const statusResponse = await fetch(`/api/solana-wallet-bridge/task/${taskId}`);
  const statusResult = await statusResponse.json();
  
  if (statusResult.task.step2.status === 'completed') {
    console.log('✅ Bridge completed!', statusResult.task.step2.txHash);
    clearInterval(checkStatus);
  } else if (statusResult.task.step2.status === 'failed') {
    console.error('❌ Bridge failed:', statusResult.task.step2.error);
    clearInterval(checkStatus);
  } else {
    console.log('⏳ Still processing... Retry count:', statusResult.task.step2.retryCount);
  }
}, 30000);
```

## 🔒 安全性

1. **用户验证**: 每次请求都验证 Privy access token
2. **钱包验证**: 确保用户拥有对应的 Server Wallet
3. **金额限制**: Tron 最小 $20，防止小额高费用交易
4. **任务过期**: 24 小时自动清理过期任务
5. **重试限制**: 最多重试 100 次，防止无限循环

## 🎯 优势

1. **不占用 Worker 执行时间**: 请求立即返回，不会超时
2. **可扩展**: 可以同时处理多个任务
3. **自动重试**: Cron 自动检查并重试未完成任务
4. **状态追踪**: 用户可随时查询任务进度
5. **资源高效**: Workers 只在 Cron 触发时消耗资源

## 📈 监控建议

1. **Cloudflare Analytics**: 查看 Cron 执行次数和成功率
2. **日志分析**: `wrangler tail` 实时查看处理日志
3. **KV 存储**: 定期检查待处理队列长度
4. **告警**: 设置 Cloudflare Alerts 监控失败率

## 🔧 故障排查

### 任务一直 pending
- 检查第一步订单状态: `https://api.dln.trade/v1.0/dln/order/{orderId}`
- 查看 Solana 交易: `https://solscan.io/tx/{txHash}`

### Cron 没有执行
- 检查 `wrangler.toml` 配置
- 查看 Cloudflare Dashboard → Workers → Triggers

### 第二步失败
- 检查 BSC 钱包余额
- 查看 deBridge API 错误日志
- 验证 Privy Session Signer 配置
