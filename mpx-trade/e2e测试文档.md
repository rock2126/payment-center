# Mullet 资金变更系统 e2e 测试文档

## 文档信息

| 版本 | 日期 | 作者 | 描述 |
|------|------|------|------|
| 1.0 | 2025-12-16 | jong-un | 初始版本 |

---

## 一、测试概述

### 1.1 测试目标

验证 Mullet 资金变更系统的完整链路，包括：

- 钱包创建流程
- 充值轮询流程
- 提现流程
- 消费/退款流程
- MQ 消息收发
- 状态轮询机制

### 1.2 系统架构

```
┌─────────────────┐     MQ 消息      ┌─────────────────┐     HTTP API      ┌─────────────────┐
│   测试脚本       │ ──────────────▶ │   mpx-trade     │ ────────────────▶ │    backend      │
│   (模拟上游)     │                  │  (Java 微服务)   │                   │  (Cobo 钱包服务) │
│                 │◀──── MQ 回执 ───│                 │◀── 轮询查询状态 ──│                 │
└─────────────────┘                  └─────────────────┘                   └─────────────────┘
                                              │
                                              ▼
                                     ┌─────────────────┐
                                     │     MySQL       │
                                     │ (交易记录存储)   │
                                     └─────────────────┘
```

### 1.3 测试范围

| 模块 | 测试内容 |
|------|----------|
| mpx-trade | MQ 消费、HTTP 调用、状态轮询、MQ 回执 |
| backend | REST API 响应、Cobo 集成 |
| RabbitMQ | 消息收发、Exchange/Queue 配置 |
| MySQL | 数据持久化、状态更新 |

---

## 二、测试环境

### 2.1 服务清单

| 服务 | 地址 | 说明 |
|------|------|------|
| mpx-trade | localhost:8080 | Java 微服务（本地启动） |
| backend | https://api.mulletfinance.xyz | Cloudflare Workers |
| RabbitMQ | 172.31.31.132:5672 | 消息队列 |
| RabbitMQ 管理 | 172.31.31.132:15672 | 管理界面 (guest/guest) |
| MySQL | 172.31.31.132:3306 | 数据库 |

### 2.2 MQ 配置

| 类型 | 名称 | 说明 |
|------|------|------|
| Exchange | `fundsChangeExchange` | 资金变更请求（上游 → mpx-trade） |
| Exchange | `fundsStatusExchange` | 状态回执（mpx-trade → 上游） |
| Queue | `queue.funds.change.record` | 资金变更消息队列 |
| Queue | `queue.funds.status.receipt` | 状态回执消息队列 |

### 2.3 环境准备检查

```bash
# 1. 检查 RabbitMQ
curl -u guest:guest http://172.31.31.132:15672/api/overview

# 2. 检查 Backend API
curl https://api.mulletfinance.xyz/api/v1/health

# 3. 检查 MySQL
mysql -h 172.31.31.132 -u root -p -e "SELECT 1"

# 4. 检查 mpx-trade（本地启动后）
curl http://localhost:8080/actuator/health
```

---

## 三、测试用例

### 3.1 TC-001：创建钱包

#### 测试目的
验证钱包创建的完整流程

#### 前置条件
- mpx-trade 服务已启动
- RabbitMQ 连接正常
- backend API 可用

#### 测试步骤

| 步骤 | 操作 | 预期结果 |
|------|------|----------|
| 1 | 发送 MQ 消息到 `fundsChangeExchange` | 消息成功发送 |
| 2 | mpx-trade 消费消息 | 日志显示收到消息 |
| 3 | mpx-trade 调用 `POST /api/v1/wallet/create` | 返回钱包地址 |
| 4 | mpx-trade 发送 MQ 回执 | 回执消息到达 `queue.funds.status.receipt` |

#### 测试数据

**发送消息（fundsChangeExchange）：**

```json
{
  "syncId": 1001,
  "accountId": 171274779,
  "changeType": 0,
  "amount": "0",
  "currency": "USDC",
  "timestamp": 1702800000000,
  "remark": "创建钱包"
}
```

**预期回执（fundsStatusExchange）：**

```json
{
  "type": "WALLET_CREATED",
  "tradeAccountId": 171274779,
  "address": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
  "timestamp": 1702800000000
}
```

#### 验证点
- [ ] backend 返回 HTTP 200
- [ ] 钱包地址格式正确（Solana 地址）
- [ ] MQ 回执消息已发送
- [ ] 数据库 `trade_privy_transaction` 有记录

---

### 3.2 TC-002：充值（轮询模式）

#### 测试目的
验证充值轮询检测和通知流程

#### 前置条件
- 已有绑定的钱包地址
- backend 有待处理的充值记录

#### 测试步骤

| 步骤 | 操作 | 预期结果 |
|------|------|----------|
| 1 | 等待 mpx-trade 定时任务执行（每30秒） | 定时任务触发 |
| 2 | mpx-trade 调用 `GET /api/v1/deposits/pending` | 返回充值列表 |
| 3 | mpx-trade 处理新充值 | 日志显示处理充值 |
| 4 | mpx-trade 发送 MQ 回执 | DEPOSIT_SUCCESS 消息 |
| 5 | 更新数据库记录 | 状态为 SUCCESS |

#### 测试数据

**Backend 返回（/api/v1/deposits/pending）：**

```json
{
  "success": true,
  "deposits": [
    {
      "coboTransactionId": "COBO-DEP-001",
      "address": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
      "fromAddress": "ExternalWallet123...",
      "amount": "100.00",
      "token": "USDC",
      "txHash": "5KtP9...",
      "confirmations": 32,
      "createdAt": 1702800000000
    }
  ]
}
```

**预期回执（fundsStatusExchange）：**

```json
{
  "type": "DEPOSIT_SUCCESS",
  "tradeAccountId": 171274779,
  "address": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
  "amount": 100.00,
  "token": "USDC",
  "txHash": "5KtP9...",
  "coboTransactionId": "COBO-DEP-001",
  "timestamp": 1702800000000
}
```

#### 验证点
- [ ] 定时任务正常执行
- [ ] 新充值被正确检测
- [ ] 地址映射到正确的 accountId
- [ ] MQ 回执包含完整信息
- [ ] 数据库记录状态正确

---

### 3.3 TC-003：提现

#### 测试目的
验证提现的完整流程（MQ → HTTP → 轮询 → MQ）

#### 前置条件
- 钱包有足够余额
- 目标地址有效

#### 测试步骤

| 步骤 | 操作 | 预期结果 |
|------|------|----------|
| 1 | 发送提现 MQ 消息（changeType=2） | 消息成功发送 |
| 2 | mpx-trade 消费消息 | 日志显示收到提现请求 |
| 3 | mpx-trade 调用 `POST /api/v1/withdraw` | 返回 requestId |
| 4 | 保存交易记录到数据库 | 状态为 PENDING |
| 5 | 定时任务轮询 `GET /api/v1/transactions/{requestId}` | 返回交易状态 |
| 6 | 交易确认后发送 MQ 回执 | TRANSACTION_SUCCESS |
| 7 | 更新数据库记录 | 状态为 SUCCESS |

#### 测试数据

**发送消息（fundsChangeExchange）：**

```json
{
  "syncId": 1002,
  "accountId": 171274779,
  "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
  "changeType": 2,
  "amount": "50.00",
  "currency": "USDC",
  "businessId": "WITHDRAW-001",
  "timestamp": 1702800000000,
  "remark": "用户提现",
  "toAddress": "TargetWallet456..."
}
```

**Backend 返回（/api/v1/withdraw）：**

```json
{
  "success": true,
  "requestId": "REQ-WD-001",
  "status": "PENDING"
}
```

**轮询返回（/api/v1/transactions/REQ-WD-001）：**

```json
{
  "success": true,
  "status": "SUCCESS",
  "txHash": "7YmK2...",
  "confirmations": 32
}
```

**预期回执（fundsStatusExchange）：**

```json
{
  "type": "TRANSACTION_SUCCESS",
  "transactionType": "WITHDRAW",
  "changeType": 2,
  "tradeAccountId": 171274779,
  "requestId": "REQ-WD-001",
  "amount": 50.00,
  "txHash": "7YmK2...",
  "fee": 0.01,
  "timestamp": 1702800000000
}
```

#### 验证点
- [ ] MQ 消息正确消费
- [ ] HTTP 请求参数正确
- [ ] 数据库记录创建成功
- [ ] 轮询任务正常工作
- [ ] 状态变更时发送回执
- [ ] 失败场景正确处理

---

### 3.4 TC-004：消费（内部转账）

#### 测试目的
验证消费/扣款流程

#### 测试步骤
同 TC-003，changeType=3

#### 测试数据

**发送消息：**

```json
{
  "syncId": 1003,
  "accountId": 171274779,
  "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
  "changeType": 3,
  "amount": "25.00",
  "currency": "USDC",
  "businessId": "ORDER-001",
  "timestamp": 1702800000000,
  "remark": "订单扣款"
}
```

---

### 3.5 TC-005：退款

#### 测试目的
验证退款流程

#### 测试步骤
同 TC-003，changeType=4

#### 测试数据

**发送消息：**

```json
{
  "syncId": 1004,
  "accountId": 171274779,
  "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
  "changeType": 4,
  "amount": "25.00",
  "currency": "USDC",
  "businessId": "REFUND-001",
  "timestamp": 1702800000000,
  "remark": "订单退款"
}
```

---

### 3.6 TC-006：交易失败处理

#### 测试目的
验证交易失败时的错误处理和重试机制

#### 测试场景

| 场景 | 触发条件 | 预期行为 |
|------|----------|----------|
| 余额不足 | amount > 账户余额 | 返回 TRANSACTION_FAILED |
| 地址无效 | toAddress 格式错误 | 返回 TRANSACTION_FAILED |
| Backend 超时 | 网络问题 | 记录为 RETRY，等待重试 |
| Cobo 拒绝 | 风控拦截 | 返回 TRANSACTION_FAILED |

#### 测试数据（余额不足）

**发送消息：**

```json
{
  "syncId": 1005,
  "accountId": 171274779,
  "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
  "changeType": 2,
  "amount": "999999.00",
  "currency": "USDC",
  "businessId": "WITHDRAW-FAIL-001",
  "timestamp": 1702800000000
}
```

**预期回执：**

```json
{
  "type": "TRANSACTION_FAILED",
  "transactionType": "WITHDRAW",
  "changeType": 2,
  "tradeAccountId": 171274779,
  "requestId": "REQ-WD-FAIL-001",
  "amount": 999999.00,
  "failReason": "Insufficient balance",
  "timestamp": 1702800000000
}
```

---

## 四、测试脚本

### 4.1 发送 MQ 消息脚本

```python
#!/usr/bin/env python3
# test_send_mq.py

import pika
import json
import time

# RabbitMQ 连接配置
RABBITMQ_HOST = '172.31.31.132'
RABBITMQ_PORT = 5672
RABBITMQ_USER = 'guest'
RABBITMQ_PASS = 'guest'

# Exchange 和 Routing Key
FUNDS_CHANGE_EXCHANGE = 'fundsChangeExchange'
FUNDS_CHANGE_ROUTING_KEY = 'funds.change.record'

def send_message(message: dict):
    """发送消息到 fundsChangeExchange"""
    credentials = pika.PlainCredentials(RABBITMQ_USER, RABBITMQ_PASS)
    connection = pika.BlockingConnection(
        pika.ConnectionParameters(host=RABBITMQ_HOST, port=RABBITMQ_PORT, credentials=credentials)
    )
    channel = connection.channel()
    
    channel.basic_publish(
        exchange=FUNDS_CHANGE_EXCHANGE,
        routing_key=FUNDS_CHANGE_ROUTING_KEY,
        body=json.dumps(message),
        properties=pika.BasicProperties(
            delivery_mode=2,  # 持久化
            content_type='application/json'
        )
    )
    print(f"✅ 消息已发送: {json.dumps(message, indent=2)}")
    connection.close()

def test_withdraw():
    """测试提现"""
    message = {
        "syncId": int(time.time() * 1000),
        "accountId": 171274779,
        "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
        "changeType": 2,
        "amount": "10.00",
        "currency": "USDC",
        "businessId": f"WITHDRAW-{int(time.time())}",
        "timestamp": int(time.time() * 1000),
        "remark": "E2E测试提现",
        "toAddress": "TargetWallet123..."
    }
    send_message(message)

def test_consume():
    """测试消费"""
    message = {
        "syncId": int(time.time() * 1000),
        "accountId": 171274779,
        "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
        "changeType": 3,
        "amount": "5.00",
        "currency": "USDC",
        "businessId": f"CONSUME-{int(time.time())}",
        "timestamp": int(time.time() * 1000),
        "remark": "E2E测试消费"
    }
    send_message(message)

if __name__ == '__main__':
    import sys
    if len(sys.argv) > 1:
        if sys.argv[1] == 'withdraw':
            test_withdraw()
        elif sys.argv[1] == 'consume':
            test_consume()
    else:
        print("Usage: python test_send_mq.py [withdraw|consume]")
```

### 4.2 监听 MQ 回执脚本

```python
#!/usr/bin/env python3
# test_receive_mq.py

import pika
import json

# RabbitMQ 连接配置
RABBITMQ_HOST = '172.31.31.132'
RABBITMQ_PORT = 5672
RABBITMQ_USER = 'guest'
RABBITMQ_PASS = 'guest'

# Queue
FUNDS_STATUS_QUEUE = 'queue.funds.status.receipt'

def callback(ch, method, properties, body):
    """处理收到的回执消息"""
    message = json.loads(body)
    print(f"\n{'='*50}")
    print(f"📨 收到回执消息:")
    print(json.dumps(message, indent=2, ensure_ascii=False))
    print(f"{'='*50}\n")
    ch.basic_ack(delivery_tag=method.delivery_tag)

def listen():
    """监听回执队列"""
    credentials = pika.PlainCredentials(RABBITMQ_USER, RABBITMQ_PASS)
    connection = pika.BlockingConnection(
        pika.ConnectionParameters(host=RABBITMQ_HOST, port=RABBITMQ_PORT, credentials=credentials)
    )
    channel = connection.channel()
    
    channel.basic_consume(queue=FUNDS_STATUS_QUEUE, on_message_callback=callback)
    
    print(f"🎧 开始监听队列: {FUNDS_STATUS_QUEUE}")
    print("按 Ctrl+C 退出\n")
    channel.start_consuming()

if __name__ == '__main__':
    listen()
```

### 4.3 检查数据库脚本

```sql
-- check_transactions.sql

-- 查看最近的交易记录
SELECT 
    id,
    trade_account_id,
    transaction_type,
    status,
    amount,
    privy_transaction_id,
    tx_hash,
    created_at,
    updated_at
FROM trade_privy_transaction
ORDER BY created_at DESC
LIMIT 20;

-- 查看待处理的交易
SELECT * FROM trade_privy_transaction 
WHERE status IN ('PENDING', 'SUBMITTED', 'CONFIRMING')
ORDER BY created_at DESC;

-- 查看失败/重试的交易
SELECT * FROM trade_privy_transaction 
WHERE status IN ('FAILED', 'RETRY')
ORDER BY created_at DESC;
```

---

## 五、执行步骤

### 5.1 准备阶段

```bash
# 1. 启动 mpx-trade 服务
cd /Users/jong-un/mullet-projects/mpx-trade
mvn spring-boot:run -pl trade-service/trade-solana

# 2. 打开新终端，启动回执监听
python3 test_receive_mq.py

# 3. 打开 RabbitMQ 管理界面监控
open http://172.31.31.132:15672
```

### 5.2 执行测试

```bash
# 测试提现
python3 test_send_mq.py withdraw

# 测试消费
python3 test_send_mq.py consume

# 查看数据库
mysql -h 172.31.31.132 -u root -p blade_mullet < check_transactions.sql
```

### 5.3 验证检查清单

| # | 检查项 | 状态 |
|---|--------|------|
| 1 | MQ 消息成功发送 | ☐ |
| 2 | mpx-trade 日志显示消费消息 | ☐ |
| 3 | Backend API 调用成功 | ☐ |
| 4 | 数据库记录已创建 | ☐ |
| 5 | 轮询任务检测到状态变更 | ☐ |
| 6 | MQ 回执消息已收到 | ☐ |
| 7 | 数据库状态已更新为最终状态 | ☐ |

---

## 六、常见问题

### 6.1 MQ 连接失败

```bash
# 检查 RabbitMQ 状态
curl -u guest:guest http://172.31.31.132:15672/api/overview

# 检查 Exchange 是否存在
curl -u guest:guest http://172.31.31.132:15672/api/exchanges/%2F/fundsChangeExchange
```

### 6.2 Backend API 返回错误

```bash
# 直接测试 API
curl -X POST https://api.mulletfinance.xyz/api/v1/wallet/create \
  -H "Content-Type: application/json" \
  -d '{"accountId": 171274779}'
```

### 6.3 定时任务不执行

检查 mpx-trade 配置：
- `@Scheduled` 注解是否启用
- `@EnableScheduling` 是否配置
- 日志级别是否为 DEBUG

### 6.4 数据库连接问题

```bash
# 测试连接
mysql -h 172.31.31.132 -u root -p -e "USE blade_mullet; SHOW TABLES;"
```

---

## 七、测试报告模板

```markdown
# E2E 测试报告

**测试日期**: 2025-12-16
**测试人员**: 
**环境**: 开发环境

## 测试结果汇总

| 用例 | 结果 | 备注 |
|------|------|------|
| TC-001 创建钱包 | ✅/❌ | |
| TC-002 充值轮询 | ✅/❌ | |
| TC-003 提现 | ✅/❌ | |
| TC-004 消费 | ✅/❌ | |
| TC-005 退款 | ✅/❌ | |
| TC-006 失败处理 | ✅/❌ | |

## 发现的问题

1. 问题描述...
2. 问题描述...

## 结论

测试通过率: X/6

建议: ...
```
