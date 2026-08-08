# 入金前端 WS + HTTP 双通道对接标准

| 文档属性 | 值 |
| --- | --- |
| 标准版本 | `1.0` |
| 状态 | Test 环境实施标准 |
| 适用端 | Web、H5 及其他使用 Privy 登录的客户端 |
| HTTP 数据真源 | `/api/fund-flow/history` |
| 实时通道 | `/ws/connect` |
| 最后更新 | 2026-08-09 |

## 0. 规范用语

本文使用以下强制等级：

- **MUST（必须）**：不满足即视为对接不合格。
- **MUST NOT（禁止）**：任何实现均不得采用。
- **SHOULD（应当）**：除非有明确、评审通过的理由，否则必须采用。
- **MAY（可以）**：可选能力，不影响基础验收。

本文是前端入金状态与历史流水的唯一对接标准。接口实现、前端类型、状态合并和测试均应以本文为准；发现线上响应与本文不一致时，必须记录原始响应并交由前后端共同确认，禁止前端静默猜测字段语义。

## 1. 目标

前端 **MUST** 同时使用两条数据通道：

- HTTP `/api/fund-flow/history`：首屏、分页、筛选、刷新和 WebSocket 断线补偿。
- WebSocket `/ws/connect`：实时接收入金 `detected -> confirming -> completed` 状态变化。

HTTP 是持久化数据真源，WS 是低延迟增量通知。页面 **MUST NOT** 只依赖 WS，因为用户可能在入金发生后才打开页面，也可能在状态变化时离线。

Test 环境：

```text
HTTP: https://api-test.mulletfinance.xyz/api/fund-flow/history
WS:   wss://api-test.mulletfinance.xyz/ws/connect
```

## 2. 强制接入流程

1. Privy 登录完成后获取当前 access token。
2. 携带 Bearer token 调用 HTTP History，渲染持久化快照。
3. 建立 WS，发送 `authenticate`；禁止自行指定账户频道。
4. 收到 WS 状态后，以 `depositId` 为唯一聚合键更新内存态。
5. 收到 `completed` 后重新拉取 HTTP 第一页，取得最终 Ledger、余额和 explorer 字段。
6. 每次 WS 重连并重新认证成功后，立即执行一次 HTTP 补偿查询。
7. 页面卸载或用户退出登录时关闭 WS，并清空该用户的入金内存态。

状态只允许向前合并：

```text
detected < confirming < completed
```

旧消息、重复消息和状态回退消息 **MUST** 忽略。客户端不得因为 WS 断线将状态改回 pending，也不得用 WS 消息删除 HTTP 已存在的记录。

### 2.1 通道职责

| 能力 | HTTP | WS |
| --- | --- | --- |
| 首屏与刷新 | MUST | 禁止作为唯一来源 |
| 历史分页与筛选 | MUST | 不支持 |
| 实时状态提示 | 补偿 | MUST |
| 断线恢复 | MUST | 重连后重新认证 |
| 最终余额/explorer 展示 | MUST | 不作为最终来源 |

### 2.2 唯一标识

- `depositId` 是前端合并一笔入金生命周期的唯一主键。
- `txHash` 用于展示和链上核对，**MUST NOT** 替代 `depositId` 作为 UI 主键。
- `eventId` 是单条 HTTP Ledger 事件主键，**MUST NOT** 当作一笔入金主键。

## 3. WebSocket 接口

### 3.1 建立连接

```ts
const socket = new WebSocket('wss://api-test.mulletfinance.xyz/ws/connect')
```

浏览器 WebSocket 无法设置自定义 Authorization header，因此 token **MUST** 在连接建立后通过 `authenticate` 消息发送。token **MUST NOT** 放入 URL query、日志、埋点或错误上报。

服务端首先返回：

```json
{
  "type": "connected",
  "message": "WebSocket connected to Mullet Backend",
  "timestamp": 1786200000000
}
```

### 3.2 认证并自动订阅

连接成功后发送 Privy access token：

```ts
import { getAccessToken } from '@privy-io/react-auth'

socket.addEventListener('open', async () => {
  const token = await getAccessToken()
  if (!token) return socket.close(4001, 'Not authenticated')

  socket.send(JSON.stringify({
    type: 'authenticate',
    token,
  }))
})
```

认证成功：

```json
{
  "type": "authenticated",
  "channel": "deposits:<TRADE_ACCOUNT_ID>",
  "timestamp": 1786200000000
}
```

前端 **MUST NOT** 传 `tradeAccountId`，也 **MUST NOT** 手工订阅 `deposits:*`。服务端从 Privy JWT 推导本人账户并自动订阅。`channel` 对前端是只读、不透明值，不得解析为授权依据。直接发送以下消息必须被拒绝：

```json
{
  "type": "subscribe",
  "channel": "deposits:other-account"
}
```

> **可选鉴权模式**：当 Worker 配置 `WEBSOCKET_DEPOSIT_AUTH_OPTIONAL=true` 时，客户端 MAY 跳过 `authenticate`，直接订阅 `deposits:<tradeAccountId>`。该模式不校验账户归属；未配置或配置为其他值时，仍必须遵循上方 Privy 认证流程。

### 3.3 入金状态消息

```ts
export type DepositWsStatus = 'detected' | 'confirming' | 'completed'

export interface DepositStatusUpdate {
  depositId: string
  status: DepositWsStatus
  chain: string
  token: string
  amount: string
  txHash?: string
  confirmations?: number
  requiredConfirmations?: number
  timestamp: number
}

export interface DepositWsMessage {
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
  "channel": "deposits:544459612",
  "timestamp": 1786200000000,
  "data": {
    "depositId": "DEP-1786200000000-0xc35518",
    "status": "confirming",
    "chain": "ethereum",
    "token": "USDT",
    "amount": "5000000",
    "txHash": "0xabc...",
    "confirmations": 32,
    "requiredConfirmations": 32,
    "timestamp": 1786200000000
  }
}
```

字段规则：

- `chain`、`token`、`txHash` 在三个状态中始终表示用户真实入金源链，不是内部 Solana settlement。`chain` 使用小写 canonical 值：`ethereum`、`tron`、`solana`。Direct 模式内部映射为 `SOL_USDC` 时，WS 仍必须发送原始源链资产，例如 `ethereum/USDT`。
- WS `amount` 是最小单位字符串。USDC/USDT 当前为 6 位精度，`5000000` 表示 `5.000000`。前端 **MUST NOT** 使用 JavaScript `Number` 做金额运算；应使用字符串或项目既有高精度 decimal 库。
- `detected` 表示已检测并持久化。Privy webhook 触发时通常从 `1/requiredConfirmations` 开始，不代表链上最终性。
- `confirming` 表示正在等待或刚达到源链安全阈值；服务端会按确认进度重复发送，例如 Ethereum `3/32 → 8/32 → ... → 32/32`。前端按 `depositId` 覆盖进度，不得把第一条 confirming 当作完成。
- `completed` 只在源链达到安全阈值，且 MUSD 发放建单、余额更新和 Ledger 完成事件成功后发送。completed 必须保留源链 `chain/token`，并携带最终 `confirmations/requiredConfirmations`。
- 当前最终性阈值：Solana RPC `finalized`（展示 `32/32`）、TRON `19/19`、Ethereum `32/32`。Privy webhook 只负责 detected，不能授予最终性。

### 3.4 心跳与重连

客户端每 30 秒发送应用层心跳：

```json
{ "type": "ping" }
```

服务端响应：

```json
{ "type": "pong", "timestamp": 1786200000000 }
```

重连要求：

- 前端 **MUST** 使用指数退避或固定间隔重连；标准参数为 3 秒起步、单次会话最多 10 次。
- 每次新连接 **MUST** 重新调用 `getAccessToken()` 并发送 `authenticate`。
- 收到 `authenticated` 后 **MUST** 立即刷新 HTTP 第一页，补齐离线期间事件。
- 前端 **MUST NOT** 从 localStorage 或旧内存快照复用 Privy token。
- 达到最大重连次数后 **MUST** 保留 HTTP 功能，并向用户显示“实时更新暂不可用”；不得清空历史列表。

项目已提供：

```ts
import { useDepositSubscription } from '@/hooks/useWebSocket'

const { connected, readyState, depositStatus } = useDepositSubscription()
```

### 3.5 WS 错误处理

服务端错误消息统一为：

```ts
interface WsErrorMessage {
  type: 'error'
  message: string
  timestamp: number
}
```

| `message` | 前端动作 |
| --- | --- |
| `Authentication token required` | 重新获取 token；无 token 则关闭连接并进入 HTTP-only |
| `Invalid or expired authentication token` | 重新获取 token 并重连；不得无限重试 |
| `No trade account is bound to this user` | 停止 WS 重试，展示账户未绑定状态 |
| `Authentication service unavailable` | 保持 HTTP，按重连策略稍后重试 |
| `Deposit channels are assigned after authentication` | 视为前端实现错误，上报监控；不得继续手工订阅 |
| 其他 error | 记录脱敏诊断，保持 HTTP 可用 |

前端 **MUST** 根据 `type === 'error'` 处理错误。`message` 当前不是稳定机器码，除上述动作外禁止将未知文案作为业务分支依据。

## 4. HTTP History 接口

### 4.1 请求

```http
GET /api/fund-flow/history
```

Query 参数：

| 参数 | 必填 | 说明 |
| --- | ---: | --- |
| `accountId` | 当前实现是 | 交易账户 ID |
| `limit` | 否 | 默认 50，最大 200 |
| `offset` | 否 | 默认 0 |
| `eventType` | 否 | 逗号分隔，如 `deposit_detected,deposit_confirming,deposit_completed` |
| `token` | 否 | 源资产，如 `USDT`、`USDC` |
| `chain` | 否 | `SOL`、`ETH`、`TRON`；也接受 `solana`、`ethereum`、`trx` |
| `startTime` | 否 | 毫秒时间戳或 `YYYY-MM-DD HH:mm:ss` |
| `endTime` | 否 | 毫秒时间戳或 `YYYY-MM-DD HH:mm:ss` |

前端请求示例：

```ts
import { getAccessToken } from '@privy-io/react-auth'

const API_BASE = 'https://api-test.mulletfinance.xyz'

export async function getDepositHistory(accountId: string, offset = 0) {
  const token = await getAccessToken()
  if (!token) throw new Error('Not authenticated')

  const query = new URLSearchParams({
    accountId,
    eventType: 'deposit_detected,deposit_confirming,deposit_completed',
    limit: '50',
    offset: String(offset),
  })

  const response = await fetch(`${API_BASE}/api/fund-flow/history?${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  const body = await response.json()
  if (!response.ok || !body.success) {
    throw new Error(body.msg || body.error || `HTTP ${response.status}`)
  }
  return body.data
}
```

> **生产发布阻断项**：当前后端把 `/history` 临时设为公开 service 模式，代码仍要求显式传 `accountId`，但没有执行 Privy 账户归属校验。该例外只允许存在于 Test 环境。前端仍必须发送 Bearer token；生产发布前后端必须恢复 JWT 推导/归属校验并通过跨账户负向测试。未完成时禁止发布生产。

前端请求约束：

- 每个请求 **MUST** 携带 `Authorization: Bearer <Privy access token>`。
- `accountId` **MUST** 来自当前登录态的可信账户上下文，禁止从 URL 或用户输入直接透传。
- `limit` **MUST** 在 `1..200` 内；标准列表页使用 50。
- 翻页 **MUST** 使用响应中的 `hasMore`，不得以“本页条数等于 limit”自行推断。
- HTTP 401 时 **MUST** 刷新登录态；403/404 不得回退为匿名请求。
- HTTP 5xx 时 **MUST** 保留当前列表并提供重试，不得把列表清空成“无记录”。

### 4.2 响应 Envelope

```ts
export interface FundFlowHistoryResponse {
  success: true
  code: 200
  msg: 'ok'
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
  eventId: string
  eventType: string
  depositId: string | null
  chain: string | null
  token: string | null
  amount: string | null
  amountDisplay: string | null
  txHash: string | null
  metadata: string | null
  createdAt: string | number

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
}
```

响应示例：

```json
{
  "success": true,
  "code": 200,
  "msg": "ok",
  "data": {
    "data": [
      {
        "eventId": "evt_deposit_completed_...",
        "eventType": "deposit_completed",
        "depositId": "DEP-1786200000000-0xc35518",
        "chain": "ethereum",
        "token": "USDT",
        "amount": "5.000000",
        "amountDisplay": "5.000000",
        "depositStatus": "completed",
        "depositConfirmations": 32,
        "depositRequiredConfirmations": 32,
        "depositTransactionId": "0xabc...",
        "depositExplorerUrl": "https://etherscan.io/tx/0xabc...",
        "depositSourceChain": "ethereum",
        "depositSourceToken": "USDT",
        "settlementChain": "solana",
        "settlementToken": "USDC"
      }
    ],
    "pagination": {
      "total": 3,
      "limit": 50,
      "offset": 0,
      "hasMore": false
    }
  }
}
```

注意：History 是 Ledger 事件列表，同一 `depositId` 可以对应多条事件。页面展示“一笔入金一行”时 **MUST** 按 `depositId` 聚合，而不是直接渲染每条事件。

### 4.3 金额语义

WS 与 HTTP 的 `amount` 单位不同，前端 **MUST** 分开存储：

| 来源 | 字段 | 单位 | 用途 |
| --- | --- | --- | --- |
| WS | `data.amount` | 最小单位字符串 | 实时状态、原子金额 |
| HTTP | `amount` / `amountDisplay` | 已按精度格式化的展示字符串 | 页面显示 |

收到 WS 时禁止用 WS `amount` 覆盖 HTTP `amountDisplay`。当 HTTP 记录尚未出现时，前端可以按 token decimals 临时格式化 WS 原子金额；HTTP 补偿完成后必须以 HTTP `amountDisplay` 为展示真源。

## 5. 统一前端数据模型与合并标准

前端 **SHOULD** 使用以下规范化模型，禁止把 WS payload 直接当成 HTTP record：

```ts
export interface DepositViewModel {
  depositId: string
  status: 'detected' | 'confirming' | 'completed' | 'failed'
  sourceChain: string
  sourceToken: string
  txHash?: string
  amountAtomic?: string
  amountDisplay?: string
  confirmations?: number
  requiredConfirmations?: number
  explorerUrl?: string
  settlementChain?: string
  settlementToken?: string
  updatedAt: number
}
```

前端 **MUST** 使用 HTTP 记录作为完整模型，WS 只更新当前状态和确认数：

```ts
const STATUS_ORDER = {
  detected: 1,
  confirming: 2,
  completed: 3,
} as const

function mergeDepositUpdate(
  current: DepositStatusUpdate | undefined,
  incoming: DepositStatusUpdate,
): DepositStatusUpdate {
  if (!current) return incoming

  const currentOrder = STATUS_ORDER[current.status]
  const incomingOrder = STATUS_ORDER[incoming.status]

  if (incomingOrder < currentOrder) return current
  if (incomingOrder === currentOrder && incoming.timestamp <= current.timestamp) return current
  return { ...current, ...incoming }
}
```

按 `depositId` 聚合 History：

```ts
function latestDeposits(records: FundFlowRecord[]) {
  const byDeposit = new Map<string, FundFlowRecord>()

  const toTimestamp = (value: string | number) =>
    typeof value === 'number' ? value : new Date(value).getTime()

  for (const record of records) {
    if (!record.depositId) continue
    const previous = byDeposit.get(record.depositId)
    if (!previous || toTimestamp(record.createdAt) > toTimestamp(previous.createdAt)) {
      byDeposit.set(record.depositId, record)
    }
  }

  return [...byDeposit.values()]
}
```

页面状态映射：

| WS 状态 | HTTP `depositStatus` | UI |
| --- | --- | --- |
| `detected` | `pending` | 已检测 |
| `confirming` | `confirming` | 确认中，持续覆盖显示 `confirmations/requiredConfirmations`；即使收到阈值值也等待 completed |
| `completed` | `completed` | 到账成功 |
| 无 WS 消息 | HTTP 当前值 | 以 HTTP 为准 |

合并规则：

1. HTTP 首屏建立基线；WS 只能新增或前推状态。
2. 同一 `depositId` 的状态按定义顺序比较，禁止回退。
3. 同状态下只接受 `timestamp` 更新的 WS 消息。
4. WS 只更新 `status`、原子金额、确认数和更新时间，不覆盖 HTTP source/settlement/explorer 展示字段。
5. HTTP 刷新后，以 HTTP `depositStatus` 修正最终状态；若 HTTP 与 WS 短暂不一致，保留更靠后的状态并在下一轮 HTTP 刷新复核。
6. `failed` 仅来自 HTTP 持久化状态；当前 WS v1 不发送 failed。

## 6. React 页面接入示例

```tsx
import { useEffect, useState } from 'react'
import { useDepositSubscription } from '@/hooks/useWebSocket'

export function DepositHistory({ accountId }: { accountId: string }) {
  const [records, setRecords] = useState<FundFlowRecord[]>([])
  const { connected, depositStatus } = useDepositSubscription()

  const refresh = async () => {
    const result = await getDepositHistory(accountId)
    setRecords(result.data)
  }

  useEffect(() => {
    void refresh()
  }, [accountId])

  useEffect(() => {
    if (depositStatus?.status === 'completed') void refresh()
  }, [depositStatus?.depositId, depositStatus?.status])

  useEffect(() => {
    if (connected) void refresh()
  }, [connected])

  // 渲染前将 records 按 depositId 聚合，再叠加 depositStatus。
  return null
}
```

实际组件 **MUST** 处理 loading、空列表、分页、HTTP 错误和 WS 离线标识。WS 离线不得阻止用户查看 HTTP 历史。

## 7. 自动化测试

后端：

```bash
cd backend
npx tsc --noEmit --pretty false
npx vitest run \
  test/deposit-websocket.spec.ts \
  test/fund-flow-deposit-presentation.spec.ts \
  --reporter=verbose
```

覆盖：

- 未认证客户端不能订阅任意账户入金频道。
- WS 消息广播到全部 Durable Object shards。
- confirming 幂等 claim 不会重复推送。
- History 保留 Ethereum/TRON/Solana 真实源链字段。
- History 的 chain/token 过滤包含同一笔入金的完整生命周期。
- settlement 字段不会覆盖 source 字段。

前端合入前 **MUST** 实现并通过：

```ts
it('ignores a stale websocket status rollback')
it('merges duplicate websocket messages idempotently')
it('refreshes history after websocket reconnect')
it('refreshes history after completed')
it('groups ledger events by depositId')
it('keeps HTTP data visible while websocket is offline')
```

## 8. Test 环境联合验收

### 8.1 正向流程

1. 登录 Test 前端，确认能取得 Privy token。
2. 调用 History，确认 HTTP 200，分页 envelope 正确。
3. 建立 WS 并发送 `authenticate`，确认收到 `authenticated`。
4. 向测试地址充值支持资产。
5. 确认 WS 依次收到同一 `depositId` 的 `detected`、`confirming`、`completed`。
6. 每次状态变化后查询 History，确认 `depositStatus` 单向前进。
7. completed 后核对 HTTP 的 source chain、token、txHash、explorer URL、金额与实际交易一致。
8. 若存在 direct settlement，确认 `settlement*` 为 Solana/USDC，但 `depositSource*` 仍为真实源链。

### 8.2 断线补偿

1. 收到 `detected` 后主动断开 WS。
2. 等待入金完成。
3. 重连并重新认证。
4. 立即查询 History。
5. 即使离线期间没有收到 `confirming` 或 `completed` WS 消息，HTTP 仍必须恢复最终 `completed` 状态。

### 8.3 权限负向测试

1. 未发送 `authenticate`，直接订阅 `deposits:<accountId>`，必须收到 error。
2. 用户 A 不能指定或收到用户 B 的入金频道。
3. 过期或伪造 Privy token 必须认证失败。
4. HTTP 当前公开模式下验证可枚举风险，并在恢复鉴权后重新测试：用户 A 查询用户 B `accountId` 必须返回 403/404。

### 8.4 验收通过条件

- WS 三态顺序正确、无重复、无回退。
- HTTP 在刷新、重连和重新打开页面后能恢复完整状态。
- WS 与 HTTP 可通过 `depositId`、源链 `txHash` 对齐。
- `completed` 只在 MUSD 发放和 Ledger 上账完成后出现。
- 源链与 settlement 展示严格分离。
- WS 故障不阻断 HTTP；WS 广播失败不阻断入金主流程。
- History 恢复用户级鉴权后，跨账户查询被拒绝。

## 9. 前端交付 Definition of Done

以下项目必须全部满足，前端对接才可标记完成：

- [ ] 使用 HTTP 完成首屏、刷新、分页和断线补偿。
- [ ] 使用 `useDepositSubscription` 或等价实现完成 Privy WS 认证。
- [ ] 未手工订阅任何 `deposits:*` 频道，未把 token 放入 URL 或日志。
- [ ] 以 `depositId` 聚合，状态只能 `detected -> confirming -> completed` 单向前进。
- [ ] WS 原子金额与 HTTP 展示金额分开存储，未使用浮点数做金额运算。
- [ ] completed 和 WS 重连认证成功后均会刷新 HTTP 第一页。
- [ ] WS 失败时 HTTP 历史仍可使用，已有列表不会被清空。
- [ ] 正确展示 source chain/token/txHash，未被 settlement 字段覆盖。
- [ ] loading、empty、HTTP error、WS offline、unbound account 状态均有 UI 处理。
- [ ] 本文第 7 节前端测试与第 8 节联合验收全部通过。
- [ ] History 用户级鉴权恢复并通过跨账户负向测试后，方可进入生产发布。

## 10. 禁止实现清单

- 禁止只监听 WS、不调用 History。
- 禁止让用户输入或 URL query 决定 `accountId`。
- 禁止自行构造或订阅 `deposits:<accountId>`。
- 禁止使用 `txHash` 或 `eventId` 替代 `depositId` 聚合生命周期。
- 禁止用 WS 原子金额覆盖 HTTP 展示金额。
- 禁止用 JavaScript 浮点数计算资金金额。
- 禁止在重连时复用过期 Privy token。
- 禁止因 WS 离线清空 HTTP 历史或阻塞页面。
- 禁止展示 settlement chain/token 作为用户实际充值来源。
