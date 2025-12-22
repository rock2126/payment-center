/**
 * DeBridge 跨链桥接路由
 * 
 * 功能：
 * 1. /consolidate - 创建归集订单（非 Solana → Solana USDC）
 * 2. /withdraw - 创建出金订单（Solana USDC → 目标链）
 * 3. /estimate - 预估桥接费用
 * 4. /status/:orderId - 查询订单状态
 * 5. /orders - 查询用户的桥接订单列表
 * 6. /check-pending - Cron 调用检查待处理订单
 * 
 * 集成说明：
 * - 归集：由 Cobo Webhook 触发，收到充值后自动创建桥接订单
 * - 出金：由用户手动发起，从 Solana USDC 桥接到目标链
 * - 订单监控：通过 Cron Trigger (每分钟) 轮询 DeBridge 订单状态
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, desc, sql } from 'drizzle-orm';
import * as schema from '../database/cobo-schema';
import {
  getDeBridgeQuote,
  getDeBridgeOrderStatus,
  createConsolidationBridgeOrder,
  createWithdrawalBridgeOrder,
  estimateBridgeFee,
  getSupportedChains,
  parseTokenId,
  formatAmount,
  MIN_BRIDGE_AMOUNT,
  DEBRIDGE_CHAIN_IDS,
  TOKEN_ADDRESSES,
  type BridgeOrder as BridgeOrderType,
} from '../services/debridgeService';

// KV 键前缀
const KV_PREFIX = 'BRIDGE_ORDER';
const PENDING_ORDERS_KEY = 'DEBRIDGE_PENDING_ORDERS';
const MAX_RETRY_COUNT = 30; // 最多轮询 30 次（约 30 分钟）

interface Env {
  D1_COBO_DATABASE?: D1Database;
  KV?: KVNamespace;
}

const app = new Hono<{ Bindings: Env }>();

// ==================== 路由 ====================

/**
 * GET /chains - 获取支持的链列表
 */
app.get('/chains', async (c: Context) => {
  const chains = getSupportedChains();
  return c.json({
    success: true,
    code: 200,
    data: chains,
  });
});

/**
 * POST /estimate - 预估桥接费用
 */
app.post('/estimate', async (c: Context) => {
  try {
    const body = await c.req.json();
    const {
      sourceChain,
      sourceToken,
      sourceAmount,
      destinationChain,
      destinationToken,
      destinationAddress,
      sourceAddress,
    } = body;

    if (!sourceChain || !sourceToken || !sourceAmount || !destinationChain || !destinationToken) {
      return c.json({
        success: false,
        code: 400,
        msg: '缺少必需参数',
      }, 400);
    }

    const estimate = await estimateBridgeFee({
      sourceChain,
      sourceToken,
      sourceAmount,
      destinationChain,
      destinationToken,
      destinationAddress: destinationAddress || 'estimate',
      sourceAddress: sourceAddress || 'estimate',
    });

    return c.json({
      success: true,
      code: 200,
      data: {
        ...estimate,
        estimatedFeeUSD: formatAmount(estimate.estimatedFee),
        estimatedReceiveUSD: formatAmount(estimate.estimatedReceiveAmount),
        estimatedTimeMinutes: Math.ceil(estimate.estimatedTime / 60),
      },
    });
  } catch (error: any) {
    console.error('[DeBridge Route] Estimate error:', error);
    return c.json({
      success: false,
      code: 500,
      msg: error.message || '预估失败',
    }, 500);
  }
});

/**
 * POST /consolidate - 创建归集订单（由 Cobo Webhook 触发）
 * 
 * 请求体：
 * {
 *   userId: string,
 *   sourceChain: string,      // ETH, TRON, BSC, etc.
 *   sourceToken: string,      // USDT, USDC
 *   sourceAmount: string,     // 最小单位
 *   sourceAddress: string,    // Cobo 托管地址
 *   destinationAddress: string, // Solana USDC 接收地址
 *   coboDepositId?: string,
 *   coboTransactionId?: string,
 * }
 */
app.post('/consolidate', async (c: Context) => {
  try {
    const body = await c.req.json();
    const {
      userId,
      sourceChain,
      sourceToken,
      sourceAmount,
      sourceAddress,
      destinationAddress,
      coboDepositId,
      coboTransactionId,
    } = body;

    console.log('[DeBridge Route] Consolidation request:', {
      userId,
      sourceChain,
      sourceToken,
      sourceAmount,
      destinationAddress,
    });

    // 参数验证
    if (!userId || !sourceChain || !sourceToken || !sourceAmount || !destinationAddress) {
      return c.json({
        success: false,
        code: 400,
        msg: '缺少必需参数',
      }, 400);
    }

    // 如果源链是 Solana，无需桥接
    if (sourceChain === 'SOL' || sourceChain === 'Solana') {
      return c.json({
        success: false,
        code: 400,
        msg: 'Solana 充值无需桥接',
      }, 400);
    }

    // 创建桥接订单
    const { quote, order, requiresTwoHop } = await createConsolidationBridgeOrder({
      userId,
      sourceChain,
      sourceToken,
      sourceAmount,
      sourceAddress: sourceAddress || '',
      destinationAddress,
      coboDepositId,
      coboTransactionId,
    });

    if (!quote) {
      // 金额太小，跳过桥接
      console.warn('[DeBridge Route] Skip consolidation - amount too small');
      return c.json({
        success: false,
        code: 400,
        msg: order.lastError || '金额太小，无法桥接',
        data: {
          orderId: order.orderId,
          status: 'skipped',
          reason: 'amount_too_small',
          minimumAmount: '$10 USD',
        },
      }, 400);
    }

    // 保存订单到数据库
    const db = drizzle(c.env.D1_COBO_DATABASE!, { schema });
    
    await db.insert(schema.bridgeOrders).values({
      orderId: order.orderId,
      userId,
      sourceChain,
      sourceToken,
      sourceAmount,
      sourceAddress: sourceAddress || null,
      destinationChain: order.destinationChain,
      destinationToken: order.destinationToken,
      destinationAddress,
      expectedAmount: order.expectedAmount,
      type: 'consolidation',
      status: 'pending',
      isTwoHop: requiresTwoHop,
      firstHopOrderId: requiresTwoHop ? order.orderId : null,
      currentHop: 1,
      coboDepositId: coboDepositId || null,
      coboTransactionId: coboTransactionId || null,
      retryCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();

    // 添加到 KV 待处理列表
    const kv = c.env.KV;
    if (kv) {
      const pendingOrdersRaw = await kv.get(PENDING_ORDERS_KEY);
      const pendingOrders: string[] = pendingOrdersRaw ? JSON.parse(pendingOrdersRaw) : [];
      
      if (!pendingOrders.includes(order.orderId)) {
        pendingOrders.push(order.orderId);
        await kv.put(PENDING_ORDERS_KEY, JSON.stringify(pendingOrders), {
          expirationTtl: 86400 * 7, // 7 天过期
        });
      }
    }

    console.log('[DeBridge Route] ✅ Consolidation order created:', order.orderId);

    return c.json({
      success: true,
      code: 200,
      msg: '归集订单已创建',
      data: {
        orderId: order.orderId,
        sourceChain,
        sourceToken,
        sourceAmount: formatAmount(sourceAmount),
        destinationChain: order.destinationChain,
        destinationToken: order.destinationToken,
        expectedAmount: formatAmount(order.expectedAmount),
        estimatedTime: '2-10 minutes',
        requiresTwoHop,
        txData: quote.tx, // 交易数据，用于 Cobo 发起交易
      },
    });
  } catch (error: any) {
    console.error('[DeBridge Route] Consolidation error:', error);
    return c.json({
      success: false,
      code: 500,
      msg: error.message || '创建归集订单失败',
    }, 500);
  }
});

/**
 * POST /withdraw - 创建出金订单（用户手动发起）
 * 
 * 请求体：
 * {
 *   userId: string,
 *   destinationChain: string,   // ETH, TRON, BSC, etc.
 *   destinationToken: string,   // USDT, USDC
 *   destinationAddress: string, // 用户出金地址
 *   amount: string,             // Solana USDC 金额（最小单位）
 *   sourceAddress: string,      // Solana Cobo 托管地址
 * }
 */
app.post('/withdraw', async (c: Context) => {
  try {
    const body = await c.req.json();
    const {
      userId,
      destinationChain,
      destinationToken,
      destinationAddress,
      amount,
      sourceAddress,
    } = body;

    console.log('[DeBridge Route] Withdrawal request:', {
      userId,
      destinationChain,
      destinationToken,
      amount,
      destinationAddress,
    });

    // 参数验证
    if (!userId || !destinationChain || !destinationToken || !destinationAddress || !amount || !sourceAddress) {
      return c.json({
        success: false,
        code: 400,
        msg: '缺少必需参数',
      }, 400);
    }

    // 如果目标链是 Solana，无需桥接（直接 Cobo 转账）
    if (destinationChain === 'SOL' || destinationChain === 'Solana') {
      return c.json({
        success: false,
        code: 400,
        msg: 'Solana 出金无需桥接，请使用直接转账',
      }, 400);
    }

    // 创建出金桥接订单
    const { quote, order, requiresTwoHop } = await createWithdrawalBridgeOrder({
      userId,
      destinationChain,
      destinationToken,
      destinationAddress,
      amount,
      sourceAddress,
    });

    if (!quote) {
      console.warn('[DeBridge Route] Skip withdrawal - amount too small');
      return c.json({
        success: false,
        code: 400,
        msg: order.lastError || '金额太小，无法桥接',
        data: {
          orderId: order.orderId,
          status: 'skipped',
          reason: 'amount_too_small',
          minimumAmount: '$10 USD',
        },
      }, 400);
    }

    // 保存订单到数据库
    const db = drizzle(c.env.D1_COBO_DATABASE!, { schema });
    
    await db.insert(schema.bridgeOrders).values({
      orderId: order.orderId,
      userId,
      sourceChain: 'SOL',
      sourceToken: 'USDC',
      sourceAmount: amount,
      sourceAddress,
      destinationChain: order.destinationChain,
      destinationToken: order.destinationToken,
      destinationAddress,
      expectedAmount: order.expectedAmount,
      type: 'withdrawal',
      status: 'pending',
      isTwoHop: requiresTwoHop,
      firstHopOrderId: requiresTwoHop ? order.orderId : null,
      currentHop: 1,
      retryCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();

    // 添加到 KV 待处理列表
    const kv = c.env.KV;
    if (kv) {
      const pendingOrdersRaw = await kv.get(PENDING_ORDERS_KEY);
      const pendingOrders: string[] = pendingOrdersRaw ? JSON.parse(pendingOrdersRaw) : [];
      
      if (!pendingOrders.includes(order.orderId)) {
        pendingOrders.push(order.orderId);
        await kv.put(PENDING_ORDERS_KEY, JSON.stringify(pendingOrders), {
          expirationTtl: 86400 * 7,
        });
      }
    }

    console.log('[DeBridge Route] ✅ Withdrawal order created:', order.orderId);

    return c.json({
      success: true,
      code: 200,
      msg: '出金订单已创建',
      data: {
        orderId: order.orderId,
        sourceChain: 'SOL',
        sourceToken: 'USDC',
        sourceAmount: formatAmount(amount),
        destinationChain: order.destinationChain,
        destinationToken: order.destinationToken,
        destinationAddress,
        expectedAmount: formatAmount(order.expectedAmount),
        estimatedTime: requiresTwoHop ? '5-15 minutes' : '2-10 minutes',
        requiresTwoHop,
        txData: quote.tx, // 交易数据，用于 Cobo 发起交易
      },
    });
  } catch (error: any) {
    console.error('[DeBridge Route] Withdrawal error:', error);
    return c.json({
      success: false,
      code: 500,
      msg: error.message || '创建出金订单失败',
    }, 500);
  }
});

/**
 * GET /status/:orderId - 查询单个订单状态
 */
app.get('/status/:orderId', async (c: Context) => {
  try {
    const orderId = c.req.param('orderId');
    
    if (!orderId) {
      return c.json({
        success: false,
        code: 400,
        msg: '缺少订单 ID',
      }, 400);
    }

    // 先查询本地数据库
    const db = drizzle(c.env.D1_COBO_DATABASE!, { schema });
    const localOrder = await db
      .select()
      .from(schema.bridgeOrders)
      .where(eq(schema.bridgeOrders.orderId, orderId))
      .limit(1);

    // 查询 DeBridge 状态
    const debridgeStatus = await getDeBridgeOrderStatus(orderId);

    return c.json({
      success: true,
      code: 200,
      data: {
        localStatus: localOrder[0] || null,
        debridgeStatus,
      },
    });
  } catch (error: any) {
    console.error('[DeBridge Route] Status query error:', error);
    return c.json({
      success: false,
      code: 500,
      msg: error.message || '查询状态失败',
    }, 500);
  }
});

/**
 * GET /orders - 查询用户的桥接订单列表
 */
app.get('/orders', async (c: Context) => {
  try {
    const userId = c.req.query('userId');
    const type = c.req.query('type'); // consolidation | withdrawal
    const status = c.req.query('status'); // pending | fulfilled | failed
    const limit = parseInt(c.req.query('limit') || '20');
    const offset = parseInt(c.req.query('offset') || '0');

    if (!userId) {
      return c.json({
        success: false,
        code: 400,
        msg: '缺少用户 ID',
      }, 400);
    }

    const db = drizzle(c.env.D1_COBO_DATABASE!, { schema });

    // 构建查询条件
    let conditions = [eq(schema.bridgeOrders.userId, userId)];
    
    if (type) {
      conditions.push(eq(schema.bridgeOrders.type, type));
    }
    if (status) {
      conditions.push(eq(schema.bridgeOrders.status, status));
    }

    const orders = await db
      .select()
      .from(schema.bridgeOrders)
      .where(and(...conditions))
      .orderBy(desc(schema.bridgeOrders.createdAt))
      .limit(limit)
      .offset(offset);

    // 获取总数
    const countResult = await db
      .select({ count: sql<number>`count(*)` })
      .from(schema.bridgeOrders)
      .where(and(...conditions));

    return c.json({
      success: true,
      code: 200,
      data: {
        orders,
        total: countResult[0]?.count || 0,
        limit,
        offset,
      },
    });
  } catch (error: any) {
    console.error('[DeBridge Route] Orders query error:', error);
    return c.json({
      success: false,
      code: 500,
      msg: error.message || '查询订单失败',
    }, 500);
  }
});

// ==================== Cron 监控函数 ====================

/**
 * 检查所有待处理的桥接订单
 * 由 Cloudflare Cron Trigger 定时调用
 * 
 * 处理两种状态：
 * 1. pending_quote - 需要获取 DeBridge quote 并执行桥接
 * 2. pending - 已经提交到 DeBridge，等待完成
 */
export async function checkPendingBridgeOrders(env: Env): Promise<{
  checked: number;
  fulfilled: number;
  failed: number;
  stillPending: number;
  quotesProcessed: number;
}> {
  console.log('[DeBridge Monitor] 🔍 Starting bridge order check...');

  const kv = env.KV;
  const db = drizzle(env.D1_COBO_DATABASE!, { schema });

  if (!kv) {
    throw new Error('KV namespace not available');
  }

  let checked = 0;
  let fulfilled = 0;
  let failed = 0;
  let quotesProcessed = 0;

  // ========== 1. 处理 pending_quote 状态的订单（获取 quote 并执行桥接）==========
  console.log('[DeBridge Monitor] 📋 Checking pending_quote orders...');
  
  const pendingQuoteOrders = await db
    .select()
    .from(schema.bridgeOrders)
    .where(eq(schema.bridgeOrders.status, 'pending_quote'))
    .limit(10); // 每次最多处理 10 个

  console.log(`[DeBridge Monitor] Found ${pendingQuoteOrders.length} pending_quote orders`);

  for (const order of pendingQuoteOrders) {
    try {
      console.log(`[DeBridge Monitor] 📡 Processing quote for: ${order.orderId}`);
      
      // 获取 DeBridge quote
      const quote = await getDeBridgeQuote({
        srcChainId: DEBRIDGE_CHAIN_IDS[order.sourceChain as keyof typeof DEBRIDGE_CHAIN_IDS] || 0,
        srcChainTokenIn: TOKEN_ADDRESSES[order.sourceChain]?.[order.sourceToken] || '',
        srcChainTokenInAmount: order.sourceAmount,
        dstChainId: DEBRIDGE_CHAIN_IDS[order.destinationChain as keyof typeof DEBRIDGE_CHAIN_IDS] || DEBRIDGE_CHAIN_IDS.SOLANA,
        dstChainTokenOut: TOKEN_ADDRESSES[order.destinationChain]?.[order.destinationToken] || TOKEN_ADDRESSES.SOL.USDC,
        dstChainTokenOutRecipient: order.destinationAddress,
        srcChainOrderAuthorityAddress: order.sourceAddress || '',
        dstChainOrderAuthorityAddress: order.destinationAddress,
      });

      if (!quote) {
        console.error(`[DeBridge Monitor] ❌ Failed to get quote for: ${order.orderId}`);
        await db
          .update(schema.bridgeOrders)
          .set({
            retryCount: (order.retryCount || 0) + 1,
            lastError: 'Failed to get DeBridge quote',
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, order.orderId));
        
        // 超过重试次数则标记失败
        if ((order.retryCount || 0) >= 5) {
          await db
            .update(schema.bridgeOrders)
            .set({
              status: 'failed',
              lastError: 'Max quote retries exceeded',
              updatedAt: new Date(),
            })
            .where(eq(schema.bridgeOrders.orderId, order.orderId));
          failed++;
        }
        continue;
      }

      console.log(`[DeBridge Monitor] ✅ Quote received for: ${order.orderId}`);
      console.log(`[DeBridge Monitor] Expected output: ${quote.estimation?.dstChainTokenOut?.recommendedAmount || 'unknown'}`);

      // 更新订单状态为 pending（等待执行桥接）
      // 注意：实际执行桥接需要通过 Cobo API 发起转账到 DeBridge 合约
      // 这里暂时只更新 quote 信息，实际执行需要另外处理
      await db
        .update(schema.bridgeOrders)
        .set({
          status: 'pending_execution', // 新状态：等待执行
          expectedAmount: quote.estimation?.dstChainTokenOut?.recommendedAmount || null,
          updatedAt: new Date(),
        })
        .where(eq(schema.bridgeOrders.orderId, order.orderId));

      quotesProcessed++;
      
      // TODO: 通过 Cobo API 发起实际的链上转账
      // 将资金从 Cobo 托管地址转到 DeBridge 合约地址
      console.log(`[DeBridge Monitor] 📝 Order ${order.orderId} ready for execution`);
      console.log(`[DeBridge Monitor] Next step: Transfer ${order.sourceAmount} ${order.sourceToken} to DeBridge contract`);

    } catch (error) {
      console.error(`[DeBridge Monitor] ❌ Error processing quote for ${order.orderId}:`, error);
      await db
        .update(schema.bridgeOrders)
        .set({
          retryCount: (order.retryCount || 0) + 1,
          lastError: String(error),
          updatedAt: new Date(),
        })
        .where(eq(schema.bridgeOrders.orderId, order.orderId));
    }
  }

  // ========== 2. 处理已经提交到 DeBridge 的 pending 订单 ==========
  // 获取待处理订单列表（从 KV）
  const pendingOrdersRaw = await kv.get(PENDING_ORDERS_KEY);
  
  if (!pendingOrdersRaw) {
    console.log('[DeBridge Monitor] No pending orders found in KV');
    return { checked, fulfilled, failed, stillPending: 0, quotesProcessed };
  }

  const pendingOrderIds: string[] = JSON.parse(pendingOrdersRaw);
  console.log(`[DeBridge Monitor] Found ${pendingOrderIds.length} pending orders in KV`);

  for (const orderId of pendingOrderIds) {
    try {
      // 从数据库获取订单详情
      const localOrders = await db
        .select()
        .from(schema.bridgeOrders)
        .where(eq(schema.bridgeOrders.orderId, orderId))
        .limit(1);

      if (localOrders.length === 0 || !localOrders[0]) {
        console.warn(`[DeBridge Monitor] ⚠️ Order not found in DB: ${orderId}`);
        continue;
      }

      const localOrder = localOrders[0];
      checked++;

      // 跳过非 pending 状态的订单
      if (localOrder.status !== 'pending') {
        console.log(`[DeBridge Monitor] Skip non-pending: ${orderId} (${localOrder.status})`);
        continue;
      }

      // 检查重试次数
      if ((localOrder.retryCount || 0) >= MAX_RETRY_COUNT) {
        console.error(`[DeBridge Monitor] ❌ Max retries exceeded: ${orderId}`);
        await db
          .update(schema.bridgeOrders)
          .set({
            status: 'failed',
            lastError: 'Max retries exceeded (30 minutes)',
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, orderId));
        failed++;
        continue;
      }

      // 查询 DeBridge 订单状态
      console.log(`[DeBridge Monitor] 📡 Checking: ${orderId}`);
      const debridgeStatus = await getDeBridgeOrderStatus(orderId);

      if (!debridgeStatus) {
        // API 查询失败，增加重试次数
        await db
          .update(schema.bridgeOrders)
          .set({
            retryCount: (localOrder.retryCount || 0) + 1,
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, orderId));
        console.warn(`[DeBridge Monitor] ⚠️ API failed for ${orderId}, retry`);
        continue;
      }

      console.log(`[DeBridge Monitor] Status: ${debridgeStatus.status}`);

      // 检查是否完成
      if (
        debridgeStatus.status === 'Fulfilled' ||
        debridgeStatus.status === 'SentUnlock' ||
        debridgeStatus.status === 'ClaimedUnlock'
      ) {
        console.log(`[DeBridge Monitor] ✅ Order fulfilled: ${orderId}`);

        const actualAmount = debridgeStatus.orderStruct?.takeOffer?.amount || localOrder.expectedAmount || '0';

        // 更新订单状态
        await db
          .update(schema.bridgeOrders)
          .set({
            status: 'fulfilled',
            actualAmount,
            fulfillTxHash: debridgeStatus.orderId, // DeBridge 不返回具体 tx hash，使用 orderId
            updatedAt: new Date(),
            completedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, orderId));

        fulfilled++;

        // 如果是归集订单，更新用户余额
        if (localOrder.type === 'consolidation') {
          console.log(`[DeBridge Monitor] 📈 Updating user balance for consolidation`);
          
          // 检查是否是两跳桥接的第一跳
          if (localOrder.isTwoHop && localOrder.currentHop === 1) {
            console.log(`[DeBridge Monitor] 🔄 Two-hop bridge: Starting second hop`);
            // TODO: 创建第二跳订单 (BSC → SOL)
            // 这需要等待第一跳资金到账后再发起
          } else {
            // 最终到账，更新用户 Solana USDC 余额
            try {
              if (localOrder.userId) {
                await updateUserBalance(db, localOrder.userId, actualAmount);
                console.log(`[DeBridge Monitor] ✅ User balance updated`);
              }
            } catch (balanceError) {
              console.error(`[DeBridge Monitor] ❌ Failed to update balance:`, balanceError);
            }
          }
        }

        // 如果是出金订单，记录完成
        if (localOrder.type === 'withdrawal') {
          console.log(`[DeBridge Monitor] 💸 Withdrawal completed: ${orderId}`);
          // 可以发送通知给用户
        }

      } else if (debridgeStatus.status === 'OrderCancelled') {
        console.error(`[DeBridge Monitor] ❌ Order cancelled: ${orderId}`);
        
        await db
          .update(schema.bridgeOrders)
          .set({
            status: 'failed',
            lastError: 'Order cancelled on DeBridge',
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, orderId));
        
        failed++;

        // 如果是归集订单被取消，可能需要退款处理
        if (localOrder.type === 'consolidation') {
          console.warn(`[DeBridge Monitor] ⚠️ Consolidation cancelled, may need refund`);
        }

      } else {
        // 订单仍在处理中
        await db
          .update(schema.bridgeOrders)
          .set({
            retryCount: (localOrder.retryCount || 0) + 1,
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, orderId));
        
        console.log(`[DeBridge Monitor] ⏳ Still pending: ${orderId} (${debridgeStatus.status})`);
      }

    } catch (error: any) {
      console.error(`[DeBridge Monitor] Error processing ${orderId}:`, error);
      failed++;
    }
  }

  // 更新待处理订单列表
  const stillPending: string[] = [];
  for (const id of pendingOrderIds) {
    const orders = await db
      .select({ status: schema.bridgeOrders.status })
      .from(schema.bridgeOrders)
      .where(eq(schema.bridgeOrders.orderId, id))
      .limit(1);
    
    if (orders.length > 0 && orders[0]?.status === 'pending') {
      stillPending.push(id);
    }
  }

  if (stillPending.length !== pendingOrderIds.length) {
    console.log(`[DeBridge Monitor] 📝 Updating pending list: ${pendingOrderIds.length} -> ${stillPending.length}`);
    await kv.put(PENDING_ORDERS_KEY, JSON.stringify(stillPending), {
      expirationTtl: 86400 * 7,
    });
  }

  const summary = { checked, fulfilled, failed, stillPending: stillPending.length, quotesProcessed };
  console.log('[DeBridge Monitor] 📊 Summary:', summary);
  return summary;
}

/**
 * 更新用户 Solana USDC 余额
 */
async function updateUserBalance(
  db: ReturnType<typeof drizzle>,
  userId: string,
  amount: string
): Promise<void> {
  const tokenId = 'SOL_USDC';
  const chainId = 'SOL';

  // 查询现有余额
  const existingBalance = await db
    .select()
    .from(schema.userBalances)
    .where(
      and(
        eq(schema.userBalances.userId, userId),
        eq(schema.userBalances.tokenId, tokenId)
      )
    )
    .limit(1);

  if (existingBalance.length > 0 && existingBalance[0]) {
    // 更新余额
    const currentBalance = BigInt(existingBalance[0].balance);
    const addAmount = BigInt(amount);
    const newBalance = (currentBalance + addAmount).toString();

    await db
      .update(schema.userBalances)
      .set({
        balance: newBalance,
        lastUpdated: new Date(),
      })
      .where(
        and(
          eq(schema.userBalances.userId, userId),
          eq(schema.userBalances.tokenId, tokenId)
        )
      );

    console.log(`[DeBridge Monitor] Balance updated: ${existingBalance[0].balance} + ${amount} = ${newBalance}`);
  } else {
    // 创建新余额记录
    await db.insert(schema.userBalances).values({
      userId,
      tokenId,
      chainId,
      balance: amount,
      frozenBalance: '0',
      lastUpdated: new Date(),
    });

    console.log(`[DeBridge Monitor] New balance created: ${amount}`);
  }
}

// ==================== 调试端点 ====================

/**
 * GET /debug/pending - 查看所有待处理订单（仅调试）
 */
app.get('/debug/pending', async (c: Context) => {
  try {
    const kv = c.env.KV;
    if (!kv) {
      return c.json({ error: 'KV not available' }, 500);
    }

    const pendingOrdersRaw = await kv.get(PENDING_ORDERS_KEY);
    const pendingOrders = pendingOrdersRaw ? JSON.parse(pendingOrdersRaw) : [];

    const db = drizzle(c.env.D1_COBO_DATABASE!, { schema });
    const orders = await db
      .select()
      .from(schema.bridgeOrders)
      .where(eq(schema.bridgeOrders.status, 'pending'))
      .orderBy(desc(schema.bridgeOrders.createdAt));

    return c.json({
      success: true,
      data: {
        kvPendingList: pendingOrders,
        dbPendingOrders: orders,
      },
    });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

/**
 * POST /debug/check - 手动触发订单检查（仅调试）
 */
app.post('/debug/check', async (c: Context) => {
  try {
    const result = await checkPendingBridgeOrders(c.env);
    return c.json({
      success: true,
      data: result,
    });
  } catch (error: any) {
    return c.json({ error: error.message }, 500);
  }
});

export default app;
