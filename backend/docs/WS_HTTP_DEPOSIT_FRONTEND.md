# 入金前端ws+http接口文档

## 1. 接口地址

### Test 环境

```text
HTTP Base URL: https://api-test.mulletfinance.xyz
WebSocket URL: wss://api-test.mulletfinance.xyz/ws/connect
```

### Production 环境

```text
HTTP Base URL: https://api.mulletfinance.xyz
WebSocket URL: wss://api.mulletfinance.xyz/ws/connect
```

前端必须根据构建环境选择地址，不得在代码中固定 Test 或 Production 地址。

## 2. 对接流程

```text
1. Privy 登录并取得 access token
2. 调用 HTTP History 获取入金历史
3. 建立 WebSocket 连接
4. 发送 authenticate 消息
5. 接收 detected / confirming / completed 状态
6. 收到 completed 后刷新 HTTP History
7. WebSocket 重连并认证成功后刷新 HTTP History
```

HTTP 是持久化数据源，WebSocket 用于实时状态更新。

## 3. WebSocket

### 3.1 建立连接

```ts
const socket = new WebSocket('wss://api-test.mulletfinance.xyz/ws/connect')
```

连接建立后，服务端返回：

```json
{
  "type": "connected",
  "message": "WebSocket connected to Mullet Backend",
  "timestamp": 1786200000000
}
```

### 3.2 认证

连接成功后发送 Privy access token：

```json
{
  "type": "authenticate",
  "token": "<PRIVY_ACCESS_TOKEN>"
}
```

认证成功后，服务端自动订阅当前用户的入金频道：

```json
{
  "type": "authenticated",
  "channel": "deposits:<TRADE_ACCOUNT_ID>",
  "timestamp": 1786200000000
}
```

前端不需要传 `tradeAccountId`，也不需要发送 `subscribe`。token 不得放在 WebSocket URL、日志或埋点中。

### 3.3 入金状态消息

```ts
export type DepositStatus = 'detected' | 'confirming' | 'completed'

export interface DepositStatusUpdate {
  depositId: string
  status: DepositStatus
  chain: 'ethereum' | 'tron' | 'solana'
  token: string
  amount: string
  txHash?: string
  confirmations?: number
  requiredConfirmations?: number
  timestamp: number
}

export interface DepositWebSocketMessage {
  type: 'deposit'
  event: 'deposit.status_changed'
  channel: string
  timestamp: number
  data: DepositStatusUpdate
}
```

示例：

```json
{
  "type": "deposit",
  "event": "deposit.status_changed",
  "channel": "deposits:137619966",
  "timestamp": 1786213689000,
  "data": {
    "depositId": "DEP-1786213590555-TMLzEyBT",
    "status": "confirming",
    "chain": "tron",
    "token": "USDT",
    "amount": "9980000",
    "txHash": "0x2847d0c4ce4f9ccb8c6d53d31e254aaba5001a9cd9b895b30d8d2bbc44fae414",
    "confirmations": 12,
    "requiredConfirmations": 19,
    "timestamp": 1786213689000
  }
}
```

### 3.4 字段说明

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `depositId` | string | 一笔入金生命周期的唯一 ID，前端合并主键 |
| `status` | string | `detected`、`confirming` 或 `completed` |
| `chain` | string | 用户实际入金源链：`ethereum`、`tron`、`solana` |
| `token` | string | 用户实际入金币种，如 `USDT`、`USDC` |
| `amount` | string | 最小单位金额；USDT/USDC 为 6 位精度 |
| `txHash` | string | 源链交易哈希 |
| `confirmations` | number | 当前确认数 |
| `requiredConfirmations` | number | 要求确认数 |
| `timestamp` | number | 消息毫秒时间戳 |

`chain` 和 `token` 始终表示用户实际入金来源，不表示内部结算链或结算币种。

### 3.5 状态定义

| 状态 | 含义 | 前端展示 |
| --- | --- | --- |
| `detected` | 已发现并持久化入金 | 已检测 |
| `confirming` | 正在等待链上最终确认 | 确认中 `confirmations/requiredConfirmations` |
| `completed` | 入金完成 | 到账成功 |

状态顺序：

```text
detected < confirming < completed
```

前端只能向前更新状态，不得回退。收到 `confirming 32/32` 或 `confirming 19/19` 时仍应等待 `completed`。

当前确认规则：

| 链 | 完成规则 |
| --- | --- |
| Ethereum | `32/32` |
| TRON | `19/19` |
| Solana | RPC `finalized`，协议展示 `32/32` |

### 3.6 心跳

前端每 30 秒发送：

```json
{ "type": "ping" }
```

服务端返回：

```json
{
  "type": "pong",
  "timestamp": 1786200000000
}
```

### 3.7 重连

- 建议 3 秒后重连，最多连续重试 10 次。
- 每次重连必须重新获取 Privy token 并发送 `authenticate`。
- 收到 `authenticated` 后立即刷新 HTTP History。
- WebSocket 不可用时保留 HTTP 页面和历史记录。

### 3.8 错误消息

```ts
export interface WebSocketErrorMessage {
  type: 'error'
  message: string
  timestamp: number
}
```

| 错误 | 前端处理 |
| --- | --- |
| `Authentication token required` | 重新获取 token；无 token 时关闭连接 |
| `Invalid or expired authentication token` | 刷新登录态并重连 |
| `No trade account is bound to this user` | 停止重连并提示账户未绑定 |
| `Authentication service unavailable` | 保留 HTTP 页面，稍后重连 |
| 其他错误 | 记录脱敏日志，保留 HTTP 页面 |

## 4. HTTP 入金历史

### 4.1 请求

```http
GET /api/fund-flow/history
```

该接口已恢复鉴权。前端携带 Privy access token（`Authorization: Bearer <token>` 或
`privy-token` 头）。用户模式下 `accountId` 可省略，服务端会从 token 推导当前用户的交易账户；
若显式传 `accountId`，必须属于本人，否则返回 401/403。匿名请求返回 401。

**test/dev 联调可选鉴权**（仅 `FUND_FLOW_AUTH_OPTIONAL=true` 的环境，生产不配置）：
与 WS 端 `WEBSOCKET_DEPOSIT_AUTH_OPTIONAL` 口径一致，无 token 时可省略 `Authorization`/`privy-token`，
但此时**必须显式传 `accountId`**（路由强制要求，避免无凭证遍历枚举他人账户），否则返回 400。
坏 token（验签失败）绝不降级放行，仍返回 401。

| 环境 | 开关 | 无 token + accountId | 无 token + 无 accountId | 坏 token |
| --- | --- | --- | --- | --- |
| test | `FUND_FLOW_AUTH_OPTIONAL=true` | 200（按传入 accountId 查） | 400 | 401 |
| 生产（默认） | 未配置 | 401 | 401 | 401 |

Test 示例（带 Privy token，推荐）：

```text
GET https://api-test.mulletfinance.xyz/api/fund-flow/history
Authorization: Bearer <PRIVY_ACCESS_TOKEN>
```

Test 示例（可选模式，无 token 联调）：

```text
GET https://api-test.mulletfinance.xyz/api/fund-flow/history?accountId=137619966
```

Query 参数：

| 参数 | 必填 | 说明 |
| --- | ---: | --- |
| `accountId` | 否 | 当前交易账户 ID；不传时从 Privy token 推导 |
| `limit` | 否 | 默认 50，最大 200 |
| `offset` | 否 | 默认 0 |
| `eventType` | 否 | 逗号分隔的事件类型 |
| `token` | 否 | `USDT`、`USDC` 等 |
| `chain` | 否 | `ethereum`、`tron`、`solana` |
| `startTime` | 否 | 毫秒时间戳或时间字符串 |
| `endTime` | 否 | 毫秒时间戳或时间字符串 |

入金列表推荐参数：

```text
eventType=deposit_detected,deposit_confirming,deposit_completed
limit=50
offset=0
```

TypeScript 示例：

```ts
export async function getDepositHistory(
  apiBaseUrl: string,
  accessToken: string,
  accountId?: string,
  offset = 0,
) {
  const query = new URLSearchParams({
    eventType: 'deposit_detected,deposit_confirming,deposit_completed',
    limit: '50',
    offset: String(offset),
  })
  if (accountId) query.set('accountId', accountId)

  const response = await fetch(`${apiBaseUrl}/api/fund-flow/history?${query}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })

  const body = await response.json()
  if (!response.ok || !body.success) {
    throw new Error(body.msg || body.error || `HTTP ${response.status}`)
  }
  return body.data
}
```

### 4.2 响应结构

```ts
export interface FundFlowHistoryResponse {
  success: true
  code: 200
  msg: string
  data: {
    data: FundFlowRecord[]
    pagination: {
      total: number
      limit: number
      offset: number
      hasMore: boolean
    }
  }
}

export interface FundFlowRecord {
  id: number
  eventId: string
  userId: string
  eventType: string
  depositId: string | null
  withdrawalId: string | null
  bridgeOrderId: string | null
  swapOrderId: string | null
  chain: string | null
  token: string | null
  amount: string | null
  amountDisplay: string | null
  txHash: string | null
  metadata: string | null
  createdAt: string

  depositFromAddress: string | null
  depositToAddress: string | null
  depositTransactionId: string | null
  depositStatus: 'pending' | 'confirming' | 'completed' | 'failed' | null
  depositConfirmations: number
  depositRequiredConfirmations: number | null
  depositExplorerUrl: string | null
  depositFailureMessage: string | null

  depositSourceChain: string | null
  depositSourceToken: string | null
  depositSourceContractAddress: string | null

  settlementChain: string | null
  settlementToken: string | null
  settlementToAddress: string | null

  balanceBefore: string | null
  balanceAfter: string | null

  withdrawalFromAddress: string | null
  withdrawalToAddress: string | null
  withdrawalTransactionId: string | null
  withdrawalStatus: string | null
}
```

判断记录类型必须使用 `eventType`、`depositId` 和 `withdrawalId`。不要仅根据
`withdrawalTransactionId` 判断是否为提现记录。

响应示例：

```json
{
  "success": true,
  "code": 200,
  "msg": "ok",
  "data": {
    "data": [
      {
        "id": 148,
        "eventId": "evt_deposit_completed_xxx",
        "userId": "137619966",
        "eventType": "deposit_completed",
        "depositId": "DEP-1786213590555-TMLzEyBT",
        "withdrawalId": null,
        "bridgeOrderId": null,
        "swapOrderId": null,
        "chain": "tron",
        "token": "USDT",
        "amount": "9.980000",
        "amountDisplay": "9.980000",
        "txHash": "0x2847d0c4ce4f9ccb8c6d53d31e254aaba5001a9cd9b895b30d8d2bbc44fae414",
        "depositStatus": "completed",
        "depositConfirmations": 19,
        "depositRequiredConfirmations": 19,
        "depositSourceChain": "tron",
        "depositSourceToken": "USDT",
        "settlementChain": "solana",
        "settlementToken": "USDC",
        "withdrawalFromAddress": null,
        "withdrawalToAddress": null,
        "withdrawalStatus": null,
        "createdAt": "2026-08-08T18:28:08.858Z"
      }
    ],
    "pagination": {
      "total": 1,
      "limit": 50,
      "offset": 0,
      "hasMore": false
    }
  }
}
```

同一个 `depositId` 会对应多条 Ledger 事件。页面展示一笔入金一行时，需要按 `depositId` 聚合。

### 4.3 `depositStatus` / `depositConfirmations` 语义（事件时刻快照）

`depositStatus` 是**这条 Ledger 事件发生时刻**的入金订单状态，不是订单现在的状态。
同一笔入金的三条事件各自记录当时的快照：

| eventType | depositStatus | depositConfirmations |
| --- | --- | --- |
| `deposit_detected` | `pending`（刚检测到，确认数 0） | `0` |
| `deposit_confirming` | `confirming`（确认中） | 事件记录的确认数 |
| `deposit_completed` | `completed`（完成） | 达到阈值（如 19） |

```json
// 同一笔入金（DEP-xxx）按时间排序的三条事件
[
  { "id": 258, "eventType": "deposit_detected",    "depositStatus": "pending",    "depositConfirmations": 0 },
  { "id": 260, "eventType": "deposit_confirming",  "depositStatus": "confirming", "depositConfirmations": 8 },
  { "id": 262, "eventType": "deposit_completed",   "depositStatus": "completed",  "depositConfirmations": 19 }
]
```

> ⚠️ 注意：`balance_updated`、`trading_enabled` 等非状态迁移事件共享同一个
> `depositId`，它们的 `depositStatus` 回退为订单当前状态（可用于判断整笔单是否已到账）。

页面聚合时：**用 `eventType` 区分行类型**（展示"检测/确认中/到账"），用最新的
`deposit_completed` 行的 `depositStatus` 作为整笔入金的当前状态。

## 5. 金额规则

| 来源 | 字段 | 单位 |
| --- | --- | --- |
| WebSocket | `data.amount` | 最小单位字符串 |
| HTTP | `amount`、`amountDisplay` | 格式化后的展示字符串 |

示例：

```text
WS amount:      "9980000"
HTTP display:   "9.980000"
```

前端不得使用 JavaScript `Number` 计算资金金额，应使用字符串或高精度 decimal 库。

## 6. 前端合并规则

### 6.1 状态合并

```ts
const STATUS_ORDER = {
  detected: 1,
  confirming: 2,
  completed: 3,
} as const

export function mergeDepositUpdate(
  current: DepositStatusUpdate | undefined,
  incoming: DepositStatusUpdate,
): DepositStatusUpdate {
  if (!current) return incoming

  const currentOrder = STATUS_ORDER[current.status]
  const incomingOrder = STATUS_ORDER[incoming.status]

  if (incomingOrder < currentOrder) return current
  if (incomingOrder === currentOrder && incoming.timestamp <= current.timestamp) {
    return current
  }

  const merged = { ...current, ...incoming }
  if (current.confirmations !== undefined && incoming.confirmations !== undefined) {
    merged.confirmations = Math.max(current.confirmations, incoming.confirmations)
  }
  return merged
}
```

前端建议使用：

```ts
Map<string, DepositStatusUpdate> // key = depositId
```

### 6.2 HTTP 与 WS 合并

- HTTP 用于首屏和完整字段。
- WS 只更新状态、确认数、原子金额和更新时间。
- WS 不覆盖 HTTP 的 explorer、展示金额和 settlement 字段。
- 收到 `completed` 后刷新 HTTP 第一页。
- WS 重连认证成功后刷新 HTTP 第一页。
- WS 离线时保留 HTTP 数据。

### 6.3 HTTP 错误

未携带任何凭证（匿名请求，生产默认强制）：

```json
{
  "success": false,
  "code": 401,
  "msg": "Unauthorized"
}
```

携带了无效/过期的 Privy token，或 `accountId` 不属于当前用户（坏凭证一律不降级）：

```json
{
  "success": false,
  "code": 401,
  "msg": "Unauthorized"
}
```

服务通道（内部服务调用）未显式传 `accountId`：

```json
{
  "success": false,
  "code": 400,
  "msg": "内部服务调用必须显式传账户 ID"
}
```

可选鉴权模式（仅 test/dev `FUND_FLOW_AUTH_OPTIONAL=true`）下无 token 且未传 `accountId`：
同样返回 400（口径与上一条一致），防止无凭证遍历枚举他人账户。

服务端查询异常：

```json
{
  "error": "<ERROR_MESSAGE>"
}
```

前端收到非 2xx 时保留已有列表并显示重试入口，不得清空为“暂无记录”。

## 7. 最小接入示例

```tsx
import { useEffect, useRef, useState } from 'react'
import { getAccessToken } from '@privy-io/react-auth'

export function useDepositUpdates(
  wsUrl: string,
  onCompleted: () => void,
) {
  const [connected, setConnected] = useState(false)
  const [updates, setUpdates] = useState<Map<string, DepositStatusUpdate>>(new Map())
  const socketRef = useRef<WebSocket | null>(null)

  useEffect(() => {
    const socket = new WebSocket(wsUrl)
    socketRef.current = socket

    socket.addEventListener('open', async () => {
      const token = await getAccessToken()
      if (!token) return socket.close(4001, 'Not authenticated')
      socket.send(JSON.stringify({ type: 'authenticate', token }))
    })

    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)

      if (message.type === 'authenticated') {
        setConnected(true)
        return
      }

      if (message.type === 'deposit' && message.event === 'deposit.status_changed') {
        const incoming = message.data as DepositStatusUpdate
        setUpdates((previous) => {
          const next = new Map(previous)
          next.set(incoming.depositId, mergeDepositUpdate(next.get(incoming.depositId), incoming))
          return next
        })
        if (incoming.status === 'completed') onCompleted()
      }
    })

    const heartbeat = window.setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'ping' }))
      }
    }, 30_000)

    return () => {
      window.clearInterval(heartbeat)
      socket.close()
      socketRef.current = null
    }
  }, [wsUrl, onCompleted])

  return { connected, updates }
}
```

## 8. 前端验收清单

- [ ] Test 构建连接 Test HTTP 和 Test WS。
- [ ] WebSocket 建立后发送 Privy `authenticate`。
- [ ] 收到 `authenticated` 后认为实时订阅就绪。
- [ ] 使用 HTTP History 加载首屏和分页（携带 Privy Bearer token）。
- [ ] 使用 `depositId` 合并实时消息和历史事件。
- [ ] 状态只能 `detected → confirming → completed`。
- [ ] confirming 展示 `confirmations/requiredConfirmations`。
- [ ] 只在 `completed` 展示到账成功。
- [ ] completed 后刷新 HTTP History。
- [ ] WS 重连认证后刷新 HTTP History。
- [ ] WS 离线时仍能查看 HTTP History。
- [ ] HTTP History 未登录/匿名请求收到 401 时提示登录，不清空已有列表。
- [ ] 显示真实源链和源币种，不使用 settlement 字段替代。
- [ ] 金额不使用浮点数计算。

## 9. 验证状态

| 项目 | 状态 |
| --- | --- |
| WS `connected`、`authenticated`、入金消息 envelope、心跳和错误文案 | 已对照后端代码；`connected` 与缺 token 错误已在 Test 实测 |
| Ethereum `32/32`、TRON `19/19`、Solana finalized 状态流 | 已使用真实主网交易在 Test 实测 |
| HTTP envelope、字段名、ISO `createdAt`、分页 | 已使用 Test API 实测 |
| HTTP History 鉴权恢复（匿名 401 / 有效 Privy token 可查 / `accountId` 归属校验） | 已由自动化测试覆盖；`default-deny` 与 `fund-flow-auth` 回归通过 |
| HTTP History 可选鉴权（test `FUND_FLOW_AUTH_OPTIONAL=true`：无 token+accountId=200、无 token+无 accountId=400、坏 token=401） | 已使用 Test API 实测通过 |
| `chain=tron&token=USDT` 过滤 | 已使用 Test API 实测 |
| `depositStatus` 事件时刻快照（detected=pending/0、confirming、completed） | 已使用 Test API 实测（同笔 TRON 入金 258/260/262 三条事件） |
| source 与 settlement 字段分离 | 已由自动化测试及 Test 实际响应验证 |
| 前端断线重连、状态合并、页面展示 | 由前端按第 8 节完成联调验收 |
