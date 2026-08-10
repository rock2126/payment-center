# 入金前端 WS + HTTP 接口文档

本文档定义前端对接入金功能的 WebSocket 与 HTTP 接口契约。包含接口地址、消息格式、状态语义、认证方式与前端合并规则。

## 1. 接口地址

| 环境 | HTTP Base URL | WebSocket URL |
| --- | --- | --- |
| Test | `https://api-test.mulletfinance.xyz` | `wss://api-test.mulletfinance.xyz/ws/connect` |
| Production | `https://api.mulletfinance.xyz` | `wss://api.mulletfinance.xyz/ws/connect` |

前端必须根据构建环境选择地址，不得在代码中固定 Test 或 Production 地址。

## 2. 对接流程

```text
1. Privy 登录并取得 access token
2. 调用 HTTP History 获取入金历史（携带 token，显式传 accountId）
3. 建立 WebSocket 连接
4. 发送 subscribe 订阅 deposits:<tradeAccountId>（必要时先 authenticate）
5. 接收 detected / confirming / completed 状态
6. 收到 completed 后刷新 HTTP History
7. WebSocket 重连后重新 subscribe（并重新认证成功后）刷新 HTTP History
```

HTTP 是持久化数据源，WebSocket 用于实时状态更新。

> ⚠️ **`accountId` 必须显式传**（当前登录用户的交易账户 ID）。服务端用「Privy 用户 → 交易账户」
> 映射（`privy-user` 映射，仅在用户通过前端 Privy 登录创建钱包时建立）校验归属；
> 不传时尝试从 token 推导，未映射用户会收到 403 / WS 端 `No trade account is bound to this user`。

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

### 3.2 连接与订阅

**必须发送 `subscribe` 消息订阅入金频道**（频道名带 `tradeAccountId`，必须显式传）：

```json
{
  "type": "subscribe",
  "channel": "deposits:<TRADE_ACCOUNT_ID>"
}
```

服务端返回：

```json
{
  "type": "subscribed",
  "channel": "deposits:<TRADE_ACCOUNT_ID>",
  "timestamp": 1786200000000
}
```

> 入金频道名固定为 `deposits:<TRADE_ACCOUNT_ID>`，如 `deposits:137619966`。

**可选：认证（Test 环境非必需；Production 按需）**

连接成功后也可先发送 Privy access token 完成认证：

```json
{
  "type": "authenticate",
  "token": "<PRIVY_ACCESS_TOKEN>"
}
```

服务端返回：

```json
{
  "type": "authenticated",
  "channel": "deposits:<TRADE_ACCOUNT_ID>",
  "timestamp": 1786200000000
}
```

> ⚠️ 认证（`authenticate`）依赖 `privy-user → tradeAccountId` 映射：未建立映射的用户会收到
> `No trade account is bound to this user` 错误（见 §3.8）。
> 订阅（`subscribe`）本身只在 Test 环境（`WEBSOCKET_DEPOSIT_AUTH_OPTIONAL=true`）
> 对 deposits 频道放行；Production 直接 subscribe 会被拒绝（返回
> `Deposit channels are assigned after authentication`）。

- token 不得放在 WebSocket URL、日志或埋点中。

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
- **每次重连成功后必须重新发送 `subscribe`**（订阅 `deposits:<TRADE_ACCOUNT_ID>`）；如做认证，也需重新发送 `authenticate`。
- 收到 `subscribed`（或 `authenticated`）后立即刷新 HTTP History。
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
| `Deposit channels are assigned after authentication` | 该环境不允许直接 subscribe，改用 authenticate 认证 |
| `Authentication service unavailable` | 保留 HTTP 页面，稍后重连 |
| 其他错误 | 记录脱敏日志，保留 HTTP 页面 |

## 4. HTTP 入金历史

### 4.1 请求

```http
GET /api/fund-flow/history
```

前端携带 Privy access token（`Authorization: Bearer <token>` 或 `privy-token` 头）。

`accountId` 的解析规则：

- **必须显式传 `accountId`**（当前登录用户的交易账户 ID）。
- 不传 `accountId` 时，服务端尝试从 token 推导：通过 `{chain}:wallet:privy-user:{privyUserId}`
  映射查找该 Privy 用户绑定的交易账户。**该映射只在用户通过前端 Privy 登录创建钱包时写入**；
  未建立映射的用户（如历史预建钱包、Java 侧建钱包）推导会失败并返回 403
  （`未查询到当前登录用户的账户绑定关系`）。因此前端必须显式传 `accountId`。
- 显式传 `accountId` 时，服务端校验其属于当前登录用户（映射校验，fail-closed），
  不属于则返回 401/403。

匿名请求返回 401。

各环境鉴权策略：

| 环境 | 鉴权策略 |
| --- | --- |
| Test | 无 token 时可访问，但**必须显式传 `accountId`**，否则返回 400（便于本地调试） |
| Production | 必须携带有效 Privy token，无 token 一律 401 |

请求示例：

```text
GET https://api-test.mulletfinance.xyz/api/fund-flow/history
Authorization: Bearer <PRIVY_ACCESS_TOKEN>
```

Query 参数：

| 参数 | 必填 | 说明 |
| --- | ---: | --- |
| `accountId` | **必须** | 当前交易账户 ID；**必须显式传**。不传时服务端尝试从 Privy token 推导（依赖 `privy-user` 映射，未映射则 403） |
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
  accountId: string,   // 必传：当前登录用户的交易账户 ID
  offset = 0,
) {
  const query = new URLSearchParams({
    eventType: 'deposit_detected,deposit_confirming,deposit_completed',
    limit: '50',
    offset: String(offset),
  })
  query.set('accountId', accountId)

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

### 4.3 `depositStatus` 语义

`depositStatus` 是**这条 Ledger 事件发生时刻**的入金订单状态。同一笔入金的多条事件各自记录当时的快照：

| eventType | depositStatus | depositConfirmations |
| --- | --- | --- |
| `deposit_detected` | `pending`（刚检测到，确认数 0） | `0` |
| `deposit_confirming` | `confirming`（确认中） | 事件记录的确认数 |
| `deposit_completed` | `completed`（完成） | 达到阈值（如 19） |

示例（同一笔入金按时间排序的事件）：

```json
[
  { "id": 258, "eventType": "deposit_detected",    "depositStatus": "pending",    "depositConfirmations": 0 },
  { "id": 260, "eventType": "deposit_confirming",  "depositStatus": "confirming", "depositConfirmations": 8 },
  { "id": 262, "eventType": "deposit_completed",   "depositStatus": "completed",  "depositConfirmations": 19 }
]
```

> 注意：`balance_updated`、`trading_enabled` 等非状态迁移事件共享同一个 `depositId`，
> 它们的 `depositStatus` 为订单当前状态（可用于判断整笔单是否已到账）。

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

未携带任何凭证（匿名请求）：

```json
{
  "success": false,
  "code": 401,
  "msg": "Unauthorized"
}
```

携带无效/过期的 Privy token，或 `accountId` 不属于当前用户：

```json
{
  "success": false,
  "code": 401,
  "msg": "Unauthorized"
}
```

携带有效 token 但未传 `accountId`，且该 Privy 用户没有 `privy-user` 映射（无法推导账户）：

```json
{
  "success": false,
  "code": 403,
  "msg": "未查询到当前登录用户的账户绑定关系"
}
```

> 前端**必须显式传 `accountId`** 可避免此场景。

无 `accountId` 且服务端无法推导账户（仅 Test 环境无 token 时可能触发）：

```json
{
  "success": false,
  "code": 400,
  "msg": "内部服务调用必须显式传账户 ID"
}
```

服务端查询异常：

```json
{
  "error": "<ERROR_MESSAGE>"
}
```

前端收到非 2xx 时保留已有列表并显示重试入口，不得清空为"暂无记录"。

## 7. 最小接入示例

> 连接后**必须发送 `subscribe`** 订阅入金频道（Test 环境可跳过认证；Production 需先
> `authenticate` 再订阅，见 §3.2）。

```tsx
import { useEffect, useRef, useState } from 'react'
import { getAccessToken } from '@privy-io/react-auth'

export function useDepositUpdates(
  wsUrl: string,
  tradeAccountId: string,   // 必填：当前登录用户的交易账户 ID
  onCompleted: () => void,
) {
  const [connected, setConnected] = useState(false)
  const [updates, setUpdates] = useState<Map<string, DepositStatusUpdate>>(new Map())
  const socketRef = useRef<WebSocket | null>(null)

  useEffect(() => {
    const socket = new WebSocket(wsUrl)
    socketRef.current = socket

    socket.addEventListener('open', async () => {
      // Test 环境联调可省略 authenticate（如不需要也可以不获取 token）
      // const token = await getAccessToken()
      // if (token) socket.send(JSON.stringify({ type: 'authenticate', token }))

      // 必须订阅入金频道（频道名 = deposits:<tradeAccountId>）
      socket.send(JSON.stringify({
        type: 'subscribe',
        channel: `deposits:${tradeAccountId}`,
      }))
    })

    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)

      if (message.type === 'subscribed' || message.type === 'authenticated') {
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
  }, [wsUrl, tradeAccountId, onCompleted])

  return { connected, updates }
}
```

## 8. 前端验收清单

- [ ] Test 构建连接 Test HTTP 和 Test WS。
- [ ] WebSocket 建立后**发送 `subscribe` 订阅 `deposits:<tradeAccountId>`**。
- [ ] 收到 `subscribed` 后认为实时订阅就绪（如走认证则等待 `authenticated`）。
- [ ] 使用 HTTP History 加载首屏和分页（携带 Privy Bearer token，**显式传 accountId**）。
- [ ] 使用 `depositId` 合并实时消息和历史事件。
- [ ] 状态只能 `detected → confirming → completed`。
- [ ] confirming 展示 `confirmations/requiredConfirmations`。
- [ ] 只在 `completed` 展示到账成功。
- [ ] completed 后刷新 HTTP History。
- [ ] **WS 重连后重新 `subscribe`**（并重新认证成功后）刷新 HTTP History。
- [ ] WS 离线时仍能查看 HTTP History。
- [ ] HTTP History 未登录/匿名请求收到 401 时提示登录，不清空已有列表。
- [ ] 显示真实源链和源币种，不使用 settlement 字段替代。
- [ ] 金额不使用浮点数计算。
