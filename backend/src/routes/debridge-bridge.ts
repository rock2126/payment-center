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
import * as schema from '../database/privy-schema';
import {
  getDeBridgeQuote,
  getDeBridgeCreateTx,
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
import { CoboHttpClient } from '../services/cobo/http-client';
import { TransactionService } from '../services/cobo/transaction.service';
import {
  recordLedgerEvent,
  completeDeposit,
  freezeBalance,
  deductFrozenBalance,
  reportChannelException,
} from '../services/ledger';
import { issueMusdToUser } from '../services/deposit-issuance';
import { resolveSourceChainInfo, logMusdDepositInsertFailure } from './deposit-monitor';
import {
  checkAndIncrementBridgeLimit,
  checkAndIncrementWithdrawLimit,
  checkSlippage,
} from '../services/riskControl';
import { verifyServiceKey } from '../middleware/service-auth';
import { isInternalServiceCall, assertOwnsTradeAccount } from '../utils/wallet-ownership';
import type { Env } from '../index';

// ─── Bridge sourceAmount 精度归一化 ───────────────────────────────────────────
// 各链稳定币小数位：只有 BSC USDT/USDC 是 18 dec，其余均 6 dec
const BRIDGE_TOKEN_DECIMALS: Record<string, Record<string, number>> = {
  ETH:  { USDT: 6,  USDC: 6  },
  TRON: { USDT: 6,  USDC: 6  },
  BSC:  { USDT: 18, USDC: 18 },
  ARB:  { USDT: 6,  USDC: 6  },
  MATIC:{ USDT: 6,  USDC: 6  },
  BASE: { USDT: 6,  USDC: 6  },
  SOL:  { USDT: 6,  USDC: 6  },
};

/**
 * 将 sourceAmount（源链最小单位）归一化为 MUSD 6 dec 最小单位。
 * 例：BSC USDT 1000 USDT = 1_000 * 10^18，归一化后 = 1_000 * 10^6。
 */
function normalizeSrcToMusd6(rawAmount: string, sourceChain: string, sourceToken: string): bigint {
  const decimals = BRIDGE_TOKEN_DECIMALS[sourceChain]?.[sourceToken] ?? 6;
  const raw = BigInt(rawAmount);
  if (decimals === 6)  return raw;
  if (decimals > 6)    return raw / BigInt(10 ** (decimals - 6));
  return raw * BigInt(10 ** (6 - decimals));
}

// KV 键前缀
const KV_PREFIX = 'BRIDGE_ORDER';
const PENDING_ORDERS_KEY = 'DEBRIDGE_PENDING_ORDERS';
const MAX_RETRY_COUNT = 30; // 最多轮询 30 次（约 30 分钟）

// 链名称到 Cobo chain_id 的映射
const CHAIN_TO_COBO_ID: Record<string, string> = {
  'TRON': 'TRON',
  'ETH': 'ETH',
  'BSC': 'BSC_BNB',
  'ARB': 'ARBITRUM_ETH',
  'MATIC': 'MATIC',
  'BASE': 'BASE_ETH',
  'SOL': 'SOL',
};

/**
 * 将链名称映射到 Cobo API 的 chain_id
 */
function mapToCoboChainId(chain: string): string {
  return CHAIN_TO_COBO_ID[chain] || chain;
}

// 之前这里维护一份和 ../index 里的 Env 各自独立、结构相似但不完全相同的本地副本，
// issueMusdToUser 等接受"真正 Env"的函数被传进这个窄化版本时会报类型不匹配——
// 直接改成 import 同一个 Env，消除重复定义。
const app = new Hono<{
  Bindings: Env;
  Variables: {
    /** 'service' = Java/运营后台内部调用；'user' = 已验签的 Privy 用户 */
    authMode: 'service' | 'user';
    /** authMode === 'user' 时为 Privy token 里的 userId */
    privyUserId?: string;
  };
}>();

// ── 🔒 路由级鉴权（必须在所有 route handler 之前声明）─────────────────────────────
//
// Hono 忽略注册在 route 之后的中间件。修复前本文件唯一的 app.use 挂在 /debug/*（约 1640 行），
// 于是 index.ts 挂载点（无中间件）+ 本文件 = /consolidate 与 /withdraw 完全匿名可达：
//   POST /api/debridge-bridge/consolidate → 入金归集管线的内部调用，无任何第二因子，
//                                           任何人都能凭 body 里的 userId/sourceAddress 造归集单
//   POST /api/debridge-bridge/withdraw    → 真实出金。它的 verifyCode 校验绑定了
//                                           tokenCheck.userId === body.userId（保留，作为第二因子），
//                                           但 OTP 令牌本身可被伪造（另有 agent 在修），
//                                           所以这一层必须先有真正的身份鉴权
//   GET  /status/:orderId、/orders         → 跨用户桥接订单明细
//
// 混合鉴权：内部服务 key（Java 归集/运营后台）或 Privy access token（用户出金/查单）。
// 用 isInternalServiceCall 而不是直接 verifyServiceKey：前端会带 Privy JWT，
// 把 JWT 喂给 verifyServiceKey 会产生 admin-audit deny → Lark 告警刷屏。
//
// /chains 与 /estimate 是纯报价，不含任何用户身份，但一并挡在鉴权后面（无外部匿名用例，
// 且 /estimate 会打 DeBridge 上游，匿名可达等于给别人一个免费放大器）。
// /debug/* 下面那条 verifyServiceKey 中间件保留不动（纵深防御，且它比这里更严格）。
app.use('*', async (c, next) => {
  if (await isInternalServiceCall(c)) {
    c.set('authMode', 'service');
    return next();
  }

  const authHeader = c.req.header('Authorization');
  if (authHeader?.startsWith('Bearer ')) {
    try {
      const { PrivyClient: PrivyServerAuthClient } = await import('@privy-io/server-auth');
      const privy = new PrivyServerAuthClient(c.env.PRIVY_APP_ID || '', c.env.PRIVY_APP_SECRET || '');
      const claims = await privy.verifyAuthToken(authHeader.substring(7));
      if (claims?.userId) {
        c.set('authMode', 'user');
        c.set('privyUserId', claims.userId);
        return next();
      }
    } catch {
      // 落到下面的 401，不泄漏具体原因
    }
  }

  return c.json({ success: false, code: 401, msg: 'Unauthorized' }, 401);
});

/** 仅允许内部服务/运维 key 的端点用：非服务调用返回 403 Response，否则 null。 */
function requireServiceCaller(c: any): Response | null {
  if (c.get('authMode') === 'service') return null;
  return c.json({ success: false, code: 403, msg: '该接口仅限内部服务调用' }, 403);
}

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
  // 🔒 归集是入金管线的内部调用（Cobo webhook / Java 归集器），且 body 里的
  //    userId / sourceAddress / sourceAmount 会直接决定桥接资金的去向，没有任何第二因子。
  //    只允许内部服务 key，登录用户也不行。放在 handler 最顶端，任何解析/副作用之前。
  const denied = requireServiceCaller(c);
  if (denied) return denied;

  try {
    const body = await c.req.json();
    const {
      userId,
      sourceChain: _rawSourceChain,
      sourceToken,
      sourceAmount,
      sourceAddress,
      destinationAddress,
      coboDepositId,
      coboTransactionId,
    } = body;
    // 链名归一化为大写，兼容 SOL / Solana / sol 等
    const sourceChain = ((_rawSourceChain as string) ?? '').toUpperCase();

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

    // 如果源链是 Solana，无需桥接（sourceChain 已归一化为大写）
    if (sourceChain === 'SOL') {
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
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });
    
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
      privyTransactionId: coboTransactionId || null,
      retryCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    }).onConflictDoNothing();

    // 📝 Ledger：入金 Bridge 已启动
    await recordLedgerEvent({
      userId,
      eventType: 'deposit_bridge_started',
      bridgeOrderId: order.orderId,
      chain: sourceChain,
      token: sourceToken,
      amount: sourceAmount,
      metadata: { destinationChain: order.destinationChain, requiresTwoHop, coboDepositId },
      db,
    });

    // 📝 更新待 Bridge 汇总（减少，因为 Bridge 已启动）
    try {
      const existingBridgeSummary = await db
        .select()
        .from(schema.pendingBridgeSummary)
        .where(
          and(
            eq(schema.pendingBridgeSummary.userId, userId),
            eq(schema.pendingBridgeSummary.chain, sourceChain),
            eq(schema.pendingBridgeSummary.token, sourceToken),
            eq(schema.pendingBridgeSummary.address, sourceAddress || '')
          )
        )
        .limit(1);

      if (existingBridgeSummary.length > 0) {
        const cur = existingBridgeSummary[0]!;
        const newAmount = (BigInt(cur.pendingAmount) - BigInt(sourceAmount));
        await db.update(schema.pendingBridgeSummary)
          .set({
            pendingAmount: newAmount > 0n ? newAmount.toString() : '0',
            pendingCount: Math.max(0, (cur.pendingCount ?? 1) - 1),
            lastUpdated: new Date(),
          })
          .where(
            and(
              eq(schema.pendingBridgeSummary.userId, userId),
              eq(schema.pendingBridgeSummary.chain, sourceChain),
              eq(schema.pendingBridgeSummary.token, sourceToken),
              eq(schema.pendingBridgeSummary.address, sourceAddress || '')
            )
          );
      }
    } catch (summaryErr: any) {
      console.warn('[DeBridge] PendingBridgeSummary update failed:', summaryErr);
    }

    // 添加到 KV 待处理列表
    const kv = c.env.stateStore;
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

    // 🔒 身份鉴权第一因子：路由级中间件已确认调用者是「已验签的 Privy 用户」或「内部服务」。
    //    这里再确认 body.userId（tradeAccountId）确实属于该 Privy 用户 —— 否则任何登录用户
    //    都能把别人的 tradeAccountId 填进来出金。（第二因子 verifyCode 见下方，保留不动。）
    if (c.get('authMode') === 'user') {
      const privyUserId = c.get('privyUserId') as string | undefined;
      const owns = await assertOwnsTradeAccount(c.env, privyUserId ?? '', String(userId), 'solana');
      if (!owns.ok) {
        return c.json({ success: false, code: owns.status, msg: owns.msg }, owns.status);
      }

      // 🔒 sourceAddress 归属：services/debridgeService.ts 的 createWithdrawalBridgeOrder
      //    只是把 sourceAddress 原样塞进 DeBridge 报价的 srcChainOrderAuthorityAddress，
      //    完全不校验它属于谁 —— 所以必须在路由这一层查。以 KV 里登记的地址为准，
      //    不信任 body（同 routes/swap-withdrawal.ts 的做法）。
      const walletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${userId}`);
      const ownedAddress = walletId ? await c.env.stateStore?.get(`solana:wallet:address:${walletId}`) : null;
      if (!ownedAddress) {
        return c.json({ success: false, code: 403, msg: '未查询到该账户的 Solana 托管地址，无法校验出金源地址' }, 403);
      }
      // Solana 是 base58，大小写有意义，必须精确比较
      if (ownedAddress !== String(sourceAddress)) {
        return c.json({ success: false, code: 403, msg: '出金源地址不属于当前账户' }, 403);
      }
    }

    // 目标链归一化为大写，兼容 SOL / Solana / sol 等
    const normalizedDstChain = (destinationChain as string)?.toUpperCase();
    if (normalizedDstChain === 'SOL') {
      return c.json({
        success: false,
        code: 400,
        msg: 'Solana 出金无需桥接，请使用直接转账',
      }, 400);
    }

    // 🔒 出金安全验证（OTP 令牌校验，强制要求，且必须与请求的 userId 一致，
    //    防止攻击者用自己账号验证通过后，冒充他人 userId 发起出金）
    const verifyCode = body.verifyCode as string | undefined;
    if (!verifyCode) {
      return c.json({ success: false, code: 401, msg: '缺少安全验证令牌，请先完成 OTP 验证' }, 401);
    }
    {
      const debridgeVerifyDb = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });
      const { validateVerifyCode } = await import('./verify-routes');
      const tokenCheck = await validateVerifyCode(verifyCode, debridgeVerifyDb);
      if (!tokenCheck.valid || tokenCheck.userId !== userId) {
        return c.json({ success: false, code: 401, msg: '安全验证令牌无效或已过期，请重新验证' }, 401);
      }
    }

    // 🔒 大额出金审批
    const { checkApprovalRequired, createApprovalRequest, resolveLargeThreshold } = await import('../services/withdrawalApproval');
    if (checkApprovalRequired(amount, resolveLargeThreshold(c.env as any))) {
      const debridgeApprovalDb = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });
      const draftWithdrawId = `wd_bridge_pending_${Date.now().toString(36)}`;
      const approval = await createApprovalRequest({
        withdrawId: draftWithdrawId,
        userId,
        amount,
        tokenId: 'SOL_USDC',
        chainId: 'SOL',
        toAddress: destinationAddress,
        db: debridgeApprovalDb,
      });
      return c.json({
        success: true,
        requiresApproval: true,
        approvalId: approval.approvalId,
        code: 202,
        msg: `出金金额超过 10,000 USDC 审批限额，已提交人工审批`,
      }, 202);
    }

    // 🔒 风控检查
    const debridgeOut = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });
    const withdrawRisk = await checkAndIncrementWithdrawLimit({
      userId,
      amount,
      destinationAddress,
      db: debridgeOut,
    });
    if (!withdrawRisk.allowed) {
      return c.json({ success: false, code: 429, msg: withdrawRisk.reason }, 429);
    }
    const bridgeRisk = await checkAndIncrementBridgeLimit({
      userId,
      amount,
      destinationAddress,
      db: debridgeOut,
    });
    if (!bridgeRisk.allowed) {
      return c.json({ success: false, code: 429, msg: bridgeRisk.reason }, 429);
    }

    // 创建出金桥接订单（使用归一化的大写链名）
    const { quote, order, requiresTwoHop } = await createWithdrawalBridgeOrder({
      userId,
      destinationChain: normalizedDstChain,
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

    // 检查可用余额 + 冻结
    const dbForWithdraw = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });
    const frozenOk = await freezeBalance({
      userId,
      tokenId: 'SOL_USDC',
      amount,
      withdrawalId: order.orderId,
      db: dbForWithdraw,
    });
    if (!frozenOk) {
      return c.json({ success: false, code: 400, msg: '可用余额不足，无法执行出金' }, 400);
    }

    // 保存订单到数据库
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });
    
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

    // 📝 Ledger：出金 Bridge 已启动
    await recordLedgerEvent({
      userId,
      eventType: 'withdrawal_bridge_started',
      bridgeOrderId: order.orderId,
      chain: 'SOL',
      token: 'USDC',
      amount,
      metadata: { destinationChain: order.destinationChain, destinationToken: order.destinationToken, requiresTwoHop },
      db,
    });

    // 添加到 KV 待处理列表
    const kv = c.env.stateStore;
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
    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });
    const localOrder = await db
      .select()
      .from(schema.bridgeOrders)
      .where(eq(schema.bridgeOrders.orderId, orderId))
      .limit(1);

    // 🔒 orderId 是 DeBridge 全局订单号（可枚举）。登录用户只能看自己的单，
    //    否则拿别人的 orderId 就能读出对方的地址/金额。找不到本地记录时按 404 处理，
    //    不回带 DeBridge 上游数据（避免变成他人订单的探测器）。
    if (c.get('authMode') === 'user') {
      const privyUserId = c.get('privyUserId') as string | undefined;
      const ownerId = localOrder[0]?.userId;
      if (!ownerId) {
        return c.json({ success: false, code: 404, msg: '订单不存在' }, 404);
      }
      const owns = await assertOwnsTradeAccount(c.env, privyUserId ?? '', String(ownerId), 'solana');
      if (!owns.ok) {
        return c.json({ success: false, code: 404, msg: '订单不存在' }, 404);
      }
    }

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

    // 🔒 query 里的 userId 必须属于调用者本人（登录用户不能拿别人的 userId 查单）。
    //    内部服务调用按传入值查（可信调用方）。
    if (c.get('authMode') === 'user') {
      const privyUserId = c.get('privyUserId') as string | undefined;
      const owns = await assertOwnsTradeAccount(c.env, privyUserId ?? '', String(userId), 'solana');
      if (!owns.ok) {
        return c.json({ success: false, code: owns.status, msg: owns.msg }, owns.status);
      }
    }

    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });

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

  const kv = env.stateStore;
  const db = drizzle(env.D1_SAFEHERON_DATABASE!, { schema });

  if (!kv) {
    throw new Error('KV namespace not available');
  }

  let checked = 0;
  let fulfilled = 0;
  let failed = 0;
  let quotesProcessed = 0;

  // ========== 1. 处理 pending_quote 状态的订单（获取 quote 并执行桥接）==========
  console.log('[DeBridge Monitor] 📋 Checking pending_quote orders...');
  
  // 初始化 Cobo 服务（用于执行合约调用）
  let transactionService: TransactionService | null = null;
  if (env.COBO_API_KEY && env.COBO_API_SECRET && env.D1_SAFEHERON_DATABASE) {
    const baseUrl = env.COBO_ENV === 'development' 
      ? 'https://api.dev.cobo.com/v2'
      : 'https://api.cobo.com/v2';
    const httpClient = new CoboHttpClient({
      apiKey: env.COBO_API_KEY,
      apiSecret: env.COBO_API_SECRET,
      baseUrl,
    });
    transactionService = new TransactionService(httpClient, env.D1_SAFEHERON_DATABASE);
    console.log('[DeBridge Monitor] ✅ Cobo TransactionService initialized');
  } else {
    console.warn('[DeBridge Monitor] ⚠️ Cobo API not configured, bridge execution will be skipped');
  }
  
  const pendingQuoteOrders = await db
    .select()
    .from(schema.bridgeOrders)
    .where(eq(schema.bridgeOrders.status, 'pending_quote'))
    .limit(10); // 每次最多处理 10 个

  console.log(`[DeBridge Monitor] Found ${pendingQuoteOrders.length} pending_quote orders`);

  for (const order of pendingQuoteOrders) {
    try {
      console.log(`[DeBridge Monitor] 📡 Processing quote for: ${order.orderId}`);
      
      const srcChainId = DEBRIDGE_CHAIN_IDS[order.sourceChain as keyof typeof DEBRIDGE_CHAIN_IDS] || 0;
      const dstChainId = DEBRIDGE_CHAIN_IDS[order.destinationChain as keyof typeof DEBRIDGE_CHAIN_IDS] || DEBRIDGE_CHAIN_IDS.SOLANA;
      
      // 获取目标链的 token 地址，提供默认值
      const dstTokenAddress = TOKEN_ADDRESSES[order.destinationChain]?.[order.destinationToken] 
        || TOKEN_ADDRESSES['SOL']?.['USDC'] 
        || 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // Solana USDC fallback
      
      const srcTokenAddress = TOKEN_ADDRESSES[order.sourceChain]?.[order.sourceToken] || '';
      
      // Step 1: 先获取 quote 检查是否需要 approve（create-tx 不返回 allowance 信息！）
      console.log(`[DeBridge Monitor] 📊 Getting quote to check allowance...`);
      const quoteData = await getDeBridgeQuote({
        srcChainId,
        srcChainTokenIn: srcTokenAddress,
        srcChainTokenInAmount: order.sourceAmount,
        dstChainId,
        dstChainTokenOut: dstTokenAddress,
        dstChainTokenOutRecipient: order.destinationAddress,
        srcChainOrderAuthorityAddress: order.sourceAddress || '',
        dstChainOrderAuthorityAddress: order.destinationAddress,
      });
      
      const allowanceValue = quoteData.tx?.allowanceValue || '0';
      const allowanceTarget = quoteData.tx?.allowanceTarget || '';
      
      console.log(`[DeBridge Monitor] Allowance check: value=${allowanceValue}, target=${allowanceTarget}`);
      
      // 如果需要 approve，先执行 approve
      if (BigInt(allowanceValue) > 0n && allowanceTarget) {
        console.log(`[DeBridge Monitor] 🔑 Token approval required: ${allowanceValue}`);
        
        // 获取用户的 wallet 信息
        const userWallet = await db
          .select()
          .from(schema.coboWallets)
          .where(eq(schema.coboWallets.userId, order.userId))
          .limit(1);

        if (!userWallet.length || !userWallet[0]) {
          console.error(`[DeBridge Monitor] ❌ No wallet found for user: ${order.userId}`);
          await db
            .update(schema.bridgeOrders)
            .set({
              status: 'failed',
              lastError: 'User wallet not found for approval',
              updatedAt: new Date(),
            })
            .where(eq(schema.bridgeOrders.orderId, order.orderId));
          failed++;
          continue;
        }

        const walletId = userWallet[0].walletId;
        const coboChainId = mapToCoboChainId(order.sourceChain);

        // 同 928/1106 行的既有防御：Cobo 未配置时 transactionService 为 null，
        // 之前这里没做判空，需要 approve 的订单在这种情况下会直接抛 null 引用异常。
        if (!transactionService) {
          console.warn(`[DeBridge Monitor] ⚠️ Cobo service not available, skipping approval`);
          await db
            .update(schema.bridgeOrders)
            .set({
              status: 'failed',
              lastError: 'Cobo service not configured (approval required)',
              updatedAt: new Date(),
            })
            .where(eq(schema.bridgeOrders.orderId, order.orderId));
          failed++;
          continue;
        }

        try {
          const approvalResult = await transactionService.approveToken({
            chainId: coboChainId,
            walletId,
            sourceAddress: order.sourceAddress || '',
            tokenAddress: srcTokenAddress,
            spenderAddress: allowanceTarget,
            amount: allowanceValue,
            requestId: `APPROVE-${order.orderId}-${Date.now()}`,
          });
          
          console.log(`[DeBridge Monitor] ✅ Approval submitted: ${approvalResult.coboTransactionId}`);
          
          // 更新订单状态为 pending_approval，等待下一次 Cron 检查 approval 状态
          await db
            .update(schema.bridgeOrders)
            .set({
              status: 'pending_approval',
              privyTransactionId: approvalResult.coboTransactionId,
              expectedAmount: quoteData.estimation?.dstChainTokenOut?.recommendedAmount || null,
              updatedAt: new Date(),
            })
            .where(eq(schema.bridgeOrders.orderId, order.orderId));
          
          quotesProcessed++;
          continue; // 等待 approval 完成后再执行合约调用
          
        } catch (approvalError) {
          console.error(`[DeBridge Monitor] ❌ Approval failed:`, approvalError);
          await db
            .update(schema.bridgeOrders)
            .set({
              retryCount: (order.retryCount || 0) + 1,
              lastError: `Approval failed: ${approvalError}`,
              updatedAt: new Date(),
            })
            .where(eq(schema.bridgeOrders.orderId, order.orderId));
          continue;
        }
      }
      
      // Step 2: 获取 DeBridge create-tx（包含完整的交易数据）
      console.log(`[DeBridge Monitor] 📝 Getting create-tx...`);
      const txData = await getDeBridgeCreateTx({
        srcChainId,
        srcChainTokenIn: srcTokenAddress,
        srcChainTokenInAmount: order.sourceAmount,
        dstChainId,
        dstChainTokenOut: dstTokenAddress,
        dstChainTokenOutRecipient: order.destinationAddress,
        srcChainOrderAuthorityAddress: order.sourceAddress || '',
        dstChainOrderAuthorityAddress: order.destinationAddress,
        prependOperatingExpenses: false,
        srcSlippage: 10, // 10% 滑点容忍度，防止 strictlySwapAndCall 因价格波动 revert
      });

      if (!txData || !txData.tx) {
        console.error(`[DeBridge Monitor] ❌ Failed to get create-tx for: ${order.orderId}`);
        await db
          .update(schema.bridgeOrders)
          .set({
            retryCount: (order.retryCount || 0) + 1,
            lastError: 'Failed to get DeBridge transaction data',
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, order.orderId));
        
        if ((order.retryCount || 0) >= 5) {
          await db
            .update(schema.bridgeOrders)
            .set({
              status: 'failed',
              lastError: 'Max create-tx retries exceeded',
              updatedAt: new Date(),
            })
            .where(eq(schema.bridgeOrders.orderId, order.orderId));
          failed++;
        }
        continue;
      }

      console.log(`[DeBridge Monitor] ✅ Create-tx received for: ${order.orderId}`);
      console.log(`[DeBridge Monitor] DeBridge Order ID: ${txData.orderId}`);
      console.log(`[DeBridge Monitor] Contract address: ${txData.tx.to}`);
      console.log(`[DeBridge Monitor] Expected output: ${txData.estimation?.dstChainTokenOut?.recommendedAmount || 'unknown'}`);

      // 检查是否有 Cobo 服务可用
      if (!transactionService) {
        console.warn(`[DeBridge Monitor] ⚠️ Cobo service not available, skipping execution`);
        await db
          .update(schema.bridgeOrders)
          .set({
            status: 'pending_execution',
            expectedAmount: txData.estimation?.dstChainTokenOut?.recommendedAmount || null,
            lastError: 'Cobo service not configured',
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, order.orderId));
        continue;
      }

      // 获取用户的 wallet 信息
      const userWallet = await db
        .select()
        .from(schema.coboWallets)
        .where(eq(schema.coboWallets.userId, order.userId))
        .limit(1);

      if (!userWallet.length || !userWallet[0]) {
        console.error(`[DeBridge Monitor] ❌ No wallet found for user: ${order.userId}`);
        await db
          .update(schema.bridgeOrders)
          .set({
            status: 'failed',
            lastError: 'User wallet not found',
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, order.orderId));
        failed++;
        continue;
      }

      const walletId = userWallet[0].walletId;
      const sourceAddress = order.sourceAddress || '';

      // 直接执行合约调用（approve 已在 pending_quote 阶段完成）
      const coboChainId = mapToCoboChainId(order.sourceChain);
      
      // DeBridge 返回的 value 是 wei 格式，但 Cobo 期望人类可读格式
      // 需要将 wei 转换为原生代币单位（如 BNB, ETH = 18 decimals）
      const weiValue = txData.tx.value || '0';
      const humanReadableValue = (BigInt(weiValue) / BigInt(10 ** 18)).toString() + 
        '.' + (BigInt(weiValue) % BigInt(10 ** 18)).toString().padStart(18, '0');
      // 移除尾随零
      const cleanValue = parseFloat(humanReadableValue).toString();
      
      console.log(`[DeBridge Monitor] Value conversion: ${weiValue} wei → ${cleanValue} (native token)`);
      
      try {
        const contractResult = await transactionService.callContract({
          chainId: coboChainId,
          walletId,
          sourceAddress,
          contractAddress: txData.tx.to!,
          calldata: txData.tx.data,
          value: cleanValue, // 使用人类可读格式
          requestId: `BRIDGE-${order.orderId}-${Date.now()}`,
          description: `DeBridge: ${order.sourceChain} ${order.sourceToken} → ${order.destinationChain} ${order.destinationToken}`,
        });

        console.log(`[DeBridge Monitor] ✅ Bridge contract call submitted: ${contractResult.coboTransactionId}`);

        // 更新订单状态为 pending（等待 DeBridge 完成）
        // 使用 DeBridge 的 orderId 作为主键
        const newOrderId = txData.orderId || order.orderId;
        
        await db
          .update(schema.bridgeOrders)
          .set({
            orderId: newOrderId, // 更新为 DeBridge orderId
            status: 'pending',
            privyTransactionId: contractResult.coboTransactionId,
            expectedAmount: txData.estimation?.dstChainTokenOut?.recommendedAmount || null,
            retryCount: 0, // 重置重试次数，合约调用成功后重新开始计数
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, order.orderId));

        // 添加到 KV 待处理列表
        const existingPending = await kv.get(PENDING_ORDERS_KEY);
        const pendingList: string[] = existingPending ? JSON.parse(existingPending) : [];
        if (!pendingList.includes(newOrderId)) {
          pendingList.push(newOrderId);
          await kv.put(PENDING_ORDERS_KEY, JSON.stringify(pendingList));
        }

        quotesProcessed++;
        console.log(`[DeBridge Monitor] 🚀 Bridge order ${newOrderId} submitted to DeBridge!`);

      } catch (contractError) {
        console.error(`[DeBridge Monitor] ❌ Contract call failed:`, contractError);
        await db
          .update(schema.bridgeOrders)
          .set({
            retryCount: (order.retryCount || 0) + 1,
            lastError: `Contract call failed: ${contractError}`,
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, order.orderId));
      }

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

  // ========== 1.5. 处理 pending_approval 状态的订单（等待 approval 完成后执行合约调用）==========
  console.log('[DeBridge Monitor] 📋 Checking pending_approval orders...');
  
  const pendingApprovalOrders = await db
    .select()
    .from(schema.bridgeOrders)
    .where(eq(schema.bridgeOrders.status, 'pending_approval'))
    .limit(10);

  console.log(`[DeBridge Monitor] Found ${pendingApprovalOrders.length} pending_approval orders`);

  for (const order of pendingApprovalOrders) {
    try {
      console.log(`[DeBridge Monitor] 📡 Processing approval-completed order: ${order.orderId}`);
      
      // TODO: 检查 Cobo 交易状态确认 approval 已完成
      // 目前简化处理：假设 approval 已完成，直接执行合约调用
      
      // 重新获取 DeBridge 交易数据（而不是从 KV 读取）
      const srcChainId = DEBRIDGE_CHAIN_IDS[order.sourceChain as keyof typeof DEBRIDGE_CHAIN_IDS] || 0;
      const dstChainId = DEBRIDGE_CHAIN_IDS[order.destinationChain as keyof typeof DEBRIDGE_CHAIN_IDS] || DEBRIDGE_CHAIN_IDS.SOLANA;
      const srcTokenAddress = TOKEN_ADDRESSES[order.sourceChain]?.[order.sourceToken] || '';
      const dstTokenAddress = TOKEN_ADDRESSES[order.destinationChain]?.[order.destinationToken] 
        || TOKEN_ADDRESSES['SOL']?.['USDC'] 
        || 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'; // Solana USDC fallback
      
      console.log(`[DeBridge Monitor] 📝 Getting create-tx for order ${order.orderId}...`);
      const createTxData = await getDeBridgeCreateTx({
        srcChainId,
        srcChainTokenIn: srcTokenAddress,
        srcChainTokenInAmount: order.sourceAmount,
        dstChainId,
        dstChainTokenOut: dstTokenAddress,
        dstChainTokenOutRecipient: order.destinationAddress,
        srcChainOrderAuthorityAddress: order.sourceAddress || '',
        dstChainOrderAuthorityAddress: order.destinationAddress,
        prependOperatingExpenses: false,
        srcSlippage: 10, // 10% 滑点容忍度，防止 strictlySwapAndCall 因价格波动 revert
      });
      
      if (!createTxData?.tx?.to || !createTxData?.tx?.data) {
        console.error(`[DeBridge Monitor] ❌ Invalid tx data from DeBridge for: ${order.orderId}`);
        await db
          .update(schema.bridgeOrders)
          .set({
            retryCount: (order.retryCount || 0) + 1,
            lastError: 'Invalid tx data from DeBridge API',
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, order.orderId));
        continue;
      }
      
      const txData = {
        debridgeOrderId: createTxData.orderId,
        txTo: createTxData.tx.to,
        txData: createTxData.tx.data,
        txValue: createTxData.tx.value || '0',
      };

      // 检查是否有 Cobo 服务
      if (!transactionService) {
        console.warn(`[DeBridge Monitor] ⚠️ Cobo service not available`);
        continue;
      }

      // 获取用户钱包
      const userWallet = await db
        .select()
        .from(schema.coboWallets)
        .where(eq(schema.coboWallets.userId, order.userId))
        .limit(1);

      if (!userWallet.length || !userWallet[0]) {
        console.error(`[DeBridge Monitor] ❌ No wallet found for user: ${order.userId}`);
        await db
          .update(schema.bridgeOrders)
          .set({
            status: 'failed',
            lastError: 'User wallet not found',
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, order.orderId));
        failed++;
        continue;
      }

      const walletId = userWallet[0].walletId;
      const sourceAddress = order.sourceAddress || '';
      const coboChainId = mapToCoboChainId(order.sourceChain);

      // DeBridge 返回的 value 是 wei 格式，转换为人类可读格式
      const weiValue = txData.txValue || '0';
      const humanReadableValue = (BigInt(weiValue) / BigInt(10 ** 18)).toString() + 
        '.' + (BigInt(weiValue) % BigInt(10 ** 18)).toString().padStart(18, '0');
      const cleanValue = parseFloat(humanReadableValue).toString();
      
      console.log(`[DeBridge Monitor] Value conversion: ${weiValue} wei → ${cleanValue} (native token)`);

      // 执行合约调用
      try {
        const contractResult = await transactionService.callContract({
          chainId: coboChainId,
          walletId,
          sourceAddress,
          contractAddress: txData.txTo,
          calldata: txData.txData,
          value: cleanValue, // 使用人类可读格式
          requestId: `BRIDGE-${order.orderId}-${Date.now()}`,
          description: `DeBridge: ${order.sourceChain} ${order.sourceToken} → ${order.destinationChain} ${order.destinationToken}`,
        });

        console.log(`[DeBridge Monitor] ✅ Bridge contract call submitted: ${contractResult.coboTransactionId}`);

        // 更新订单状态
        const newOrderId = txData.debridgeOrderId || order.orderId;
        
        await db
          .update(schema.bridgeOrders)
          .set({
            orderId: newOrderId,
            status: 'pending',
            privyTransactionId: contractResult.coboTransactionId,
            retryCount: 0, // 重置重试次数，合约调用成功后重新开始计数
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, order.orderId));

        // 添加到 KV 待处理列表
        const existingPending = await kv.get(PENDING_ORDERS_KEY);
        const pendingList: string[] = existingPending ? JSON.parse(existingPending) : [];
        if (!pendingList.includes(newOrderId)) {
          pendingList.push(newOrderId);
          await kv.put(PENDING_ORDERS_KEY, JSON.stringify(pendingList));
        }

        console.log(`[DeBridge Monitor] 🚀 Bridge order ${newOrderId} submitted after approval!`);

      } catch (contractError) {
        console.error(`[DeBridge Monitor] ❌ Contract call failed:`, contractError);
        await db
          .update(schema.bridgeOrders)
          .set({
            retryCount: (order.retryCount || 0) + 1,
            lastError: `Contract call failed: ${contractError}`,
            updatedAt: new Date(),
          })
          .where(eq(schema.bridgeOrders.orderId, order.orderId));
      }

    } catch (error) {
      console.error(`[DeBridge Monitor] ❌ Error processing approval for ${order.orderId}:`, error);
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
        // DeBridge API 返回 null（Order not found）
        // 这可能意味着链上交易失败了，订单从未被创建
        // 检查 Cobo 交易状态来确认
        console.log(`[DeBridge Monitor] ⚠️ Order not found in DeBridge, checking Cobo tx status...`);
        
        if (transactionService && localOrder.privyTransactionId) {
          const coboTxStatus = await transactionService.getTransactionStatus(localOrder.privyTransactionId);
          
          if (coboTxStatus) {
            console.log(`[DeBridge Monitor] Cobo tx status: ${coboTxStatus.status} (${coboTxStatus.subStatus || 'N/A'})`);
            
            // 如果 Cobo 交易失败（FailedOnChain），标记订单为 failed 并允许重试
            if (coboTxStatus.status === 'Failed' || coboTxStatus.subStatus === 'FailedOnChain') {
              console.error(`[DeBridge Monitor] ❌ Cobo tx failed on-chain: ${localOrder.privyTransactionId}`);

              // 重置订单到 pending_quote 状态，允许重新发起
              await db
                .update(schema.bridgeOrders)
                .set({
                  status: 'pending_quote', // 回到 quote 状态重新发起
                  privyTransactionId: null,
                  retryCount: 0, // 重置重试次数
                  lastError: `Previous tx failed on-chain: ${coboTxStatus.failedReason || coboTxStatus.subStatus}`,
                  updatedAt: new Date(),
                })
                .where(eq(schema.bridgeOrders.orderId, orderId));
              
              // 从 KV 待处理列表中移除
              const updatedPending = pendingOrderIds.filter(id => id !== orderId);
              await kv.put(PENDING_ORDERS_KEY, JSON.stringify(updatedPending));
              
              console.log(`[DeBridge Monitor] 🔄 Order ${orderId} reset to pending_quote for retry`);
              continue;
            }
            
            // 如果 Cobo 交易仍在进行中，继续等待
            if (coboTxStatus.status === 'Submitted' || coboTxStatus.status === 'PendingScreening' || 
                coboTxStatus.status === 'PendingAuthorization' || coboTxStatus.status === 'Broadcasting') {
              console.log(`[DeBridge Monitor] ⏳ Cobo tx still processing: ${coboTxStatus.status}`);
              await db
                .update(schema.bridgeOrders)
                .set({
                  retryCount: (localOrder.retryCount || 0) + 1,
                  updatedAt: new Date(),
                })
                .where(eq(schema.bridgeOrders.orderId, orderId));
              continue;
            }
          }
        }
        
        // 如果无法确定 Cobo 交易状态，增加重试次数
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

        // 如果是归集订单，触发 Ledger completeDeposit
        if (localOrder.type === 'consolidation') {
          console.log(`[DeBridge Monitor] 📈 Updating user balance for consolidation`);
          
          // 检查是否是两跳桥接的第一跳
          if (localOrder.isTwoHop && localOrder.currentHop === 1) {
            console.log(`[DeBridge Monitor] 🔄 Two-hop bridge: Starting second hop`);
            // TODO: 创建第二跳订单 (BSC → SOL)
          } else {
            // 最终到账，通过 Ledger.completeDeposit 更新余额 + 发出事件
            try {
              if (localOrder.userId) {
                await completeDeposit({
                  userId: localOrder.userId,
                  depositId: localOrder.coboDepositId || undefined,
                  tokenId: 'SOL_USDC',
                  chainId: 'SOL',
                  amount: actualAmount,
                  txHash: debridgeStatus.orderId,
                  bridgeOrderId: orderId,
                  env,
                  db,
                });
                console.log(`[DeBridge Monitor] ✅ Ledger deposit completed`);
                // 铸造 MUSD：按初始入金金额（归一化 6 dec），而非 Bridge 后实际到账 USDC
                const mintAmount = normalizeSrcToMusd6(
                  localOrder.sourceAmount,
                  localOrder.sourceChain,
                  localOrder.sourceToken,
                );
                const actualAmountBn    = BigInt(actualAmount);
                const compensationAmount = mintAmount > actualAmountBn ? mintAmount - actualAmountBn : 0n;
                const musdIssueTxKeyBridge = `musdissue_${orderId.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
                // ⚠️ 必须 await（而非 fire-and-forget .then()）：cron 调用在返回后可能回收执行上下文，
                //    未 await 的嵌套 Promise 链可能在网络往返完成前被终止，musd_deposit 写入永不执行。
                try {
                  const { txHash: sig, signer, musdAddress: issuedMusdAddrBridge } = await issueMusdToUser(env, mintAmount, localOrder.userId, musdIssueTxKeyBridge);
                  console.log(
                    `[MUSD Issuance] (${signer}) DeBridge orderId=${orderId} userId=${localOrder.userId}`,
                    `original=${mintAmount} actual=${actualAmount} compensation=${compensationAmount} sig=${sig}`,
                  );
                  // 🔥 写 musd_deposit(pending)：供 Java 轮询回调 trade-core（MUSD 钱包地址+MUSD tx）；
                  //    webhook/兜底轮询按 safeheronTxKey 翻 confirmed。
                  if (env.D1_SAFEHERON_DATABASE && issuedMusdAddrBridge) {
                    try {
                      const mdSchemaBridge = await import('../database/safeheron-schema');
                      const mdDbBridge = drizzle(env.D1_SAFEHERON_DATABASE, { schema: mdSchemaBridge });
                      const { chainNetwork: cnBridge, contractAddress: caBridge, coinKey: ckBridge } = resolveSourceChainInfo(localOrder.sourceChain, localOrder.sourceToken);
                      await mdDbBridge.insert(mdSchemaBridge.musdDeposits).values({
                        tradeAccountId: localOrder.userId,
                        musdAddress: issuedMusdAddrBridge,
                        musdTxHash: null,
                        amount: (Number(mintAmount) / 1_000_000).toFixed(6),
                        coinKey: ckBridge,
                        depositTxHash: orderId,
                        safeheronTxKey: musdIssueTxKeyBridge,
                        chainNetwork: cnBridge,
                        contractAddress: caBridge,
                        status: 'pending',
                      }).onConflictDoNothing();
                    } catch (mdErrBridge: any) {
                      console.error('[MUSD Deposit] Failed to insert pending musd_deposit (DeBridge):', mdErrBridge);
                      await logMusdDepositInsertFailure(env, { tradeAccountId: localOrder.userId, toAddr: issuedMusdAddrBridge, amount: (Number(mintAmount) / 1_000_000).toFixed(6), depositTxHash: orderId, error: mdErrBridge });
                    }
                  } else {
                    console.error(`[MUSD Deposit] skipped insert (DeBridge): hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddrBridge=${issuedMusdAddrBridge} orderId=${orderId}`);
                    await logMusdDepositInsertFailure(env, { tradeAccountId: localOrder.userId, toAddr: issuedMusdAddrBridge ?? '', amount: (Number(mintAmount) / 1_000_000).toFixed(6), depositTxHash: orderId, error: `skipped: hasD1=${!!env.D1_SAFEHERON_DATABASE} issuedMusdAddrBridge=${issuedMusdAddrBridge}` });
                  }
                  // 写入补入金记录
                  if (compensationAmount > 0n) {
                    try {
                      const compDb = drizzle(env.D1_SAFEHERON_DATABASE!, { schema });
                      await compDb.insert(schema.depositCompensations).values({
                        compensationId:       `dc_bridge_${orderId}_${Date.now()}`,
                        userId:               localOrder.userId,
                        depositId:            localOrder.coboDepositId ?? null,
                        bridgeOrderId:        orderId,
                        swapOrderId:          null,
                        sourceChain:          localOrder.sourceChain,
                        sourceToken:          localOrder.sourceToken,
                        originalTxHash:       localOrder.txHash ?? null,
                        originalAmount:       mintAmount.toString(),
                        actualReceivedAmount: actualAmount,
                        compensationAmount:   compensationAmount.toString(),
                        mintTxSignature:      sig,
                        status:               'completed',
                        createdAt:            new Date(),
                        updatedAt:            new Date(),
                      }).onConflictDoNothing();
                    } catch (compErr: any) {
                      console.error(`[Compensation] Failed to record bridge compensation orderId=${orderId}:`, compErr);
                    }
                  }
                } catch (err: any) {
                  console.error(`[MUSD Mint] FAILED DeBridge orderId=${orderId}:`, err);
                }
              }
            } catch (balanceError) {
              console.error(`[DeBridge Monitor] ❌ Failed to complete deposit in ledger:`, balanceError);
            }
          }
        }

        // 如果是出金订单，扣减冻结余额 + Ledger 记录
        if (localOrder.type === 'withdrawal') {
          console.log(`[DeBridge Monitor] 💸 Withdrawal bridge fulfilled: ${orderId}`);
          try {
            if (localOrder.userId) {
              await deductFrozenBalance({
                userId: localOrder.userId,
                tokenId: 'SOL_USDC',
                amount: localOrder.sourceAmount || actualAmount,
                chainId: localOrder.destinationChain || 'unknown',
                withdrawalId: orderId,
                txHash: debridgeStatus.orderId,
                db,
              });
              console.log(`[DeBridge Monitor] ✅ Ledger withdrawal completed`);
            }
          } catch (withdrawErr) {
            console.error(`[DeBridge Monitor] ❌ Failed to deduct frozen balance:`, withdrawErr);
          }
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

        // 记录通道异常
        if (localOrder.userId) {
          const ioType = localOrder.type === 'consolidation' ? 'deposit' : 'withdrawal';
          await reportChannelException({
            userId: localOrder.userId,
            bridgeOrderId: orderId,
            ioType,
            channelType: 'bridge',
            chain: localOrder.sourceChain || 'unknown',
            token: localOrder.sourceToken || 'USDC',
            amount: localOrder.sourceAmount || '0',
            reason: 'other',
            db,
          }).catch((e: any) => console.warn('[DeBridge Monitor] reportChannelException failed:', e));

          // 出金订单取消 → 解冻余额
          if (localOrder.type === 'withdrawal') {
            await deductFrozenBalance({
              userId: localOrder.userId,
              tokenId: 'SOL_USDC',
              amount: localOrder.sourceAmount || '0',
              chainId: localOrder.destinationChain || 'unknown',
              withdrawalId: orderId,
              txHash: 'cancelled',
              db,
            }).catch((e: any) => console.warn('[DeBridge Monitor] deductFrozenBalance on cancel failed:', e));
          }
        }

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
// 仅限内部/运维调用：暴露用户桥接订单数据，且 /debug/check 会触发真实的
// Cobo 合约调用，必须挡在服务间鉴权后面，不能匿名可达。
app.use('/debug/*', async (c: Context, next) => {
  if (!(await verifyServiceKey(c))) {
    return c.json({ success: false, code: 401, msg: 'Unauthorized' }, 401);
  }
  return next();
});

/**
 * GET /debug/pending - 查看所有待处理订单（仅调试）
 */
app.get('/debug/pending', async (c: Context) => {
  try {
    const kv = c.env.stateStore;
    if (!kv) {
      return c.json({ error: 'KV not available' }, 500);
    }

    const pendingOrdersRaw = await kv.get(PENDING_ORDERS_KEY);
    const pendingOrders = pendingOrdersRaw ? JSON.parse(pendingOrdersRaw) : [];

    const db = drizzle(c.env.D1_SAFEHERON_DATABASE!, { schema });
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
