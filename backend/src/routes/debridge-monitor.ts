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
  status: 'Created' | 'Fulfilled' | 'SentUnlock' | 'OrderCancelled' | 'ClaimedUnlock'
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

/**
 * 接收订单 - 前端创建跨链订单后立即调用
 * GET /api/debridge-monitor/submit?orderId=xxx&toAddress=xxx&amount=xxx&token=xxx&chain=xxx
 */
app.get('/submit', async (c: Context) => {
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
    const kv = c.env.KV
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
    }

    console.log(`[DeBridge Monitor] ✅ Order saved: ${orderId}`)
    console.log(`[DeBridge Monitor] Total pending orders: ${pendingOrders.length}`)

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
    const { orderId } = c.req.param()
    const kv = c.env.KV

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

    return c.json({
      success: true,
      code: 200,
      data: order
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
 * 手动触发订单检查（用于测试）
 * POST /api/debridge-monitor/check
 */
app.post('/check', async (c: Context) => {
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
 * 核心函数：检查所有待处理订单
 * 由 Cloudflare Cron Trigger 定时调用
 */
export async function checkPendingOrders(env: any) {
  const kv = env.KV
  if (!kv) {
    throw new Error('KV namespace not available')
  }

  console.log('[DeBridge Monitor] 🔍 Starting order check...')

  // 获取待处理订单列表
  const pendingOrdersRaw = await kv.get(PENDING_ORDERS_KEY)
  if (!pendingOrdersRaw) {
    console.log('[DeBridge Monitor] No pending orders')
    return { checked: 0, fulfilled: 0, failed: 0 }
  }

  const pendingOrderIds: string[] = JSON.parse(pendingOrdersRaw)
  console.log(`[DeBridge Monitor] Found ${pendingOrderIds.length} pending orders`)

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

      // 检查重试次数
      if (order.retryCount >= MAX_RETRY_COUNT) {
        console.error(`[DeBridge Monitor] ❌ Order exceeded max retries: ${orderId}`)
        order.status = 'failed'
        order.lastError = 'Exceeded max retry count'
        order.updatedAt = Date.now()
        await kv.put(orderKey, JSON.stringify(order))
        failed++
        continue
      }

      // 查询 DeBridge 订单状态
      console.log(`[DeBridge Monitor] 📡 Checking order: ${orderId} (attempt ${order.retryCount + 1}/${MAX_RETRY_COUNT})`)
      
      const debridgeStatus = await queryDeBridgeOrder(orderId)

      if (!debridgeStatus) {
        // DeBridge API 查询失败，增加重试次数
        order.retryCount++
        order.updatedAt = Date.now()
        await kv.put(orderKey, JSON.stringify(order))
        console.warn(`[DeBridge Monitor] ⚠️ DeBridge API failed, retry count: ${order.retryCount}`)
        continue
      }

      console.log(`[DeBridge Monitor] DeBridge status: ${debridgeStatus.status}`)
      console.log(`[DeBridge Monitor] Full DeBridge response:`, JSON.stringify(debridgeStatus, null, 2))

      // 检查订单是否完成
      if (debridgeStatus.status === 'Fulfilled' || debridgeStatus.status === 'SentUnlock') {
        console.log(`[DeBridge Monitor] ✅ Order fulfilled: ${orderId}`)

        // 调用充值逻辑
        const rechargeSuccess = await processRecharge(env, order, debridgeStatus)

        if (rechargeSuccess) {
          order.status = 'fulfilled'
          order.updatedAt = Date.now()
          await kv.put(orderKey, JSON.stringify(order))
          fulfilled++
          console.log(`[DeBridge Monitor] 💰 Recharge completed for order: ${orderId}`)
        } else {
          // 充值失败，增加重试次数
          order.retryCount++
          order.lastError = 'Recharge failed'
          order.updatedAt = Date.now()
          await kv.put(orderKey, JSON.stringify(order))
          console.error(`[DeBridge Monitor] ❌ Recharge failed for order: ${orderId}`)
        }
      } else if (debridgeStatus.status === 'OrderCancelled') {
        console.error(`[DeBridge Monitor] ❌ Order cancelled: ${orderId}`)
        order.status = 'failed'
        order.lastError = 'Order cancelled on DeBridge'
        order.updatedAt = Date.now()
        await kv.put(orderKey, JSON.stringify(order))
        failed++
      } else {
        // 订单仍在处理中
        order.retryCount++
        order.updatedAt = Date.now()
        await kv.put(orderKey, JSON.stringify(order))
        console.log(`[DeBridge Monitor] ⏳ Order still pending: ${orderId} (status: ${debridgeStatus.status})`)
      }
    } catch (error: any) {
      console.error(`[DeBridge Monitor] Error processing order ${orderId}:`, error)
      failed++
    }
  }

  // 更新待处理订单列表（移除已完成和失败的）
  const stillPending = pendingOrderIds.filter(async (id) => {
    const orderRaw = await kv.get(`${KV_PREFIX}:${id}`)
    if (!orderRaw) return false
    const order: BridgeOrder = JSON.parse(orderRaw)
    return order.status === 'pending'
  })

  await kv.put(PENDING_ORDERS_KEY, JSON.stringify(stillPending))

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

/**
 * 处理充值逻辑
 * 调用现有的 /api/trade-solana/recharge/swap 接口
 */
async function processRecharge(env: any, order: BridgeOrder, debridgeStatus: DeBridgeOrderStatus): Promise<boolean> {
  try {
    console.log('[DeBridge Monitor] 💰 Processing recharge:', {
      orderId: order.orderId,
      toAddress: order.toAddress,
      amount: order.amount,
      token: order.token,
      takeOfferAmount: debridgeStatus.orderStruct.takeOffer.amount
    })

    // 使用 DeBridge 返回的实际到账金额（更准确）
    const actualAmount = debridgeStatus.orderStruct.takeOffer.amount
    console.log('[DeBridge Monitor] Using amount:', actualAmount)

    // 构建充值 URL
    const rechargeUrl = `https://client-test.mullet.top/api/trade-solana/recharge/swap?toAddress=${order.toAddress}&amount=${actualAmount}`

    console.log('[DeBridge Monitor] 📡 Calling recharge API:', rechargeUrl)

    const response = await fetch(rechargeUrl, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; Cloudflare-Worker/1.0)',
        'Host': 'client-test.mullet.top',
        'Accept': '*/*',
        'Connection': 'keep-alive'
      }
    })

    if (!response.ok) {
      const errorText = await response.text()
      console.error('[DeBridge Monitor] Recharge API error:', {
        status: response.status,
        statusText: response.statusText,
        url: rechargeUrl,
        error: errorText
      })
      return false
    }

    const result = await response.json()
    console.log('[DeBridge Monitor] Recharge API response:', result)

    if (result.code === 200 && result.success === true) {
      console.log('[DeBridge Monitor] ✅ Recharge successful')
      return true
    } else {
      console.error('[DeBridge Monitor] Recharge API returned error:', result.msg)
      return false
    }
  } catch (error: any) {
    console.error('[DeBridge Monitor] Recharge failed:', error)
    return false
  }
}

export default app
