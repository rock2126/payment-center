/**
 * DeBridge 订单监控路由
 * 
 * 功能：
 * 1. 接收前端提交的跨链订单
 * 2. 保存订单信息到 KV
 * 3. 定时任务轮询订单状态
 * 4. 订单完成后自动充值用户余额
 */

import { Hono } from 'hono'
import type { Context } from 'hono'
import { timingSafeEqualStr, logAdminAudit } from '../utils/admin-auth'
import { verifyServiceKey } from '../middleware/service-auth'

// Solana base58 address pattern (32-44 alphanumeric chars, no 0/O/I/l)
const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/**
 * Admin auth guard for debridge-monitor management endpoints.
 * Accepts the same X-API-Key / Authorization Bearer as requireAdminAuth in index.ts.
 */
async function requireAdmin(c: Context, next: () => Promise<void>): Promise<Response | void> {
  const requiredKey = (c.env as any).ADMIN_API_KEY;
  if (!requiredKey) {
    return c.json({ error: 'Admin API not available' }, 503);
  }
  const provided = c.req.header('X-API-Key') ||
    c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
  const equal = timingSafeEqualStr(provided, requiredKey);
  await logAdminAudit(
    { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: (c.env as any).D1_SAFEHERON_DATABASE },
    provided, equal ? 'allow' : 'deny',
  );
  if (!equal) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  return next();
}

interface BridgeOrder {
  orderId: string              // DeBridge 订单 ID
  toAddress: string            // Solana PDA 地址
  amount: string               // 金额（最小单位）
  token: string                // 代币类型（USDT/USDC）
  chain: string                // 源链（Tron→Ethereum, Ethereum→Solana）
  userId?: string              // 用户 ID（从 Privy token 获取）
  status: 'pending' | 'fulfilled' | 'failed'
  createdAt: number            // 创建时间戳
  updatedAt: number            // 更新时间戳
  retryCount: number           // 重试次数
  lastError?: string           // 最后一次错误信息
}

interface DeBridgeOrderStatus {
  orderId: string
  status: 'Created' | 'Fulfilled' | 'SentUnlock' | 'ClaimedUnlock' | 'OrderCancelled'
  externalCallState?: string
  orderStruct: {
    makerOrderNonce: number
    makerSrc: string
    giveOffer: {
      chainId: number
      tokenAddress: string
      amount: string
    }
    receiverDst: string
    takeOffer: {
      chainId: number
      tokenAddress: string
      amount: string
    }
    givePatchAuthoritySrc: string
    orderAuthorityAddressDst: string
    allowedTakerDst: string
    allowedCancelBeneficiarySrc: string | null
    externalCall: any | null
  }
  createdAt?: string
  fulfilledAt?: string
}

const DEBRIDGE_API_BASE = 'https://api.dln.trade/v1.0'
const KV_PREFIX = 'BRIDGE_ORDER'
const PENDING_ORDERS_KEY = 'BRIDGE_PENDING_ORDERS'
const MAX_RETRY_COUNT = 20 // 最多轮询 20 次（约 10 分钟）

const app = new Hono()

// ── 🔒 路由级鉴权（必须在所有 route handler 之前声明）─────────────────────────────
//
// Hono 忽略注册在 route 之后的中间件，因此这段必须紧跟 new Hono() 之后。
//
// index.ts 的挂载点（app.route('/api/debridge-monitor', ...)）没有任何中间件。
// /submit、/check、/reset/:orderId 早先各自挂了 requireAdmin（保留，纵深防御），
// 但 GET /status/:orderId 是匿名的：orderId 是全局可枚举的 DeBridge 订单号，
// 任何人都能拿它读出别人的 toAddress / 金额 / userId。整个 router 都是运维/内部语义，
// 统一要求服务间 key（TRADE_SERVICE_API_KEY）或 ADMIN_API_KEY。
//
// cron 不受影响：cron 直接 import checkPendingOrders 函数调用，不经过 HTTP。
app.use('*', async (c: Context, next) => {
  if (!(await verifyServiceKey(c))) {
    return c.json({ success: false, code: 401, msg: 'Unauthorized' }, 401);
  }
  return next();
})

/**
 * 接收订单 - 前端创建跨链订单后立即调用
 * GET /api/debridge-monitor/submit?orderId=xxx&toAddress=xxx&amount=xxx&token=xxx&chain=xxx
 * 需要 Admin 鉴权
 */
app.get('/submit', requireAdmin, async (c: Context) => {
  try {
    const { orderId, toAddress, amount, token, chain } = c.req.query()

    // 参数验证
    if (!orderId || !toAddress || !amount || !token || !chain) {
      return c.json({
        success: false,
        code: 400,
        msg: '缺少必需参数'
      }, 400)
    }

    console.log('[DeBridge Monitor] Received new order:', {
      orderId,
      toAddress,
      amount,
      token,
      chain
    })

    // 可选：从 Privy token 获取用户 ID
    // const userId = c.get('userId') // 需要 Privy auth middleware

    const order: BridgeOrder = {
      orderId,
      toAddress,
      amount,
      token,
      chain,
      status: 'pending',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      retryCount: 0
    }

    // 保存订单到 KV
    const kv = c.env.stateStore
    if (!kv) {
      throw new Error('KV namespace not available')
    }

    const orderKey = `${KV_PREFIX}:${orderId}`
    await kv.put(orderKey, JSON.stringify(order), {
      expirationTtl: 86400 * 3 // 3 天后过期
    })

    // 添加到待处理订单列表
    const pendingOrdersRaw = await kv.get(PENDING_ORDERS_KEY)
    const pendingOrders: string[] = pendingOrdersRaw ? JSON.parse(pendingOrdersRaw) : []
    
    if (!pendingOrders.includes(orderId)) {
      pendingOrders.push(orderId)
      await kv.put(PENDING_ORDERS_KEY, JSON.stringify(pendingOrders), {
        expirationTtl: 86400 * 3
      })
      console.log(`[DeBridge Monitor] 📝 Updated pending list in KV: ${PENDING_ORDERS_KEY}`)
    } else {
      console.log(`[DeBridge Monitor] ⚠️ Order already in pending list: ${orderId}`)
    }

    console.log(`[DeBridge Monitor] ✅ Order saved: ${orderId}`)
    console.log(`[DeBridge Monitor] Total pending orders: ${pendingOrders.length}`)
    console.log(`[DeBridge Monitor] Pending order IDs:`, pendingOrders)

    return c.json({
      success: true,
      code: 200,
      msg: '订单已提交，后端将自动监控并充值',
      data: {
        orderId,
        status: 'pending',
        estimatedTime: '2-10 minutes'
      }
    })
  } catch (error: any) {
    console.error('[DeBridge Monitor] Failed to submit order:', error)
    return c.json({
      success: false,
      code: 500,
      msg: error.message || '提交订单失败'
    }, 500)
  }
})

/**
 * 查询订单状态
 * GET /api/debridge-monitor/status/:orderId
 */
app.get('/status/:orderId', async (c: Context) => {
  try {
    const orderId = c.req.param('orderId')
    if (!orderId) {
      return c.json({ success: false, code: 400, msg: '缺少 orderId' }, 400)
    }
    const kv = c.env.stateStore

    if (!kv) {
      throw new Error('KV namespace not available')
    }

    const orderKey = `${KV_PREFIX}:${orderId}`
    const orderRaw = await kv.get(orderKey)

    if (!orderRaw) {
      return c.json({
        success: false,
        code: 404,
        msg: '订单不存在'
      }, 404)
    }

    const order: BridgeOrder = JSON.parse(orderRaw)

    // 如果订单已完成，查询 DeBridge 获取实际到账金额
    let actualAmount: string | null = null
    if (order.status === 'fulfilled') {
      const debridgeStatus = await queryDeBridgeOrder(orderId)
      if (debridgeStatus && debridgeStatus.orderStruct?.takeOffer?.amount) {
        actualAmount = debridgeStatus.orderStruct.takeOffer.amount
      }
    }

    return c.json({
      success: true,
      code: 200,
      data: {
        ...order,
        actualAmount // 实际到账金额（仅当订单完成时可用）
      }
    })
  } catch (error: any) {
    console.error('[DeBridge Monitor] Failed to query order:', error)
    return c.json({
      success: false,
      code: 500,
      msg: error.message || '查询订单失败'
    }, 500)
  }
})

/**
 * 手动触发订单检查（仅限内部服务，需 Admin 鉴权）
 * POST /api/debridge-monitor/check
 */
app.post('/check', requireAdmin, async (c: Context) => {
  try {
    const result = await checkPendingOrders(c.env)
    return c.json({
      success: true,
      code: 200,
      data: result
    })
  } catch (error: any) {
    console.error('[DeBridge Monitor] Manual check failed:', error)
    return c.json({
      success: false,
      code: 500,
      msg: error.message || '检查订单失败'
    }, 500)
  }
})

/**
 * 重置订单状态为 pending（仅限内部运维，需 Admin 鉴权）
 * POST /api/debridge-monitor/reset/:orderId
 */
app.post('/reset/:orderId', requireAdmin, async (c: Context) => {
  try {
    const { orderId } = c.req.param()
    const kv = c.env.stateStore

    if (!kv) {
      throw new Error('KV namespace not available')
    }

    const orderKey = `${KV_PREFIX}:${orderId}`
    const orderRaw = await kv.get(orderKey)

    if (!orderRaw) {
      return c.json({
        success: false,
        code: 404,
        msg: '订单不存在'
      }, 404)
    }

    const order: BridgeOrder = JSON.parse(orderRaw)
    
    // 重置为 pending 状态
    order.status = 'pending'
    order.retryCount = 0
    order.lastError = undefined
    order.updatedAt = Date.now()
    
    await kv.put(orderKey, JSON.stringify(order), {
      expirationTtl: 86400 * 3 // 保持 3 天 TTL
    })

    console.log(`[DeBridge Monitor] ✅ Order reset to pending: ${orderId}`)

    return c.json({
      success: true,
      code: 200,
      msg: '订单已重置为 pending 状态',
      data: order
    })
  } catch (error: any) {
    console.error('[DeBridge Monitor] Failed to reset order:', error)
    return c.json({
      success: false,
      code: 500,
      msg: error.message || '重置订单失败'
    }, 500)
  }
})

/**
 * 核心函数：检查所有待处理订单
 * 由 Cloudflare Cron Trigger 定时调用
 */
export async function checkPendingOrders(env: any) {
  const kv = env.stateStore
  if (!kv) {
    throw new Error('KV namespace not available')
  }

  console.log('[DeBridge Monitor] 🔍 Starting order check...')
  console.log(`[DeBridge Monitor] KV key for pending orders: ${PENDING_ORDERS_KEY}`)

  // 获取待处理订单列表
  const pendingOrdersRaw = await kv.get(PENDING_ORDERS_KEY)
  console.log(`[DeBridge Monitor] Raw pending orders data:`, pendingOrdersRaw)
  
  if (!pendingOrdersRaw) {
    console.log('[DeBridge Monitor] No pending orders found in KV')
    return { checked: 0, fulfilled: 0, failed: 0, stillPending: 0 }
  }

  const pendingOrderIds: string[] = JSON.parse(pendingOrdersRaw)
  console.log(`[DeBridge Monitor] Found ${pendingOrderIds.length} pending orders`)
  console.log(`[DeBridge Monitor] Pending order IDs:`, pendingOrderIds)

  let checked = 0
  let fulfilled = 0
  let failed = 0

  for (const orderId of pendingOrderIds) {
    try {
      const orderKey = `${KV_PREFIX}:${orderId}`
      const orderRaw = await kv.get(orderKey)

      if (!orderRaw) {
        console.warn(`[DeBridge Monitor] ⚠️ Order not found: ${orderId}`)
        continue
      }

      const order: BridgeOrder = JSON.parse(orderRaw)
      checked++

      // 跳过已完成或失败的订单
      if (order.status !== 'pending') {
        console.log(`[DeBridge Monitor] Skip non-pending order: ${orderId} (${order.status})`)
        continue
      }

      // 查询 DeBridge 订单状态
      console.log(`[DeBridge Monitor] 📡 Checking order: ${orderId} (attempt ${order.retryCount + 1})`)
      
      const debridgeStatus = await queryDeBridgeOrder(orderId)

      if (!debridgeStatus) {
        // DeBridge API 查询失败，增加重试次数
        order.retryCount++
        order.updatedAt = Date.now()
        await kv.put(orderKey, JSON.stringify(order), {
          expirationTtl: 86400 * 3 // 保持 3 天 TTL
        })
        console.warn(`[DeBridge Monitor] ⚠️ DeBridge API failed, retry count: ${order.retryCount}`)
        continue
      }

      console.log(`[DeBridge Monitor] DeBridge status: ${debridgeStatus.status}`)
      console.log(`[DeBridge Monitor] Full DeBridge response:`, JSON.stringify(debridgeStatus, null, 2))

      // 检查订单是否完成
      if (debridgeStatus.status === 'Fulfilled' || debridgeStatus.status === 'SentUnlock' || debridgeStatus.status === 'ClaimedUnlock') {
        console.log(`[DeBridge Monitor] ✅ Order fulfilled: ${orderId}`)
        const actualAmount = debridgeStatus.orderStruct.takeOffer.amount
        console.log(`[DeBridge Monitor] Actual amount: ${actualAmount}`)

        // 🔥 自动调用充值 API
        try {
          // Validate toAddress (must be a valid Solana base58 address from KV)
          // and actualAmount (must be a non-negative integer string) before
          // embedding them in the URL to prevent SSRF / parameter injection.
          if (!SOLANA_ADDRESS_RE.test(order.toAddress)) {
            throw new Error(`Invalid toAddress format: ${order.toAddress}`);
          }
          const numericAmount = BigInt(actualAmount); // throws if not a valid integer
          if (numericAmount <= 0n) {
            throw new Error(`Invalid amount: ${actualAmount}`);
          }
          const safeToAddress = encodeURIComponent(order.toAddress);
          const safeAmount = numericAmount.toString(); // stripped to pure digits
          const rechargeUrl = `https://client-test.mullet.top/api/trade-solana/recharge/swap?toAddress=${safeToAddress}&amount=${safeAmount}`
          console.log(`[DeBridge Monitor] 📡 Calling recharge API:`, rechargeUrl)
          
          const rechargeResponse = await fetch(rechargeUrl, {
            method: 'GET',
            signal: AbortSignal.timeout(10000) // 10秒超时，充值可能需要更长时间
          })

          if (rechargeResponse.ok) {
            const rechargeData = await rechargeResponse.json()
            console.log(`[DeBridge Monitor] ✅ Auto-recharge successful:`, rechargeData)
            order.status = 'fulfilled'
            fulfilled++
          } else {
            const errorText = await rechargeResponse.text()
            console.error(`[DeBridge Monitor] ❌ Recharge API failed: ${rechargeResponse.status}`, errorText)
            order.status = 'failed'
            order.lastError = `Recharge API error: ${rechargeResponse.status}`
            failed++
          }
        } catch (rechargeError: any) {
          console.error(`[DeBridge Monitor] ❌ Recharge request failed:`, rechargeError)
          order.status = 'failed'
          order.lastError = `Recharge failed: ${rechargeError.message}`
          failed++
        }

        order.updatedAt = Date.now()
        await kv.put(orderKey, JSON.stringify(order), {
          expirationTtl: 86400 * 3 // 保持 3 天 TTL
        })
      } else if (debridgeStatus.status === 'OrderCancelled') {
        console.error(`[DeBridge Monitor] ❌ Order cancelled: ${orderId}`)
        order.status = 'failed'
        order.lastError = 'Order cancelled on DeBridge'
        order.updatedAt = Date.now()
        await kv.put(orderKey, JSON.stringify(order), {
          expirationTtl: 86400 * 3 // 保持 3 天 TTL
        })
        failed++
      } else {
        // 订单仍在处理中
        order.retryCount++
        order.updatedAt = Date.now()
        await kv.put(orderKey, JSON.stringify(order), {
          expirationTtl: 86400 * 3 // 保持 3 天 TTL
        })
        console.log(`[DeBridge Monitor] ⏳ Order still pending: ${orderId} (status: ${debridgeStatus.status})`)
      }
    } catch (error: any) {
      console.error(`[DeBridge Monitor] Error processing order ${orderId}:`, error)
      failed++
    }
  }

  // 更新待处理订单列表（移除已完成和失败的）
  const stillPending: string[] = []
  for (const id of pendingOrderIds) {
    const orderRaw = await kv.get(`${KV_PREFIX}:${id}`)
    if (!orderRaw) {
      console.log(`[DeBridge Monitor] 🗑️ Removing missing order from pending list: ${id}`)
      continue
    }
    const order: BridgeOrder = JSON.parse(orderRaw)
    if (order.status === 'pending') {
      stillPending.push(id)
    } else {
      console.log(`[DeBridge Monitor] 🗑️ Removing ${order.status} order from pending list: ${id}`)
    }
  }

  // 只在列表真的有变化时才更新（避免覆盖其他进程的写入）
  if (stillPending.length !== pendingOrderIds.length) {
    console.log(`[DeBridge Monitor] 📝 Updating pending list: ${pendingOrderIds.length} -> ${stillPending.length}`)
    await kv.put(PENDING_ORDERS_KEY, JSON.stringify(stillPending), {
      expirationTtl: 86400 * 3 // 保持 3 天 TTL
    })
  } else {
    console.log(`[DeBridge Monitor] ⏭️ Pending list unchanged, skip update`)
  }

  const summary = { checked, fulfilled, failed, stillPending: stillPending.length }
  console.log('[DeBridge Monitor] 📊 Check summary:', summary)
  return summary
}

/**
 * 查询 DeBridge 订单状态
 */
async function queryDeBridgeOrder(orderId: string): Promise<DeBridgeOrderStatus | null> {
  try {
    const response = await fetch(`${DEBRIDGE_API_BASE}/dln/order/${orderId}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      }
    })

    if (!response.ok) {
      console.error(`[DeBridge API] Error: ${response.status} ${response.statusText}`)
      return null
    }

    const data: DeBridgeOrderStatus = await response.json()
    return data
  } catch (error: any) {
    console.error('[DeBridge API] Request failed:', error)
    return null
  }
}

export default app
