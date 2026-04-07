# WebSocket/MQ 推送使用指南

## 概述

MT5 Manager 服务现在支持多种实时推送方式：

- **gRPC 流式**: 原生 gRPC streaming (SubscribeOrderNotifications 等)
- **WebSocket**: 浏览器和移动端友好的实时推送
- **消息队列**: 支持 Redis Pub/Sub, RabbitMQ, Kafka

所有推送方式都由 **PumpingManager** 驱动，保证数据一致性和实时性。

---

## WebSocket 推送

### 启动 WebSocket 服务器

在 `server.py` 启动时通过环境变量启用：

```bash
# .env 或 docker-compose.yml
WEBSOCKET_ENABLED=true
WEBSOCKET_HOST=0.0.0.0
WEBSOCKET_PORT=8765
MT5_PUMPING_ENABLED=true  # 必须启用 Pumping
```

启动后会看到日志：
```
WebSocket server running on ws://0.0.0.0:8765
```

### 客户端连接

#### 1. 使用测试脚本

```bash
cd /Users/jong-un/bifu-projects/mt5_manager

# 订阅所有用户的订单、行情、配置通知
python test_websocket_client.py

# 只订阅特定用户（如 user_id=1001）
python test_websocket_client.py --user-id 1001

# 只订阅订单通知
python test_websocket_client.py --topics orders

# 自定义服务器地址
python test_websocket_client.py --uri ws://192.168.1.100:8765
```

#### 2. JavaScript/浏览器客户端

```javascript
const ws = new WebSocket('ws://localhost:8765');

ws.onopen = () => {
  console.log('Connected to MT5 WebSocket');
  
  // 订阅主题
  ws.send(JSON.stringify({
    action: 'subscribe',
    topics: ['orders', 'quotes', 'configs'],
    user_id: 1001  // 0 = 所有用户
  }));
};

ws.onmessage = (event) => {
  const data = JSON.parse(event.data);
  
  if (data.type === 'notification') {
    console.log(`[${data.topic}]`, data.data);
    
    // 根据主题处理
    switch (data.topic) {
      case 'orders':
        updateOrderUI(data.data);
        break;
      case 'quotes':
        updateQuoteUI(data.data);
        break;
      case 'configs':
        reloadConfig();
        break;
    }
  }
};

ws.onclose = () => console.log('Disconnected');
ws.onerror = (error) => console.error('WebSocket error:', error);
```

#### 3. Python 客户端

```python
import asyncio
import websockets
import json

async def subscribe_to_mt5():
    uri = "ws://localhost:8765"
    async with websockets.connect(uri) as websocket:
        # 订阅
        await websocket.send(json.dumps({
            "action": "subscribe",
            "topics": ["orders"],
            "user_id": 1001
        }))
        
        # 接收通知
        async for message in websocket:
            data = json.loads(message)
            if data['type'] == 'notification':
                print(f"Order event: {data['data']}")

asyncio.run(subscribe_to_mt5())
```

### WebSocket 消息协议

#### 客户端 → 服务器

```json
// 1. 订阅主题
{
  "action": "subscribe",
  "topics": ["orders", "quotes", "configs"],
  "user_id": 1001  // 0 = 所有用户
}

// 2. 取消订阅
{
  "action": "unsubscribe",
  "topics": ["quotes"]
}

// 3. 心跳
{
  "action": "ping"
}
```

#### 服务器 → 客户端

```json
// 1. 欢迎消息
{
  "type": "welcome",
  "message": "Connected to MT5 WebSocket Server",
  "timestamp": 1737186000000
}

// 2. 订阅确认
{
  "type": "subscription_confirmed",
  "topics": ["orders", "quotes"],
  "user_id": 1001,
  "timestamp": 1737186000000
}

// 3. 业务通知
{
  "type": "notification",
  "topic": "orders",
  "data": {
    "login": 1001,
    "order_id": 12345,
    "action": "created",
    "symbol": "EURUSD",
    "volume": 1.0,
    "price": 1.0850
  },
  "timestamp": 1737186000000
}

// 4. 心跳响应
{
  "type": "pong",
  "timestamp": 1737186000000
}
```

---

## 消息队列推送

### 1. Redis Pub/Sub

**优点**: 轻量级，无需额外安装  
**缺点**: 无持久化，订阅者离线时会丢失消息

```bash
# 环境变量
MQ_TYPE=redis
MQ_REDIS_HOST=localhost
MQ_REDIS_PORT=6379
MQ_REDIS_DB=0
MT5_PUMPING_ENABLED=true
```

**订阅消息** (使用 redis-cli):
```bash
# 订阅订单事件
redis-cli SUBSCRIBE mt5:orders

# 订阅所有MT5事件
redis-cli PSUBSCRIBE mt5:*
```

**订阅消息** (Python):
```python
import redis

r = redis.Redis(host='localhost', port=6379, decode_responses=True)
pubsub = r.pubsub()
pubsub.subscribe('mt5:orders')

for message in pubsub.listen():
    if message['type'] == 'message':
        print(f"Order event: {message['data']}")
```

### 2. RabbitMQ

**优点**: 企业级，支持持久化、ACK、路由  
**缺点**: 需要额外安装 RabbitMQ 服务器

```bash
# 环境变量
MQ_TYPE=rabbitmq
MQ_RABBITMQ_HOST=localhost
MQ_RABBITMQ_PORT=5672
MQ_RABBITMQ_USER=guest
MQ_RABBITMQ_PASS=guest
MQ_RABBITMQ_VHOST=/
MT5_PUMPING_ENABLED=true
```

**安装依赖**:
```bash
pip install pika
```

**订阅消息** (Python):
```python
import pika
import json

connection = pika.BlockingConnection(
    pika.ConnectionParameters('localhost')
)
channel = connection.channel()

# 声明 exchange
channel.exchange_declare(
    exchange='mt5_events',
    exchange_type='topic',
    durable=True
)

# 声明队列
result = channel.queue_declare('', exclusive=True)
queue_name = result.method.queue

# 绑定路由
channel.queue_bind(
    exchange='mt5_events',
    queue=queue_name,
    routing_key='mt5.orders'  # 或 'mt5.*' 接收所有
)

def callback(ch, method, properties, body):
    data = json.loads(body)
    print(f"Order event: {data['data']}")

channel.basic_consume(
    queue=queue_name,
    on_message_callback=callback,
    auto_ack=True
)

print('Waiting for messages...')
channel.start_consuming()
```

### 3. Kafka

**优点**: 高吞吐量，分布式，持久化，可回溯  
**缺点**: 重量级，适合大规模场景

```bash
# 环境变量
MQ_TYPE=kafka
MQ_KAFKA_SERVERS=localhost:9092
MT5_PUMPING_ENABLED=true
```

**安装依赖**:
```bash
pip install kafka-python
```

**订阅消息** (Python):
```python
from kafka import KafkaConsumer
import json

consumer = KafkaConsumer(
    'mt5-orders',  # topic: mt5-{主题名}
    bootstrap_servers='localhost:9092',
    value_deserializer=lambda m: json.loads(m.decode('utf-8'))
)

for message in consumer:
    data = message.value
    print(f"Order event: {data['data']}")
```

---

## 推送主题说明

| 主题 | 说明 | 示例数据 |
|------|------|---------|
| `orders` | 订单事件（创建/修改/删除/成交） | `{login, order_id, symbol, action, volume, price}` |
| `quotes` | 实时行情 | `{symbol, bid, ask, volume, timestamp}` |
| `configs` | 配置变更（用户/组/产品） | `{type, login/group/symbol, action}` |

---

## 架构图

```
┌─────────────┐
│ MT5 Server  │
└──────┬──────┘
       │ Pumping API
┌──────▼──────────────────┐
│  PumpingManager         │
│  (Real-time Events)     │
└──────┬──────────────────┘
       │ EventDispatcher
┌──────▼──────────────────┐
│  NotificationService    │
│  (_send_notification)   │
└──┬───┬───┬──────────────┘
   │   │   │
   │   │   └──────────────────┐
   │   │                      │
   ▼   ▼                      ▼
┌─────────┐  ┌──────────┐  ┌────────┐
│WebSocket│  │Redis Pub │  │RabbitMQ│
│ Clients │  │   /Sub   │  │ /Kafka │
└─────────┘  └──────────┘  └────────┘
```

---

## 性能和限制

### WebSocket

- **连接数**: 理论无限，实际受服务器资源限制
- **延迟**: < 10ms (内网)
- **吞吐量**: 每个连接 10k msg/s
- **心跳**: 30s ping/pong

### Redis Pub/Sub

- **吞吐量**: 100k msg/s
- **延迟**: < 1ms
- **持久化**: 无（订阅者离线会丢失消息）

### RabbitMQ

- **吞吐量**: 20k msg/s (持久化模式)
- **延迟**: 5-10ms
- **持久化**: 支持

### Kafka

- **吞吐量**: 100k+ msg/s
- **延迟**: 10-50ms
- **持久化**: 支持，可配置保留时间

---

## 故障处理

### WebSocket 重连

```javascript
function connectWebSocket() {
  const ws = new WebSocket('ws://localhost:8765');
  
  ws.onclose = () => {
    console.log('Disconnected, reconnecting in 5s...');
    setTimeout(connectWebSocket, 5000);
  };
  
  return ws;
}
```

### MQ 自动重连

所有 MQ Publisher 都内置了自动重连逻辑：

- RabbitMQ: 检测连接状态，publish 失败时自动重连
- Kafka: 内置重试机制（retries=3）
- Redis: 连接池自动管理

---

## 监控

### WebSocket 统计

```python
# 在 MonitoringService 中获取
stats = websocket_manager.get_stats()
# {
#   "active_connections": 10,
#   "topic_subscriptions": {"orders": 8, "quotes": 10},
#   "messages_sent": 12345,
#   "errors_count": 0,
#   "uptime_seconds": 3600
# }
```

### MQ 统计

```python
stats = mq_manager.get_stats()
# Redis: {"type": "redis", "messages_sent": 5000}
# RabbitMQ: {"type": "rabbitmq", "messages_sent": 5000, "connected": true}
# Kafka: {"type": "kafka", "messages_sent": 5000}
```

---

## 最佳实践

1. **生产环境推荐**:
   - WebSocket: 适合前端/移动端实时UI
   - Kafka: 适合后端服务、数据分析、日志存储
   - RabbitMQ: 适合企业内部系统集成

2. **开发/测试环境**:
   - WebSocket: 快速验证实时功能
   - Redis Pub/Sub: 简单场景，无需持久化

3. **同时启用多个**:
   ```bash
   WEBSOCKET_ENABLED=true
   MQ_TYPE=kafka
   MT5_PUMPING_ENABLED=true
   ```
   所有事件会同时推送到 WebSocket 和 Kafka

4. **用户过滤**:
   - WebSocket: 客户端订阅时指定 `user_id`
   - MQ: 消息中包含 `user_id`，消费者自行过滤

5. **错误处理**:
   - 所有推送错误都会记录日志但不影响主流程
   - 推送失败不会阻塞 gRPC 响应

---

## 依赖安装

```bash
# WebSocket 支持
pip install websockets

# RabbitMQ 支持
pip install pika

# Kafka 支持
pip install kafka-python

# Redis 支持（已包含在 cache.py 依赖中）
pip install redis
```

---

## 完整示例

参见：

- `test_websocket_client.py` - WebSocket 客户端
- `websocket_manager.py` - WebSocket 服务端实现
- `mq_manager.py` - MQ 推送实现
- `services/notification_service.py` - 集成示例
