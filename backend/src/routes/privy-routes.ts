import { Hono } from "hono";
import { CoboApiHandler } from "../api/privy.api";
import type { Env } from "../index";
import type { TransactionInstruction } from "@solana/web3.js";
import { createServerWalletWithPolicy } from "../utils/wallet-policy";
import { PrivyClient } from "@privy-io/node";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import * as coboSchema from "../database/privy-schema";
import {
  SOLANA_TOKENS,
  getTokenInfo,
  getJupiterQuote,
  getJupiterSwapTx,
  signAndSendSolanaWithPrivy,
} from './swap-withdrawal';
import {
  getDeBridgeCreateTx,
  getChainId,
  getTokenAddress,
  DEBRIDGE_CHAIN_IDS,
} from '../services/debridgeService';
import { buildMusdBurnIx } from '../services/musd';
import { trySponsorSendSolana } from '../services/privy-sponsor';
import { freezeBalance, deductFrozenBalance, unfreezeBalance } from '../services/ledger';
import { addMonitoredWallet } from './deposit-monitor';
import { timingSafeEqualStr, logAdminAudit } from '../utils/admin-auth';
import {
  buildTransferStatusTxKeyCandidates,
  isMusdManagerPayoutBizType,
  isMusdManagerReclaimBizType,
  normalizeMusdManagerBizType,
} from '../utils/musd-management-flow';

// Initialize Privy Node client (for wallets)
function getPrivyNodeClient(env: Env) {
  return new PrivyClient({
    appId: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
  });
}

/**
 * 十进制金额字符串 → 微单位（6 位精度）bigint。非法返回 null（调用方 fail-closed 回 400）。
 *
 * 只接受 /^\d+(\.\d+)?$/：不认 0x/0o/0b/1e3/负号/空串。全程字符串运算，不经过 parseFloat，
 * 避免「闸门用 parseFloat、实付用 BigInt」这类同一字符串两个解析器给出不同结果的绕过
 * （parseFloat("0x2540BE400")=0 而 BigInt("0x2540BE400")=10000000000n）。
 * 超过 6 位小数按第 7 位四舍五入。
 */
function decimalToMicro(raw: string): bigint | null {
  const s = String(raw ?? '').trim();
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) return null;
  const frac = (m[2] ?? '').padEnd(7, '0');
  let micro = BigInt(m[1]!) * 1_000_000n + BigInt(frac.slice(0, 6));
  if (Number(frac[6]) >= 5) micro += 1n;   // 第 7 位四舍五入
  return micro;
}

/**
 * 微单位 bigint → 十进制字符串（不经过 Number，避免 >2^53 微单位时精度丢失，
 * 也避免超大值被序列化成 "1e+21" 这种不能当金额用的科学计数法）。
 */
function microToDecimal(micro: bigint): string {
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const int = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${int}${frac ? `.${frac}` : ''}`;
}

/** 出金付款腿在途（上一次广播结果未知）——调用方回 409，不得重播 */
class PayoutInFlightError extends Error {}

/**
 * 出金付款腿幂等包装（Fix：Privy 分支重放双付）。
 *
 * MUSD 回收腿早就有 `musdreclaim:{requestId}` 去重，但付款腿只在日志里出现过 requestId，
 * 既没有去重也没有广播前的签名状态检查 —— 重放同一个 body 会跳过回收、却再广播一整笔付款。
 * 调用方一次网络超时重试就会踩到。
 *
 * 这里沿用同一套 KV 命名空间：`musdpayout:{requestId}`
 *   - 广播前先写占位（claim:<ts>），广播成功后覆盖为真实 txHash（对齐
 *     safeheron/transaction.service.ts createTransaction 的「先落 customerRefId 占位行再调 API」）
 *   - 命中真实 txHash → 直接返回旧 hash，不再广播
 *   - 命中占位 → 上一次广播结果未知，抛 PayoutInFlightError（409），交人工/状态查询，绝不重播
 *   - 广播被 RPC 明确拒绝（拿到了 JSON-RPC error，肯定没上链）→ 删占位，允许正常重试
 */
async function claimPayoutOnce(
  env: Env,
  requestId: string,
  broadcast: () => Promise<{ txHash: string; explorerUrl: string }>,
): Promise<{ txHash: string; explorerUrl: string; replayed: boolean }> {
  const key = `musdpayout:${requestId}`;
  const CLAIM_PREFIX = 'claim:';
  const TTL = 86400 * 30;   // 与 musdreclaim 一致

  if (!env.stateStore) {
    // KV 是付款腿唯一的幂等载体，缺了就等于回到「重放即双付」，直接拒绝
    console.error('[Withdraw] KV 未绑定，出金付款腿无法保证幂等，拒绝出金');
    throw new Error('KV binding missing: withdrawal payout idempotency unavailable, refused');
  }

  const prior = await env.stateStore.get(key);
  if (prior) {
    if (!prior.startsWith(CLAIM_PREFIX)) {
      console.warn(`[Withdraw] payout idempotent hit: requestId=${requestId} tx=${prior}（复用旧 hash，未二次广播）`);
      return { txHash: prior, explorerUrl: `https://solscan.io/tx/${prior}`, replayed: true };
    }
    throw new PayoutInFlightError(
      `Withdrawal payout for requestId=${requestId} is already claimed (${prior}) and its broadcast outcome is unknown. `
      + 'Refusing to broadcast a second payout. Query /api/v1/withdraw/status or reconcile on-chain before retrying.',
    );
  }

  await env.stateStore.put(key, `${CLAIM_PREFIX}${Date.now()}`, { expirationTtl: TTL });

  try {
    const result = await broadcast();
    await env.stateStore.put(key, result.txHash, { expirationTtl: TTL });
    return { ...result, replayed: false };
  } catch (err: any) {
    if (err?.broadcastRejected === true) {
      // RPC 明确回了 JSON-RPC error → 这笔肯定没进链，释放占位让正常重试可以继续
      await env.stateStore.delete(key);
      console.warn(`[Withdraw] payout claim released (broadcast rejected by RPC): requestId=${requestId}`);
    } else {
      console.error(`[Withdraw] payout claim RETAINED (outcome unknown): requestId=${requestId}: ${err?.message}`);
    }
    throw err;
  }
}

/**
 * Cobo WaaS 2.0 路由 + Privy LB/LD 钱包支持
 */
export function createCoboRoutes() {
  const app = new Hono<{ Bindings: Env }>();

  // ================================================================
  // 鉴权中间件：所有 /api/v1/* 接口均需要 ADMIN_API_KEY
  // ================================================================
  app.use('*', async (c, next) => {
    const adminKey = c.env.ADMIN_API_KEY;
    if (!adminKey) {
      return c.json({ success: false, error: 'Service unavailable (ADMIN_API_KEY not configured)' }, 503);
    }
    const provided = c.req.header('X-API-Key') || c.req.header('X-Admin-Key') || c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
    // 通用 ADMIN_API_KEY 或 专用 VAULT_ADMIN_KEY 均可通过全局门；
    // sweep 类抽资金接口在各自端点内单独强制 VAULT_ADMIN_KEY（通用 key 无权）。
    const vaultKey = c.env.VAULT_ADMIN_KEY;
    const ok = timingSafeEqualStr(provided, adminKey) || timingSafeEqualStr(provided, vaultKey);
    await logAdminAudit(
      { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
      provided, ok ? 'allow' : 'deny',
    );
    if (!ok) {
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }
    return next();
  });

  // ==================== 充提相关 API ====================
  
  // GET /api/v1/deposit/address
  app.get("/deposit/address", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getDepositAddress(c.req.raw);
  });

  // GET /api/v1/balance
  app.get("/balance", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getBalance(c.req.raw);
  });

  // POST /api/v1/withdraw - 提现（用户钱包 → 外部地址）
  // 支持 LB/LD Privy 钱包和用户 Privy 钱包
  app.post("/withdraw", async (c) => {
    const reqStart = Date.now();
    try {
      const body = await c.req.json() as {
        tradeAccountId?: string | number;
        fromAddress?: string;
        toAddress?: string;
        amount?: string;
        requestId?: string;
        memo?: string;
        token?: string;
        chainId?: string;
        isSwap?: number | boolean;
        swapChain?: string;
        swapChainToken?: string;
        // 新字段（替代 isSwap/swapChain/swapChainToken）
        coinKey?: string;
        chainNetwork?: string;
        contractAddress?: string;
        serviceFee?: string | number;  // 出金服务费：MUSD 回收按 amount，真实 USDC 出金 = amount - serviceFee
      };

      const {
        tradeAccountId,
        fromAddress,
        toAddress,
        amount,
        requestId: providedRequestId,
        memo,
        token = "USDC",
        chainId = "SOL",
        isSwap,
        swapChain: bodySwapChain,
        swapChainToken: bodySwapChainToken,
        chainNetwork,
        serviceFee,
      } = body;
      // 注：coinKey/contractAddress 由 Java 端通过 token 字段传递（token === coinKey），此处不单独取

      // token 可能是 "SOL_USDC" 格式，提取纯币种名（前移，供 swap/bridge 与回退推断）
      const tokenSymbol = token.includes("_") ? token.split("_").pop()! : token;

      // 向后兼容 + 新字段：chainNetwork(Ethereum/Tron/Solana) 归一化为 ETH/TRON/SOL（兼容旧 swapChain）。
      // 币种回退用 tokenSymbol（coinKey 尾段）。CHAIN_ALIAS/getChainId 均可解析归一化后的值。
      const CHAIN_NORM: Record<string, string> = {
        ETHEREUM: 'ETH', ETH: 'ETH', TRON: 'TRON', TRX: 'TRON',
        SOLANA: 'SOL', SOL: 'SOL', BSC: 'BSC', BNB: 'BSC',
      };
      const rawSwapChain = chainNetwork || bodySwapChain;
      const swapChain = rawSwapChain ? (CHAIN_NORM[rawSwapChain.toUpperCase()] ?? rawSwapChain.toUpperCase()) : undefined;
      const swapChainToken = bodySwapChainToken || tokenSymbol;
      // 是否需要 Swap/Bridge（仅 privy 通道生效）：显式 isSwap，或目标链非 SOL（跨链桥），
      // 或 SOL 上目标币非 USDC（同链 Jupiter 换币）。SOL+USDC 直提不触发。
      const needsSwapOrBridge =
        (isSwap === 1 || isSwap === true)
        || (!!swapChain && swapChain !== 'SOL')
        || (swapChain === 'SOL' && (swapChainToken || 'USDC').toUpperCase() !== 'USDC');

      if (!fromAddress || !toAddress || !amount) {
        return c.json({
          success: false,
          error: "Missing required parameters: fromAddress, toAddress, amount"
        }, 400);
      }

      // 金额线格式校验（fail-closed）：amount/serviceFee 都必须是十进制数字符串。
      // 原实现直接 parseFloat 且不判 NaN —— serviceFee 传个非数字就让 netWithdrawAmount 变成
      // 字符串 "NaN" 一路传到付款；amount 传 "0x..." 则闸门和实付路径解析结果不一致。
      const amountMicroBn = decimalToMicro(String(amount));
      if (amountMicroBn === null || amountMicroBn <= 0n) {
        return c.json({ success: false, error: `Invalid amount: ${String(amount).slice(0, 32)} (十进制数字符串，且必须 > 0)` }, 400);
      }
      const feeMicroBn = serviceFee != null && String(serviceFee).trim() !== ''
        ? decimalToMicro(String(serviceFee))
        : 0n;
      if (feeMicroBn === null) {
        return c.json({ success: false, error: `Invalid serviceFee: ${String(serviceFee).slice(0, 32)}` }, 400);
      }
      if (feeMicroBn > amountMicroBn) {
        return c.json({ success: false, error: `serviceFee (${serviceFee}) 不能大于 amount (${amount})` }, 400);
      }
      /** 最小单位（6 位精度）整数字符串，供风控/审批闸门与实付路径共用同一个口径 */
      const amountMicro = amountMicroBn.toString();

      // 真实出金额 = amount - serviceFee（微单位整数运算避免精度问题）；MUSD 回收路径会在拿到实际
      // 回收量后覆盖这个值（见下方 reclaimMicro 处），付款金额只信任真实回收到的 MUSD，不信任原始 amount。
      let netWithdrawAmount: string = microToDecimal(amountMicroBn - feeMicroBn);

      console.log('[Withdraw] Request:', {
        tradeAccountId,
        fromAddress,
        toAddress,
        amount,
        amountMicro,
        token: tokenSymbol,
      });

      const requestId = providedRequestId || `WD-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

      // ════════════════════ 出金风控闸门（Fix：本路由此前一个控制都没接） ════════════════════
      // 全仓 grep checkApprovalRequired / checkAndIncrementWithdrawLimit / checkHighRiskAddress
      // 只在 swap-withdrawal.ts 与 debridge-bridge.ts 有调用点，而生产真正出金走的是这条 /withdraw：
      // 既没有大额审批、也没有单日限额、也没有目标地址筛查。这里按 swap-withdrawal.ts 的既有
      // 形态补齐（待审批 → 202，限额触发 → 429，命中名单 → 403）。
      //
      // ⚠️ 单位口径：这里用「amount 是十进制 USDC」的解释（= 直连出金 / Safeheron 分支的口径）
      // 换算出 amountMicro。下方 SWAP/Bridge 分支把 amount 原样当最小单位传给 Jupiter/deBridge
      // （文件内既有的单位不一致，未在本次改动中变更语义），所以对那条分支本闸门是**偏严**的
      // （按 1e6 倍高估金额），方向安全。此单位不一致已单独上报。
      // ════════════════════ 出金风控闸门（2026-08-11 起：所有环境不再拦截，仅留痕） ════════════════════
      // 原实现（安全审计整改 03641870 引入）会在这里做：地址筛查(403) / 大额双人审批(202/403) /
      // 单日出金限额(429)，fail-closed 拦截出金。业务方确认所有环境都不需要拦截，故改为：
      //   - 仍执行计数与日志（checkAndIncrementWithdrawLimit 内部已改为只计数不拒绝）
      //   - 不再因地址/大额/限额返回 403/202/429，一律放行继续出金
      // 如需恢复拦截，把下方 gateEnabled 置 true 并还原各 return 分支即可。
      const gateEnabled = false;
      const gateUserId = tradeAccountId != null && String(tradeAccountId).trim() !== ''
        ? String(tradeAccountId)
        : fromAddress;
      const gateD1 = c.env.D1_SAFEHERON_DATABASE;
      // 审批闸门依赖（提升到函数作用域，供下方白名单分支与 gateEnabled 块共用）
      const { ensureApprovalGate } = await import('../services/withdrawalApproval');
      const gateDb = gateD1 ? drizzle(gateD1) : null;
      if (gateEnabled) {
        if (!gateD1) {
          console.error('[Withdraw] D1_SAFEHERON_DATABASE 未配置，出金风控闸门无法执行 → 拒绝出金');
          return c.json({ success: false, error: 'Risk-control database not configured, withdrawal refused (fail-closed)' }, 503);
        }
        const gateDbInner = gateDb!;

        const { loadHighRiskScreening, checkHighRiskAddress, checkAndIncrementWithdrawLimit } =
          await import('../services/riskControl');
        const { checkApprovalRequired, resolveLargeThreshold } =
          await import('../services/withdrawalApproval');

        // 1) 目标地址制裁/高风险名单筛查（名单未配置时按 RISK_SCREENING_MODE 决定拒绝或降级告警）
        const screening = await loadHighRiskScreening(c.env as any, gateD1);
        const addrCheck = checkHighRiskAddress(toAddress, screening);
        if (!addrCheck.allowed) {
          console.error(`[Withdraw] BLOCKED by address screening: requestId=${requestId} to=${toAddress} reason=${addrCheck.reason}`);
          return c.json({ success: false, error: addrCheck.reason }, 403);
        }

        // 2) 大额出金双人审批。withdrawId 用 requestId → 同一单号重投复用同一张审批单：
        //    WAIT/PARTIAL → 202；APPROVE → 放行继续出金；REJECT → 403 永久拒绝。
        const largeGate = await ensureApprovalGate({
          required: checkApprovalRequired(amountMicro, resolveLargeThreshold(c.env as any)),
          withdrawId: requestId,
          userId: gateUserId,
          amount: amountMicro,
          tokenId: `${chainId}_${tokenSymbol}`.toUpperCase(),
          chainId,
          toAddress,
          db: gateDbInner,
          triggerReason: 'large_amount',
        });
        if (largeGate.decision === 'rejected') {
          return c.json({
            success: false,
            error: `出金审批被拒绝：${largeGate.reason}`,
            data: { requestId, approvalId: largeGate.approvalId },
          }, 403);
        }
        if (largeGate.decision === 'pending') {
          return c.json({
            success: true,
            requiresApproval: true,
            approvalId: largeGate.approvalId,
            code: 202,
            data: { requestId, approvalId: largeGate.approvalId, status: 'pending_approval' },
            msg: largeGate.message,
          }, 202);
        }

        // 3) 单日出金限额（笔数 + 金额）。以 requestId 记「已计数」，Java 重试不会把同一单
        //    重复累加、进而把正常重试打成 429。
        const riskCountedKey = `withdrawrisk:${requestId}`;
        if (!(await c.env.stateStore?.get(riskCountedKey))) {
          const riskCheck = await checkAndIncrementWithdrawLimit({
            userId: gateUserId,
            amount: amountMicro,
            destinationAddress: toAddress,
            db: gateDbInner,
            screening,
          });
          if (!riskCheck.allowed) {
            console.error(`[Withdraw] BLOCKED by risk limit: requestId=${requestId} reason=${riskCheck.reason}`);
            return c.json({ success: false, error: riskCheck.reason, data: { requestId } }, 429);
          }
          await c.env.stateStore?.put(riskCountedKey, '1', { expirationTtl: 86400 * 30 });
        }
      } else {
        // 闸门关闭：仅记录，不拦截。仍尝试计数留痕（失败不影响出金）。
        if (gateD1 && gateDb) {
          try {
            const { loadHighRiskScreening, checkAndIncrementWithdrawLimit } =
              await import('../services/riskControl');
            const screening = await loadHighRiskScreening(c.env as any, gateD1);
            const riskCountedKey = `withdrawrisk:${requestId}`;
            if (!(await c.env.stateStore?.get(riskCountedKey))) {
              await checkAndIncrementWithdrawLimit({
                userId: gateUserId,
                amount: amountMicro,
                destinationAddress: toAddress,
                db: gateDb,
                screening,
              });
              await c.env.stateStore?.put(riskCountedKey, '1', { expirationTtl: 86400 * 30 });
            }
          } catch (riskErr: any) {
            console.warn(`[Withdraw] 风控计数留痕失败（不拦截出金）: ${riskErr?.message ?? riskErr}`);
          }
        }
      }
      // ════════════════════ 风控闸门结束 ════════════════════

      // 出金通道：safeheron 优先级最高。设为 safeheron 时【无视 isSwap】，
      // 所有出金一律走下方 Safeheron 多链原生热钱包出金（绕过 Jupiter/DeBridge），
      // 由 Safeheron 在目标链上直接转出对应币种（USDC/USDT），不再跨链桥/换币。
      // 归一化：去空白 + 小写，避免 "Safeheron"/"SAFEHERON"/带空格 等值匹配不上
      const withdrawalProvider = String((c.env as any).WITHDRAWAL_PROVIDER ?? 'privy').trim().toLowerCase();
      console.log('[Withdraw] provider resolved:', withdrawalProvider, '| isSwap:', isSwap);

      // ── SWAP / Bridge 出金（仅 privy 通道）────────────────────────────
      // isSwap=1 时：swapChain=SOL → Jupiter Swap（Solana 同链换币）
      //             swapChain=ETH/TRON/BSC/ARB → DeBridge 跨链桥接
      // ⚠️ WITHDRAWAL_PROVIDER=safeheron 时跳过此块（无视 isSwap），改走 Safeheron 原生多链出金。
      if (needsSwapOrBridge && withdrawalProvider !== 'safeheron') {
        if (!tradeAccountId || !swapChainToken) {
          return c.json({
            success: false,
            error: "SWAP出金缺少必需参数: tradeAccountId, 币种(coinKey/token)"
          }, 400);
        }

        // 通过 tradeAccountId 查找 walletId / walletAddress
        const swapWalletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${tradeAccountId}`);
        const swapWalletAddress = swapWalletId ? await c.env.stateStore?.get(`solana:wallet:address:${swapWalletId}`) : null;

        if (!swapWalletId || !swapWalletAddress) {
          return c.json({ success: false, error: 'Solana 钱包未找到，请先创建钱包' }, 404);
        }

        const normalizedSwapChain = (swapChain || 'SOL').toUpperCase();
        const isCrossChain = normalizedSwapChain !== 'SOL';

        try {
          let txHash: string;
          let extraInfo: Record<string, any> = {};

          if (!isCrossChain) {
            // ── Solana 同链 Swap（USDC → swapChainToken via Jupiter）──
            const toTokenInfo = getTokenInfo(swapChainToken);
            if (!toTokenInfo) {
              return c.json({ success: false, error: `不支持的 Solana 目标 Token: ${swapChainToken}` }, 400);
            }
            const fromTokenInfo = SOLANA_TOKENS['USDC']!;

            const quote = await getJupiterQuote({
              inputMint: fromTokenInfo.mint,
              outputMint: toTokenInfo.mint,
              amount: amount!,
              slippageBps: 50,
            });

            const swapTxData = await getJupiterSwapTx({
              quoteResponse: quote,
              userPublicKey: swapWalletAddress,
              // 若出金地址不是本人钱包，派生 ATA
              ...(toAddress && toAddress !== swapWalletAddress ? (() => {
                try {
                  const { PublicKey } = require('@solana/web3.js');
                  const { getAssociatedTokenAddressSync } = require('@solana/spl-token');
                  const ata = getAssociatedTokenAddressSync(
                    new PublicKey(toTokenInfo.mint),
                    new PublicKey(toAddress),
                    true,
                  );
                  return { destinationTokenAccount: ata.toBase58() };
                } catch { return {}; }
              })() : {}),
            });

            txHash = await signAndSendSolanaWithPrivy({
              serializedTransaction: swapTxData.swapTransaction,
              walletId: swapWalletId,
              env: c.env,
            });

            extraInfo = {
              swapType: 'solana_swap',
              toToken: swapChainToken.toUpperCase(),
              expectedOutputAmount: quote.outAmount,
            };

          } else {
            // ── 跨链 Bridge（Solana USDC → swapChain 上的 swapChainToken via DeBridge）──
            const dstChainId = getChainId(normalizedSwapChain);
            if (!dstChainId) {
              return c.json({ success: false, error: `不支持的目标链: ${swapChain}` }, 400);
            }

            const dstTokenAddress = getTokenAddress(normalizedSwapChain, swapChainToken.toUpperCase());
            if (!dstTokenAddress) {
              return c.json({ success: false, error: `目标链 ${swapChain} 不支持 Token: ${swapChainToken}` }, 400);
            }

            const srcTokenAddress = SOLANA_TOKENS['USDC']!.mint;

            const debridgeTx = await getDeBridgeCreateTx({
              srcChainId: DEBRIDGE_CHAIN_IDS.SOLANA,
              srcChainTokenIn: srcTokenAddress,
              srcChainTokenInAmount: amount!,
              dstChainId,
              dstChainTokenOut: dstTokenAddress,
              dstChainTokenOutRecipient: toAddress!,
              srcChainOrderAuthorityAddress: swapWalletAddress,
              dstChainOrderAuthorityAddress: toAddress!,
            });

            // DeBridge 对 Solana 源链返回 base64 序列化的 Solana 交易
            txHash = await signAndSendSolanaWithPrivy({
              serializedTransaction: debridgeTx.tx.data,
              walletId: swapWalletId,
              env: c.env,
            });

            extraInfo = {
              swapType: 'cross_chain_bridge',
              bridgeOrderId: debridgeTx.orderId,
              destinationChain: normalizedSwapChain,
              toToken: swapChainToken.toUpperCase(),
              expectedOutputAmount: debridgeTx.estimation.dstChainTokenOut.recommendedAmount,
            };
          }

          console.log('[Withdraw:SWAP] Success:', { txHash, ...extraInfo });
          return c.json({
            success: true,
            data: {
              requestId,
              privyTransactionId: txHash,
              coboTransactionId: txHash,
              status: 'submitted',
              message: 'SWAP出金已提交',
              ...extraInfo,
            },
          });

        } catch (swapError: any) {
          console.error('[Withdraw:SWAP] Error:', swapError);
          return c.json({ success: false, error: `SWAP出金失败: ${swapError.message}` }, 500);
        }
      }

      // ── 直接出金（原有逻辑）─────────────────────────────────────────
      // 检查是否是平台钱包（LB/LD 金库）：查 D1 platform_wallets（sol_collect 归集 / withdraw_hot 出金热钱包等）
      const { listPlatformWallets: _listPwForWithdraw } = await import('../services/platform-wallet');
      const _platformWalletsForWithdraw = await _listPwForWithdraw(c.env);
      const isLbLdWallet = _platformWalletsForWithdraw.some(w => w.address?.toLowerCase() === fromAddress.toLowerCase());

      // Safeheron 多链出金：Java 按目标链 + 金额阈值把 fromAddress 设为对应链的 L1/L2
      // Safeheron 热钱包地址（ETH/BSC/TRON/SOL），这些地址既不在 platform_wallets 也不是
      // 用户钱包，会被下方 isLbLdWallet 闸门挡掉而跌穿到 "Unknown source address"。
      // 这里识别它们，让请求同样进入 MUSD 回收 + Safeheron 出金分支（与 LB/LD 金库共用入口）。
      // 注意：仅 WITHDRAWAL_PROVIDER=safeheron 时放行，下方 Safeheron 分支才会执行并 return，
      // 不会误入 Privy 默认路径。L1/L2 的精确选择仍由 Safeheron 分支内部按 fromAddress 比对完成。
      const _envForSfGate = c.env as any;
      const _sfHotWalletAddrKeys = [
        'SAFEHERON_HOT_WALLET_ADDRESS',          // SOL L1
        'SAFEHERON_HOT_WALLET_ADDRESS_ETH', 'SAFEHERON_HOT_WALLET_ADDRESS_BSC', 'SAFEHERON_HOT_WALLET_ADDRESS_TRON',   // L1
        'SAFEHERON_HOT_WALLET_ADDRESS_SOL_L2', 'SAFEHERON_HOT_WALLET_ADDRESS_ETH_L2', 'SAFEHERON_HOT_WALLET_ADDRESS_BSC_L2', 'SAFEHERON_HOT_WALLET_ADDRESS_TRON_L2',  // L2
      ];
      const isSafeheronHotWallet = withdrawalProvider === 'safeheron' && !!fromAddress
        && _sfHotWalletAddrKeys.some(k => {
          const a = _envForSfGate[k];
          return a && a.toLowerCase() === fromAddress.toLowerCase();
        });

      if (isLbLdWallet || isSafeheronHotWallet) {
        console.log('[Withdraw] Entering vault/Safeheron flow:', { isLbLdWallet, isSafeheronHotWallet, fromAddress });

        // 防双花闸门：该单号的回收 MUSD 已退回用户（出金失败退回链路，musd-refund:{requestId}
        // 已建成单）→ 永久拒绝重提。否则「退回 + 重试出金成功」= 平台双倍付出。
        // Java 收到本错误应置单终态，用户需发起新单（新 requestId 会重新回收 MUSD）。
        if (c.env.D1_SAFEHERON_DATABASE) {
          const refundedRow = await c.env.D1_SAFEHERON_DATABASE.prepare(
            `SELECT safeheron_tx_id FROM safeheron_transactions WHERE tx_key = ?1`,
          ).bind(`musd-refund:${requestId}`).first<{ safeheron_tx_id: string | null }>();
          if (refundedRow?.safeheron_tx_id) {
            console.error(`[Withdraw] BLOCKED: MUSD already refunded for requestId=${requestId}, withdrawal resubmission refused`);
            return c.json({
              success: false,
              error: `MUSD already refunded to user for requestId=${requestId}; withdrawal permanently blocked to avoid double payout. A new withdrawal (new requestId) is required.`,
            }, 409);
          }
        }

        // ── 目标地址白名单闸门（仅 Safeheron 通道；必须在 Step1 回收 MUSD 之前判） ──
        // toAddress 原来无条件走 Safeheron ONE_TIME_ADDRESS（任意地址都能收款）。
        // 现在优先走已审批白名单（WHITELISTING_ACCOUNT，见 transaction.service.transferToWhitelist）；
        // 目标不在白名单时不再静默放行，而是要求走双人审批流程。
        // WITHDRAW_REQUIRE_WHITELIST='true' 才启用；**默认 false**（保持整改前行为）——
        // 原因见下方 requireWhitelist 处的注释（默认开会把所有出金冻在排不掉的审批队列里）。
        // TODO(index.ts): add WITHDRAW_REQUIRE_WHITELIST to Env
        //
        // 放在 MUSD 回收之前是关键：一旦回收完再返回 202，用户的 MUSD 已经被收走却没有付款。
        let sfWhitelistKey: string | null = null;
        if (withdrawalProvider === 'safeheron') {
          // ⚠️ 默认 **false**（保持整改前行为），必须显式设 'true' 才启用。
          // 用户提现的目标就是自己的外部地址，几乎从不在 Safeheron 白名单里 ——
          // 默认开启等于把**所有**出金塞进 2-of-2 审批队列。而该队列当前排不掉：
          // ADMIN_OPERATOR_KEYS 三个环境都没配（resolveOperator 直接 503），管理后台
          // 也还没有发 X-Operator-Id/Key 的 UI。默认开启 = 出金全冻。
          // 等运维凭证与后台 UI 就绪后再显式打开。
          const requireWhitelist =
            String((c.env as any).WITHDRAW_REQUIRE_WHITELIST ?? 'false').trim().toLowerCase() === 'true';
          try {
            const { createWhitelistService } = await import('../services/safeheron/whitelist.service');
            const entry = await createWhitelistService(c.env).findByAddress(toAddress!);
            const st = (entry?.whitelistStatus ?? '').toUpperCase();
            // 未返回状态时视为已生效（/v1/whitelist/list 不一定带 whitelistStatus）
            if (entry?.whitelistKey && (st === '' || st === 'APPROVED')) {
              sfWhitelistKey = entry.whitelistKey;
            } else if (entry?.whitelistKey) {
              console.warn(`[Withdraw:Safeheron] 白名单条目存在但未生效: to=${toAddress} status=${st}`);
            }
          } catch (wlErr: any) {
            // 查白名单失败不能当作「已白名单」；落到下面的未白名单分支（默认要求审批）
            console.error(`[Withdraw:Safeheron] 白名单查询失败，按未白名单处理: ${wlErr?.message ?? wlErr}`);
          }

          if (!sfWhitelistKey) {
            if (requireWhitelist && gateEnabled) {
              const wlGate = await ensureApprovalGate({
                required: true,
                withdrawId: requestId,
                userId: gateUserId,
                amount: amountMicro,
                tokenId: `${chainId}_${tokenSymbol}`.toUpperCase(),
                chainId,
                toAddress: toAddress!,
                db: gateDb!,
                triggerReason: 'destination_not_whitelisted',
              });
              if (wlGate.decision === 'rejected') {
                return c.json({
                  success: false,
                  error: `出金审批被拒绝（目标地址不在白名单）：${wlGate.reason}`,
                  data: { requestId, approvalId: wlGate.approvalId },
                }, 403);
              }
              if (wlGate.decision === 'pending') {
                console.warn(`[Withdraw:Safeheron] 目标地址不在白名单，已转人工审批: requestId=${requestId} to=${toAddress}`);
                return c.json({
                  success: true,
                  requiresApproval: true,
                  approvalId: wlGate.approvalId,
                  code: 202,
                  data: { requestId, approvalId: wlGate.approvalId, status: 'pending_approval', reason: 'destination_not_whitelisted' },
                  msg: `目标地址未加入白名单，已提交人工审批（需两位审批人同意）`,
                }, 202);
              }
              console.warn(`[Withdraw:Safeheron] 非白名单地址已通过双人审批，按 ONE_TIME_ADDRESS 出金: to=${toAddress}`);
            } else if (requireWhitelist) {
              // 闸门关闭：白名单审批不拦截，按 ONE_TIME_ADDRESS 直接出金（仅记录）
              console.warn(`[Withdraw:Safeheron] ⚠️ 目标地址不在白名单但风控闸门已关闭，按 ONE_TIME_ADDRESS 直接出金: to=${toAddress}`);
            } else {
              console.error(
                `[Withdraw:Safeheron] ⚠️ WITHDRAW_REQUIRE_WHITELIST=false：目标地址 ${toAddress} 未做白名单校验，`
                + '按 ONE_TIME_ADDRESS 直接出金',
              );
            }
          }
        }

        // Java 的 Safeheron L1/L2 出金走平台热钱包地址，因此不会进入下方“用户 Privy 钱包”
        // 分支。所有退款/白名单/审批闸门通过后，首次 requestId 冻结余额并写 pending；
        // Java 重试复用同一行/同一 initiated event，不重复冻结。
        let safeheronAccountingPrepared = false;
        if (withdrawalProvider === 'safeheron') {
          if (!tradeAccountId || String(tradeAccountId).trim() === '') {
            return c.json({ success: false, error: 'tradeAccountId is required for Safeheron withdrawal accounting' }, 400);
          }
          const tokenPrefix = token.includes('_') ? token.split('_')[0]!.toUpperCase() : '';
          const accountingChain = (swapChain || tokenPrefix || chainId || 'SOL').toUpperCase();
          const accountingToken = (swapChainToken || tokenSymbol).toUpperCase();
          const { prepareSafeheronWithdrawalAccounting } = await import('../services/safeheron-withdrawal-accounting');
          await prepareSafeheronWithdrawalAccounting(c.env, {
            withdrawalId: requestId,
            userId: gateUserId,
            walletId: `safeheron:${fromAddress}`,
            sourceChainId: accountingChain,
            sourceTokenId: `${accountingChain}_${accountingToken}`,
            fromAddress,
            toAddress: toAddress!,
            amountMicro,
            feeMicro: feeMicroBn.toString(),
          });
          safeheronAccountingPrepared = true;
        }

        const failSafeheronAccounting = async (reason: string) => {
          if (!safeheronAccountingPrepared) return;
          const { reconcileSafeheronWithdrawalAccounting } = await import('../services/safeheron-withdrawal-accounting');
          await reconcileSafeheronWithdrawalAccounting(c.env, `withdraw:${requestId}`, 'failed', null, reason);
        };

        // MUSD 回收交易的真实链上 hash，区别于 Step 2 的出金 txHash（两笔不同交易）
        let musdReclaimTxHash: string | undefined;

        // Step 1: 回收用户 MUSD（用户【MUSD 交易钱包】→ MUSD 管理钱包）
        // 双钱包拆分：MUSD 在 MUSD 交易钱包（非收款钱包）；存量用户回退原钱包。
        // transfer 回平台，保留 MUSD 供后续复用
        // 严格幂等：回收成功即写 KV，重试直接复用旧 hash。
        // 不能只靠"查链上余额自限"——RPC 节点滞后可能看到旧余额而二次回收，
        // 用户在重试间隙再充值也会被误收。
        const reclaimDedupKey = `musdreclaim:${requestId}`;
        const priorReclaimTx = await c.env.stateStore?.get(reclaimDedupKey);
        if (priorReclaimTx) {
          musdReclaimTxHash = priorReclaimTx;
          if (safeheronAccountingPrepared) {
            const { markSafeheronMusdReclaimConfirmed } = await import('../services/safeheron-withdrawal-accounting');
            await markSafeheronMusdReclaimConfirmed(c.env, requestId, priorReclaimTx);
          }
          console.log(`[Withdraw:LbLd] MUSD reclaim idempotent hit: requestId=${requestId} tx=${priorReclaimTx}`);
        } else if (tradeAccountId) {
          if (safeheronAccountingPrepared) {
            const { claimSafeheronMusdReclaim } = await import('../services/safeheron-withdrawal-accounting');
            const reclaimClaim = await claimSafeheronMusdReclaim(c.env, requestId);
            if (reclaimClaim === 'confirmed') {
              const persisted = await c.env.D1_SAFEHERON_DATABASE?.prepare(
                `SELECT musd_reclaim_tx_hash FROM withdrawals WHERE withdraw_id = ? LIMIT 1`,
              ).bind(requestId).first<{ musd_reclaim_tx_hash: string | null }>();
              if (!persisted?.musd_reclaim_tx_hash) {
                throw new Error(`Confirmed MUSD reclaim is missing tx hash for withdrawal=${requestId}`);
              }
              musdReclaimTxHash = persisted.musd_reclaim_tx_hash;
            } else if (reclaimClaim === 'in_flight') {
              return c.json({
                success: false,
                error: `MUSD reclaim is already in flight for requestId=${requestId}; retry after reconciliation`,
                data: { requestId },
              }, 409);
            }
          }

          if (!musdReclaimTxHash) {
          const { getUserMusdWallet } = await import('../services/musd');
          const _musdW = await getUserMusdWallet(c.env, String(tradeAccountId));
          const userWalletId = _musdW?.walletId ?? null;
          const userWalletAddress = _musdW?.address ?? null;
          if (!userWalletId || !userWalletAddress) {
            await failSafeheronAccounting(`MUSD wallet not found for tradeAccountId=${tradeAccountId}`);
            return c.json({ success: false, error: 'MUSD wallet not found; withdrawal refused before payout' }, 404);
          }
          if (userWalletId && userWalletAddress) {
            // 复用入口已严格校验过的 amountMicroBn，不再 parseFloat 二次解析（同一口径）
            const requestedMicro = amountMicroBn;
            // 查链上实际 MUSD 余额
            const MUSD_MINT = 'MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd';
            const rpcUrl = `https://rpc.ankr.com/solana/${(c.env as any).ANKR_API_KEY}`;
            let onChainMicro = 0n;
            try {
              const ataResp = await fetch(rpcUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner',
                  params: [userWalletAddress, { mint: MUSD_MINT }, { encoding: 'jsonParsed' }],
                }),
              });
              const ataData = await ataResp.json() as any;
              const rawAmt = ataData?.result?.value?.[0]?.account?.data?.parsed?.info?.tokenAmount?.amount;
              if (rawAmt) onChainMicro = BigInt(rawAmt);
            } catch { /* RPC 查询失败则保守视为 0，下面按余额不足拒绝 */ }

            const reclaimMicro = onChainMicro < requestedMicro ? onChainMicro : requestedMicro;
            console.log(`[Withdraw:LbLd] MUSD reclaim: requested=${requestedMicro} onChain=${onChainMicro} actual=${reclaimMicro}`);

            // 回收不足直接拒绝出金：Step2 的付款金额不跟踪实际回收量，
            // 放行回收不足的请求会导致平台付出的真实资产超过实际收回的 MUSD（资金净流出）。
            // 交给业务层排查账本与链上不一致的原因，不在这里静默降额或跳过。
            if (reclaimMicro < requestedMicro) {
              await failSafeheronAccounting(`MUSD reclaim insufficient: onChain=${onChainMicro}, requested=${requestedMicro}`);
              return c.json({
                success: false,
                error: `MUSD reclaim insufficient: onChain=${onChainMicro}, requested=${requestedMicro}. Withdrawal refused to avoid paying out more than reclaimed.`,
              }, 400);
            }

            try {
              const { getPlatformWallet, PlatformWalletType } = await import('../services/platform-wallet');
              const manager = await getPlatformWallet(c.env, PlatformWalletType.MUSD_MANAGER);
              const musdDest = manager?.address ?? (c.env as any).LB_LD_SOL_ADDRESS;
              if (!musdDest) {
                await failSafeheronAccounting('MUSD manager wallet not configured');
                return c.json({ success: false, error: 'MUSD manager wallet not configured, cannot reclaim before withdrawal' }, 500);
              }
              const reclaimAmount = (Number(reclaimMicro) / 1_000_000).toFixed(6);
              const reclaimResult = await handleUserPrivyTransfer(c.env, userWalletId, {
                fromAddress: userWalletAddress,
                toAddress: musdDest,
                amount: reclaimAmount,
                token: 'MUSD',
                requestId: `${requestId}-musd-reclaim`,
                memo: `musd_reclaim:withdraw:${requestId}`,
                musdTransferAmountMicro: undefined,
              });
              musdReclaimTxHash = reclaimResult.txHash;
              // 广播成功先写 D1 权威状态；KV/任务日志只是辅助索引，写失败不能把已回收资金解冻。
              if (safeheronAccountingPrepared) {
                const { markSafeheronMusdReclaimConfirmed } = await import('../services/safeheron-withdrawal-accounting');
                await markSafeheronMusdReclaimConfirmed(c.env, requestId, musdReclaimTxHash);
              }
              await c.env.stateStore?.put(reclaimDedupKey, musdReclaimTxHash, { expirationTtl: 86400 * 30 })
                .catch((e) => console.error(`[Withdraw:LbLd] reclaim KV persistence failed, D1 remains authoritative: ${e?.message ?? e}`));
              // 落回收任务（管理后台「MUSD发放回收」页）：此处带单号/用户ID；
              // 漏落时 syncMusdTasks cron 从 musd_transactions(recycle) 兜底（无单号）
              try {
                const { recordMusdTask } = await import('../services/musd-tx-log');
                await recordMusdTask(c.env, {
                  taskId: `burn:${musdReclaimTxHash}`, type: 'burn', txHash: musdReclaimTxHash,
                  userId: String(tradeAccountId), userAddress: userWalletAddress,
                  amountMicro: reclaimMicro, relatedOrderId: requestId,
                });
              } catch (taskError: any) {
                console.error(`[Withdraw:LbLd] reclaim task persistence failed, D1 remains authoritative: ${taskError?.message ?? taskError}`);
              }
              console.log('[Withdraw:LbLd] MUSD reclaimed:', { userWalletAddress, reclaimAmount, musdDest, musdReclaimTxHash });
              // 付款金额只信任实际回收量，不信任请求里的原始 amount（防御性冗余：
              // 即便上面的拒绝判断未来被绕过，付款也不会超过真实回收到的 MUSD）。
              netWithdrawAmount = microToDecimal(reclaimMicro > feeMicroBn ? reclaimMicro - feeMicroBn : 0n);
            } catch (reclaimErr: any) {
              // 广播结果不明确时保留 frozen + reclaim=processing，禁止自动解冻或再次广播；
              // 后续按链上签名/Privy 状态对账后才能继续或退款。
              console.error('[Withdraw:LbLd] MUSD reclaim transfer failed:', reclaimErr);
              return c.json({
                success: false,
                error: `MUSD reclaim outcome is uncertain; funds remain frozen for reconciliation: ${reclaimErr?.message ?? reclaimErr}`,
                data: { requestId },
              }, 409);
            }
          }
          }
        }

        if (withdrawalProvider === 'safeheron' && !musdReclaimTxHash) {
          return c.json({
            success: false,
            error: `Confirmed MUSD reclaim is required before Safeheron payout for requestId=${requestId}`,
            data: { requestId },
          }, 409);
        }

        // Step 2: 出金到用户外部地址
        // WITHDRAWAL_PROVIDER=safeheron → Safeheron MPC 热钱包出金（异步，webhook/轮询回调状态）
        // WITHDRAWAL_PROVIDER=privy (默认) → Privy LB/LD 钱包出金（同步）
        // （withdrawalProvider 已在函数顶部解析，此处直接复用）
        if (withdrawalProvider === 'safeheron') {
          // 多链 coinKey 映射（与 withdrawal-router.ts 保持一致）
          const SF_COIN_KEY: Record<string, Record<string, string>> = {
            solana:   { USDC: 'USDC_SPLTOKEN_SOLANA_MAINNET', USDT: 'USDT_SPLTOKEN_SOLANA_MAINNET', SOL: 'SOL_SOLANA_MAINNET' },
            ethereum: { USDC: 'USDC_ERC20', USDT: 'USDT_ERC20', ETH: 'ETH' },
            tron:     { USDC: 'USDC_TRC20', USDT: 'USDT_TRC20', TRX: 'TRX' },
            bsc:      { USDC: 'USDC_BEP20_BINANCE_SMART_CHAIN_MAINNET', USDT: 'USDT_BEP20', BNB: 'BNB' },
          };
          const SF_CHAIN_TYPE: Record<string, string> = {
            solana: 'SOL', ethereum: 'ETH', tron: 'TRON', bsc: 'BSC',
          };
          // 按链选热钱包环境变量名（L1/L2 阈值由 Java 侧 WithdrawalConfig.threshold 决定，默认 1亿 → 正常一律 L1）
          // L1（< 阈值，Mullet Withdrawal L1）：SAFEHERON_HOT_WALLET_ID_ETH / _TRON / _BSC
          // L2（>= 阈值，Mullet Withdrawal L2）：SAFEHERON_HOT_WALLET_ID_ETH_L2 / _TRON_L2 / _BSC_L2
          const SF_WALLET_KEYS: Record<string, [string, string]> = {
            solana:   ['SAFEHERON_HOT_WALLET_ID', 'SAFEHERON_HOT_WALLET_ADDRESS'],
            ethereum: ['SAFEHERON_HOT_WALLET_ID_ETH', 'SAFEHERON_HOT_WALLET_ADDRESS_ETH'],
            tron:     ['SAFEHERON_HOT_WALLET_ID_TRON', 'SAFEHERON_HOT_WALLET_ADDRESS_TRON'],
            bsc:      ['SAFEHERON_HOT_WALLET_ID_BSC', 'SAFEHERON_HOT_WALLET_ADDRESS_BSC'],
          };
          const SF_WALLET_KEYS_L2: Record<string, [string, string]> = {
            solana:   ['SAFEHERON_HOT_WALLET_ID_SOL_L2', 'SAFEHERON_HOT_WALLET_ADDRESS_SOL_L2'],
            ethereum: ['SAFEHERON_HOT_WALLET_ID_ETH_L2', 'SAFEHERON_HOT_WALLET_ADDRESS_ETH_L2'],
            tron:     ['SAFEHERON_HOT_WALLET_ID_TRON_L2', 'SAFEHERON_HOT_WALLET_ADDRESS_TRON_L2'],
            bsc:      ['SAFEHERON_HOT_WALLET_ID_BSC_L2', 'SAFEHERON_HOT_WALLET_ADDRESS_BSC_L2'],
          };
          // 推断目标链：token 前缀（如 "ETH" from "ETH_USDT"）优先于 chainId
          // 注意：chainId 有默认值 "SOL"，?? 不会跳过非空字符串，必须先判 tokenPrefix
          const CHAIN_ALIAS: Record<string, string> = {
            SOL: 'solana', SOLANA: 'solana',
            ETH: 'ethereum', ETHEREUM: 'ethereum',
            TRON: 'tron', TRX: 'tron',
            BSC: 'bsc', BNB: 'bsc',
          };
          // 链推断优先级：swapChain（多链出金显式指定）> token 前缀（如 "TRON" from "TRON_USDT"）> chainId
          const tokenPrefix = token.includes('_') ? token.split('_')[0]!.toUpperCase() : '';
          const detectedChain =
            (swapChain ? CHAIN_ALIAS[swapChain.toUpperCase()] : undefined) ??
            (tokenPrefix ? CHAIN_ALIAS[tokenPrefix] : undefined) ??
            CHAIN_ALIAS[chainId.toUpperCase()] ??
            'solana';

          // 币种优先级：swapChainToken（显式）> token 尾段（tokenSymbol）
          const sfTokenSymbol = (swapChainToken || tokenSymbol).toUpperCase();
          const coinKey = SF_COIN_KEY[detectedChain]?.[sfTokenSymbol] ?? 'USDC_SPLTOKEN_SOLANA_MAINNET';
          const chainType = SF_CHAIN_TYPE[detectedChain] ?? 'SOL';

          // L1/L2 路由：检查 fromAddress 是否匹配 L2 热钱包地址
          // Java 已按金额阈值（< 阈值→L1, >= 阈值→L2；阈值默认 1亿，正常一律 L1）选好 fromAddress 传过来
          const envAny = c.env as any;
          const l2Keys = SF_WALLET_KEYS_L2[detectedChain];
          const l2AddrCandidate: string | undefined = l2Keys ? envAny[l2Keys[1]] : undefined;
          const useL2 = !!l2AddrCandidate && !!fromAddress &&
            l2AddrCandidate.toLowerCase() === fromAddress.toLowerCase();
          const [walletIdKey, walletAddrKey] = useL2
            ? (l2Keys ?? SF_WALLET_KEYS[detectedChain] ?? ['SAFEHERON_HOT_WALLET_ID', 'SAFEHERON_HOT_WALLET_ADDRESS'])
            : (SF_WALLET_KEYS[detectedChain] ?? ['SAFEHERON_HOT_WALLET_ID', 'SAFEHERON_HOT_WALLET_ADDRESS']);

          const hotWalletId: string | undefined = envAny[walletIdKey];
          const hotWalletAddress: string | undefined = envAny[walletAddrKey];

          console.log(`[Withdraw:Safeheron] chain=${detectedChain} tier=${useL2 ? 'L2' : 'L1'} fromAddress=${fromAddress} walletIdKey=${walletIdKey}`);

          if (!hotWalletId || !hotWalletAddress) {
            await failSafeheronAccounting(`Safeheron hot wallet not configured for chain=${detectedChain}`);
            return c.json({ success: false, error: `Safeheron hot wallet not configured for chain: ${detectedChain} tier:${useL2 ? 'L2' : 'L1'} (${walletIdKey} / ${walletAddrKey})` }, 500);
          }

          // ⛽ TRON 出金前租能量：出金热钱包（Safeheron 托管）发 TRC-20 需要 Energy。
          //    走 CatFee（主）/ TronSave（备）租能量/1h，避免热钱包烧 TRX（自烧 ~13 TRX/笔，比租赁贵 ~3 倍）。
          //    目标地址用 env 配置的 TRON 出金热钱包地址（SAFEHERON_HOT_WALLET_ADDRESS_TRON[_L2]）。
          //    ⚠️ 软闸门：能量未就绪（租赁失败/未到账）→ 仅告警日志，照常继续出金，不拒绝。
          //       （用户要求：能量未就绪时不要拒绝出金，继续走 Safeheron 付款。）
          //    ⚠️ 能量额度按收款地址是否激活动态选择：
          //       - 收款地址已激活（有 TRX 余额）→ 租 65,000（TRC20_TRANSFER_ENERGY，普通 TRC-20 转账）
          //       - 收款地址未激活（无 TRX 余额）→ 租 150,000（TRC20_TRANSFER_ENERGY_NEW_RECIPIENT，
          //         首笔转入要给对方创建 token 存储，能量消耗翻倍，实测 ~130,285）
          //       未激活地址若只租 65,000 会在 6.5 万处 Out of Energy，交易 FAILED 且烧掉 fee_limit 内 TRX。
          if (detectedChain === 'tron') {
            try {
              const { ensureEnergyForCollection, isTronAccountActivated, TRC20_TRANSFER_ENERGY, TRC20_TRANSFER_ENERGY_NEW_RECIPIENT } = await import('../services/tron-energy.service');
              // 收款地址未激活 → 需要更多能量（新收款人档位）
              const recipientActivated = await isTronAccountActivated(toAddress!, c.env).catch(() => false);
              const energyNeeded = recipientActivated ? TRC20_TRANSFER_ENERGY : TRC20_TRANSFER_ENERGY_NEW_RECIPIENT;
              const er = await ensureEnergyForCollection(hotWalletAddress, c.env, energyNeeded);
              console.log(`[Withdraw:Safeheron] ⚡ TRON energy: ${er.action} ready=${er.energyReady} for hot wallet ${hotWalletAddress} (recipientActivated=${recipientActivated}, energyNeeded=${energyNeeded}, orderId=${er.txHash ?? 'none'})`);
              if (!er.energyReady) {
                // 软闸门：不拒绝出金，仅记录告警，继续进入 Safeheron 付款。
                console.warn(`[Withdraw:Safeheron] ⚠️ TRON energy not ready for hot wallet ${hotWalletAddress} (action=${er.action}, recipientActivated=${recipientActivated}, energyNeeded=${energyNeeded}); continuing withdrawal without refusing.`);
              }
            } catch (energyErr: any) {
              // 软闸门：租赁异常不阻断出金，仅记录告警，继续进入 Safeheron 付款。
              console.warn(`[Withdraw:Safeheron] ⚠️ TRON energy ensure failed for hot wallet ${hotWalletAddress}: ${energyErr?.message ?? energyErr}; continuing withdrawal without refusing.`);
            }
          }

          const { createTransactionService } = await import('../services/safeheron/transaction.service');
          const txService = createTransactionService(c.env as any);
          let sfResult;
          try {
            // 目标已在已审批白名单 → 走 WHITELISTING_ACCOUNT（Safeheron 侧强约束收款地址），
            // 优于 ONE_TIME_ADDRESS（任意地址皆可收款）。
            // 未白名单时上面的白名单闸门已经要求过双人审批（或显式关闭了该要求），
            // 这里才回落 ONE_TIME_ADDRESS。
            sfResult = sfWhitelistKey
              ? await txService.transferToWhitelist({
                  sourceAccountKey: hotWalletId,
                  destinationWhitelistKey: sfWhitelistKey,
                  destinationAddress: toAddress!,
                  coin: coinKey,
                  chainType,
                  amount: netWithdrawAmount!,
                  note: 'User withdrawal',
                  idempotencyKey: `withdraw:${requestId}`,
                })
              : await txService.withdraw({
                  hotWalletId,
                  hotWalletAddress,
                  toAddress: toAddress!,
                  coin: coinKey,
                  chainType,
                  amount: netWithdrawAmount!,  // 真实出金 = amount - serviceFee（MUSD 回收已按 amount 在 Step1 完成）
                  idempotencyKey: `withdraw:${requestId}`,
                });
          } catch (sfErr: any) {
            // 错误富化：出金热钱包（地址+accountKey+分档）、币种、目的地，直接透传给 Java 日志
            const ctx = `fromWallet=${hotWalletAddress} (accountKey=${hotWalletId}, tier=${useL2 ? 'L2' : 'L1'}, env=${walletIdKey}) coin=${coinKey} to=${toAddress} amount=${netWithdrawAmount} dest=${sfWhitelistKey ? 'WHITELIST' : 'ONE_TIME_ADDRESS'}`;
            const sfMsg = String(sfErr?.message ?? sfErr ?? '');
            console.error(`[Withdraw:Safeheron] create failed: ${sfMsg} | ${ctx}`);

            // ⚠️ 热钱包资金不足（Safeheron 9026 Insufficient amount / 9017 Insufficient transaction fee / 余额不足）：**不标记 failed**，
            // 保持 pending 卡着，等运维补仓后由 Java 重试（Java 侧对非终态错误置 RETRY 继续重试）。
            // 标记 failed 会触发 MUSD 退回 + trade-core 置终态，用户需重新发起——但资金不足是
            // 平台侧可恢复的临时状态，不应把用户出金单判死。其余错误（真失败）仍走 failSafeheronAccounting。
            const isHotWalletInsufficient =
              /9026|9017|insufficient amount|insufficient balance|insufficient transaction fee|余额不足|资金不足|手续费不足/i.test(sfMsg);
            if (!isHotWalletInsufficient) {
              await failSafeheronAccounting(`Safeheron create failed: ${sfMsg}`);
            } else {
              console.warn(`[Withdraw:Safeheron] ⏸️ 热钱包资金不足，出金保持 pending 等待补仓重试: requestId=${requestId} | ${ctx}`);
            }
            throw new Error(`${sfMsg} | ${ctx}`);
          }

          const { markSafeheronWithdrawalSubmitted } = await import('../services/safeheron-withdrawal-accounting');
          await markSafeheronWithdrawalSubmitted(c.env, requestId, {
            safeheronTxKey: `withdraw:${requestId}`,
            musdReclaimTxHash,
            chainOutTxHash: sfResult.txHash,
          });

          console.log('[Withdraw:Safeheron] Submitted:', { requestId, txKey: sfResult.txKey, toAddress, amount, netWithdrawAmount, serviceFee, coinKey, chainType, detectedChain, destType: sfWhitelistKey ? 'WHITELIST' : 'ONE_TIME_ADDRESS', totalMs: Date.now() - reqStart });

          return c.json({
            success: true,
            data: {
              requestId,
              privyTransactionId: sfResult.txKey,
              coboTransactionId: sfResult.txKey,
              status: 'submitted',
              provider: 'safeheron',
              destinationType: sfWhitelistKey ? 'WHITELISTING_ACCOUNT' : 'ONE_TIME_ADDRESS',
              message: 'Safeheron withdrawal submitted, pending MPC signing',
              musdTxHash: musdReclaimTxHash ?? null,
            },
          });
        }

        // Privy 默认路径（付款腿严格幂等：见 claimPayoutOnce —— 重放不会二次广播付款）
        let result: { txHash: string; explorerUrl: string; replayed: boolean };
        try {
          // 注意：这里沿用原来的 `amount`（毛额）而不是 netWithdrawAmount，本次改动不动金额语义。
          // Safeheron 分支付的是 netWithdrawAmount（已扣 serviceFee），这条 Privy 金库分支付毛额，
          // 两条通道对同一笔单的实付金额差一个服务费 —— 已单独上报，不在本次安全修复里改。
          result = await claimPayoutOnce(c.env, requestId, () => handlePrivyTransfer(c.env, {
            fromAddress,
            toAddress,
            amount,
            token: tokenSymbol,
            requestId,
            memo,
          }));
        } catch (payoutErr: any) {
          if (payoutErr instanceof PayoutInFlightError) {
            console.error(`[Withdraw:Privy] ${payoutErr.message}`);
            return c.json({ success: false, error: payoutErr.message, data: { requestId } }, 409);
          }
          throw payoutErr;
        }
        console.log(`[Withdraw:Privy] Submitted: requestId=${requestId} tx=${result.txHash} replayed=${result.replayed} totalMs=${Date.now() - reqStart}`);

        return c.json({
          success: true,
          data: {
            requestId,
            privyTransactionId: result.txHash,
            coboTransactionId: result.txHash,
            status: "confirmed",
            message: result.replayed ? "Withdraw already submitted (idempotent replay)" : "Withdraw submitted",
            explorerUrl: result.explorerUrl,
            musdTxHash: musdReclaimTxHash ?? null,
          },
        });
      }

      // 用户 Privy 钱包 - 通过 tradeAccountId 查找 walletId
      if (tradeAccountId) {
        const walletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${tradeAccountId}`);
        const walletAddress = walletId ? await c.env.stateStore?.get(`solana:wallet:address:${walletId}`) : null;

        if (walletAddress && walletAddress.toLowerCase() === fromAddress.toLowerCase()) {
          console.log('[Withdraw] Using user Privy wallet');

          // amount 是小数字符串（如 "10"）；microunits 复用入口严格校验过的 amountMicro，
          // 不再本地 parseFloat 二次解析（保证账本/闸门/实付三处同一口径）
          const d1 = c.env.D1_SAFEHERON_DATABASE;
          const userId = String(tradeAccountId);
          const withdrawalId = requestId;

          // 1. 冻结余额 + 写 withdrawal_initiated 账本
          if (d1) {
            const db = drizzle(d1);
            await freezeBalance({
              userId,
              tokenId: 'SOL_USDC',
              amount: amountMicro,
              withdrawalId,
              db,
            });
          }

          try {
            // 2. 回收用户 MUSD（用户【MUSD 交易钱包】→ MUSD 管理钱包，transfer 回平台，非 burn），按 amount 全额
            //    双钱包拆分：MUSD 在 MUSD 交易钱包（非收款钱包 fromAddress）；存量用户回退原钱包。
            //    回收不足（含无 MUSD 钱包）直接拒绝出金：Step3 的付款金额只信任实际回收量，
            //    放行回收不足的请求会导致平台付出的真实资产超过实际收回的 MUSD（与 vault 路径 Step1 一致）。
            const { getPlatformWallet, PlatformWalletType } = await import('../services/platform-wallet');
            const { getUserMusdWallet } = await import('../services/musd');
            const _musdW = await getUserMusdWallet(c.env, String(tradeAccountId));
            const manager = await getPlatformWallet(c.env, PlatformWalletType.MUSD_MANAGER);
            const musdDest = manager?.address ?? (c.env as any).LB_LD_SOL_ADDRESS;
            const MUSD_MINT = 'MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd';
            const rpcUrl = `https://rpc.ankr.com/solana/${(c.env as any).ANKR_API_KEY}`;
            let onChainMicro = 0n;
            if (_musdW) {
              try {
                const ataResp = await fetch(rpcUrl, {
                  method: 'POST', headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner',
                    params: [_musdW.address, { mint: MUSD_MINT }, { encoding: 'jsonParsed' }] }),
                });
                const ataData = await ataResp.json() as any;
                const rawAmt = ataData?.result?.value?.[0]?.account?.data?.parsed?.info?.tokenAmount?.amount;
                if (rawAmt) onChainMicro = BigInt(rawAmt);
              } catch { /* RPC 失败保守视为 0，下面按余额不足拒绝 */ }
            }
            const reclaimMicro = onChainMicro < BigInt(amountMicro) ? onChainMicro : BigInt(amountMicro);
            if (!musdDest || !_musdW || reclaimMicro < BigInt(amountMicro)) {
              return c.json({
                success: false,
                error: `MUSD reclaim insufficient: onChain=${onChainMicro}, requested=${amountMicro}, musdWallet=${_musdW?.address ?? 'none'}. Withdrawal refused to avoid paying out more than reclaimed.`,
              }, 400);
            }
            try {
              await handleUserPrivyTransfer(c.env, _musdW.walletId, {
                fromAddress: _musdW.address,
                toAddress: musdDest,
                amount: (Number(reclaimMicro) / 1_000_000).toFixed(6),
                token: 'MUSD',
                requestId: `${requestId}-musd-reclaim`,
                memo: `musd_reclaim:withdraw:${requestId}`,
              });
              console.log('[Withdraw:Privy] MUSD reclaimed:', { from: _musdW.address, reclaimMicro: reclaimMicro.toString(), musdDest });
              // 付款金额只信任实际回收量，不信任请求里的原始 amount
              netWithdrawAmount = microToDecimal(reclaimMicro > feeMicroBn ? reclaimMicro - feeMicroBn : 0n);
            } catch (reclaimErr: any) {
              // 回收转账本身失败 → 视同回收失败，拒绝出金，不能让 Step3 在没收到 MUSD 的情况下照常付款
              console.error('[Withdraw:Privy] MUSD reclaim transfer failed:', reclaimErr);
              return c.json({
                success: false,
                error: `MUSD reclaim transfer failed, withdrawal refused: ${reclaimErr?.message ?? reclaimErr}`,
              }, 500);
            }

            // 3. 转 USDC 给用户外部地址（不再 burn）。真实 USDC 出金 = amount - serviceFee（已按实际回收量覆盖）
            //    付款腿严格幂等（claimPayoutOnce）：重放同一 requestId 不会二次广播付款
            const result = await claimPayoutOnce(c.env, requestId, () => handleUserPrivyTransfer(c.env, walletId!, {
              fromAddress,
              toAddress,
              amount: netWithdrawAmount!,
              token: tokenSymbol,
              requestId,
              memo,
            }));

            // 4. 成功：扭除冻结余额 + 写 withdrawal_completed 账本
            if (d1) {
              const db = drizzle(d1);
              await deductFrozenBalance({
                userId,
                tokenId: 'SOL_USDC',
                chainId: 'SOL',
                amount: amountMicro,
                withdrawalId,
                txHash: result.txHash,
                db,
              });
              // 写入 withdrawals 表，供 fund-flow history JOIN 查询 toAddress/status
              await db.insert(coboSchema.withdrawals).values({
                withdrawId: withdrawalId,
                userId,
                walletId: walletId!,
                chainId: 'SOL',
                tokenId: 'SOL_USDC',
                fromAddress: fromAddress!,
                toAddress: toAddress!,
                amount: amountMicro,
                txHash: result.txHash,
                status: 'completed',
                tradeAccountId: String(tradeAccountId),
                createdAt: new Date(),
                updatedAt: new Date(),
                completedAt: new Date(),
              }).onConflictDoNothing();
            }

            return c.json({
              success: true,
              data: {
                requestId,
                privyTransactionId: result.txHash,
                coboTransactionId: result.txHash,
                status: "confirmed",
                message: "Withdraw submitted",
                explorerUrl: result.explorerUrl,
              },
            });
          } catch (transferErr: any) {
            // 付款腿在途（上一次广播结果未知）→ 409，且**不解冻**：冻结额必须留着等对账，
            // 否则「实际已上链 + 这里解冻」= 用户余额凭空多一份
            if (transferErr instanceof PayoutInFlightError) {
              console.error(`[Withdraw:Privy] ${transferErr.message}`);
              return c.json({ success: false, error: transferErr.message, data: { requestId } }, 409);
            }
            // 5. 失败：解冻 + 写 withdrawal_failed 账本
            console.error('[Withdraw] Transfer failed, unfreezing balance:', transferErr);
            if (d1) {
              const db = drizzle(d1);
              await unfreezeBalance({
                userId,
                tokenId: 'SOL_USDC',
                chainId: 'SOL',
                amount: amountMicro,
                withdrawalId,
                failReason: transferErr.message,
                db,
              });
            }
            throw transferErr;
          }
        }
      }

      return c.json({
        success: false,
        error: `Unknown source address: ${fromAddress}. Not LB/LD wallet or user wallet.`
      }, 400);

    } catch (error: any) {
      console.error('[Withdraw] Error:', error);
      return c.json({
        success: false,
        error: error.message || 'Withdraw failed'
      }, 500);
    }
  });

  // POST /api/v1/transfer - 内部转账（消费/退款）
  // 支持 LB/LD Privy 钱包进行 SPL Token 转账
  app.post("/transfer", async (c) => {
    const reqStart = Date.now();
    try {
      const body = await c.req.json() as {
        tradeAccountId?: string;
        fromAddress?: string;
        toAddress?: string;
        amount?: string;
        changeType?: number;
        requestId?: string;
        memo?: string;
        token?: string;
        chainId?: string;
        bizType?: string;   // changeType=6：commission→MUSD_AGENT，gift→MUSD_ACTIVITY，fiat_deposit/adjustment→MUSD_MANAGER；changeType=3：fiat_withdrawal/adjustment→MUSD_MANAGER
      };

      const {
        tradeAccountId,
        amount,
        changeType,
        requestId: providedRequestId,
        memo,
        token = "USDC",
        chainId = "SOL",
        bizType,
      } = body;
      let fromAddress = body.fromAddress;
      let toAddress = body.toAddress;

      // ── changeType=6（返佣/赠金/法币入金/正向调账）：平台钱包 Safeheron 发放 MUSD，无需 fromAddress ──
      // 由 bizType 选源钱包；幂等键由 requestId 派生传给 Safeheron createTransaction，防 Java 重试双发。
      if (changeType === 6) {
        const { payoutMusdFromPlatform } = await import('../services/platform-payout');
        const { PlatformWalletType } = await import('../services/platform-wallet');
        const bt = normalizeMusdManagerBizType(bizType);
        const walletType = (bt === 'gift' || bt === 'activity') ? PlatformWalletType.MUSD_ACTIVITY
          : (bt === 'commission' || bt === 'rebate' || bt === 'agent') ? PlatformWalletType.MUSD_AGENT
          : isMusdManagerPayoutBizType(bt) ? PlatformWalletType.MUSD_MANAGER
          : null;
        if (!walletType) {
          return c.json({ success: false, error: "changeType=6 requires bizType: 'commission' | 'gift' | 'fiat_deposit' | 'adjustment'" }, 400);
        }
        if (!tradeAccountId || !amount) {
          return c.json({ success: false, error: "changeType=6 requires tradeAccountId and amount" }, 400);
        }
        const payoutAmountMicro = decimalToMicro(String(amount));
        if (payoutAmountMicro === null || payoutAmountMicro <= 0n) {
          return c.json({ success: false, error: 'amount must be a positive decimal value' }, 400);
        }
        const adjustmentPayout = bt === 'adjustment';
        const reqId = providedRequestId || `${adjustmentPayout ? 'ADJUST' : 'GIFT'}-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
        const txKey = `${adjustmentPayout ? 'adjust_' : 'gift_'}${reqId.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
        // 幂等：以 requestId 去重，防 Java 重试双发；Safeheron customerRefId 再做一层兜底。
        const dedupKey = adjustmentPayout ? `adjustment:payout:${reqId}` : `gift:payout:${reqId}`;
        const prior = await c.env.stateStore?.get(dedupKey);
        if (prior) {
          return c.json({
            success: true,
            data: { requestId: reqId, privyTransactionId: prior, coboTransactionId: prior, status: 'confirmed', message: `${bt} already paid (idempotent)` },
          });
        }
        try {
          const r = await payoutMusdFromPlatform(c.env, walletType, String(tradeAccountId), amount, memo || `${bt} payout ${reqId}`, txKey, bt);
          await c.env.stateStore?.put(dedupKey, r.txHash, { expirationTtl: 86400 * 30 });
          if (isMusdManagerPayoutBizType(bt)) {
            const { recordMusdTask } = await import('../services/musd-tx-log');
            await recordMusdTask(c.env, {
              taskId: `mint:${txKey}`,
              type: 'mint',
              userId: String(tradeAccountId),
              userAddress: r.toAddress,
              txHash: r.txHash,
              amountMicro: payoutAmountMicro,
              relatedOrderId: reqId,
              status: 'on_chain_confirming',
            });
          }
          console.log(`[Transfer] changeType=6 ${bt} → ${walletType}: user=${tradeAccountId} amount=${amount} tx=${r.txHash} reqId=${reqId} totalMs=${Date.now() - reqStart}`);
          return c.json({
            success: true,
            data: { requestId: reqId, privyTransactionId: r.txHash, coboTransactionId: r.txHash, status: 'confirmed', message: `${bt} payout submitted` },
          });
        } catch (err: any) {
          console.error(`[Transfer] changeType=6 ${bt} payout failed: user=${tradeAccountId} reqId=${reqId}: ${err.message}`, err);
          return c.json({ success: false, error: err.message }, 500);
        }
      }

      // ── changeType=4（成交盈利 / 退款，LB→用户 MUSD）：从 MUSD_LD 结算钱包发放，独立于 Java 传的 fromAddress ──
      // 不再依赖 isLbLdWallet(fromAddress) 命中：直接按 walletType=MUSD_LD 解析；未配置直接拒绝。
      if (changeType === 4 && (token === 'MUSD' || token === 'SOL_MUSD') && tradeAccountId && amount) {
        const { payoutMusdFromPlatform } = await import('../services/platform-payout');
        const { PlatformWalletType } = await import('../services/platform-wallet');
        const reqId = providedRequestId || `SETTLE4-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
        const txKey = `settle4_${reqId.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
        const dedupKey = `settle4:payout:${reqId}`;
        const prior = await c.env.stateStore?.get(dedupKey);
        if (prior) {
          return c.json({
            success: true,
            data: { requestId: reqId, privyTransactionId: prior, coboTransactionId: prior, status: 'confirmed', message: 'Refund/profit already paid (idempotent)' },
          });
        }
        try {
          const r = await payoutMusdFromPlatform(c.env, PlatformWalletType.MUSD_LD, String(tradeAccountId), amount, memo || `settlement profit ${reqId}`, txKey);
          await c.env.stateStore?.put(dedupKey, r.txHash, { expirationTtl: 86400 * 30 });
          console.log(`[Transfer] changeType=4 profit → MUSD_LD: user=${tradeAccountId} amount=${amount} tx=${r.txHash} reqId=${reqId} totalMs=${Date.now() - reqStart}`);
          return c.json({
            success: true,
            data: { requestId: reqId, privyTransactionId: r.txHash, coboTransactionId: r.txHash, status: 'confirmed', message: 'Refund transfer submitted' },
          });
        } catch (err: any) {
          console.error(`[Transfer] changeType=4 profit payout failed: user=${tradeAccountId} reqId=${reqId}: ${err.message}`, err);
          return c.json({ success: false, error: err.message }, 500);
        }
      }

      // 法币出金/负向调账的管理钱包目标完全由 backend 解析；未配置时 fail-closed，
      // 不能回退到 Java 传入的占位地址，否则会把回收款打到错误的钱包。
      const managerReclaim = changeType === 3 && token === 'MUSD'
        && isMusdManagerReclaimBizType(bizType);
      if (managerReclaim) {
        try {
          const { getPlatformWallet, PlatformWalletType } = await import('../services/platform-wallet');
          const managerWallet = await getPlatformWallet(c.env, PlatformWalletType.MUSD_MANAGER);
          if (!managerWallet?.address) {
            return c.json({ success: false, error: 'MUSD_MANAGER platform wallet is not configured' }, 503);
          }
          toAddress = managerWallet.address;
        } catch (e: any) {
          console.error(`[Transfer] MUSD_MANAGER 解析失败，拒绝管理钱包回收: ${e?.message}`, e);
          return c.json({ success: false, error: 'MUSD_MANAGER platform wallet is unavailable' }, 503);
        }
      }

      // changeType=3 的真实转出方是用户 MUSD 钱包，优先按 tradeAccountId 从 backend KV 解析。
      if (tradeAccountId && !fromAddress && changeType === 3 && token === 'MUSD') {
        const musdWalletId = await c.env.stateStore?.get(`solana:wallet:musd:trade-account:${tradeAccountId}`);
        const musdWalletAddress = musdWalletId
          ? await c.env.stateStore?.get(`solana:wallet:musd:address:${musdWalletId}`)
          : null;
        if (musdWalletAddress) fromAddress = musdWalletAddress;
      }

      // TRADE_RECORD 成交记录：fromAddress(changeType=3,用户→LB) 或 toAddress(changeType=4,LB→用户)
      // 为空时，从 tradeAccountId 解析用户 Solana 钱包地址（entity 不填地址，由 backend 查 KV 补全）
      if (tradeAccountId && (!fromAddress || !toAddress)) {
        const _wid = await c.env.stateStore?.get(`solana:wallet:trade-account:${tradeAccountId}`);
        const _userAddr = _wid ? await c.env.stateStore?.get(`solana:wallet:address:${_wid}`) : null;
        if (_userAddr) {
          if (!fromAddress && changeType === 3) fromAddress = _userAddr;
          if (!toAddress && changeType === 4) toAddress = _userAddr;
        }
      }

      if (!fromAddress || !toAddress || !amount) {
        return c.json({
          success: false,
          error: "Missing required parameters: fromAddress, toAddress, amount"
        }, 400);
      }
      const transferAmountMicro = decimalToMicro(String(amount));
      if (transferAmountMicro === null || transferAmountMicro <= 0n) {
        return c.json({ success: false, error: 'amount must be a positive decimal value' }, 400);
      }

      console.log('[Transfer] Request:', {
        fromAddress,
        toAddress,
        amount,
        changeType,
        token,
      });

      // 生成 requestId
      const requestId = providedRequestId || `TF-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

      // 检查是否是平台钱包（LB/LD 金库）：查 D1 platform_wallets（sol_collect 归集 / withdraw_hot 出金热钱包等）
      const { listPlatformWallets: _listPwForTransfer } = await import('../services/platform-wallet');
      const _platformWalletsForTransfer = await _listPwForTransfer(c.env);
      const isLbLdWallet = _platformWalletsForTransfer.some(w => w.address?.toLowerCase() === fromAddress.toLowerCase());

      if (isLbLdWallet) {
        // 幂等：requestId 去重，防 Java RETRY 重复广播。
        // 此路径自行 sendTransaction（无 provider 幂等），若广播成功但响应丢失，
        // Java 会标 RETRY 再发一次，缺去重则会重复转账。仅广播成功后写入 KV，
        // simulation failed（未上链）不写入，故失败重试不被误挡。
        const lbDedupKey = `lbtransfer:${requestId}`;
        const lbPrior = await c.env.stateStore?.get(lbDedupKey);
        if (lbPrior) {
          console.log(`[Transfer] LB/LD idempotent hit: requestId=${requestId} tx=${lbPrior}`);
          return c.json({
            success: true,
            data: {
              requestId,
              privyTransactionId: lbPrior,
              coboTransactionId: lbPrior,
              status: "confirmed",
              message: "Transfer already submitted (idempotent)",
              explorerUrl: `https://solscan.io/tx/${lbPrior}`,
            },
          });
        }

        // 注：成交结算 MUSD（消费 changeType=3 / 盈利 changeType=4）已分别在用户钱包分支、
        // 以及上方 changeType=4 专用块处理（走 MUSD_LD Safeheron）。此 isLbLdWallet 分支仅剩
        // 平台钱包 USDC 等非 MUSD 转账，直接 Privy 签名发出。
        console.log('[Transfer] Using LB/LD Privy wallet for transfer');
        const result = await handlePrivyTransfer(c.env, {
          fromAddress,
          toAddress,
          amount,
          token,
          requestId,
          memo,
        });
        const txHash = result.txHash;
        const explorerUrl = result.explorerUrl;

        // 广播成功后写入幂等键（30 天 TTL，与 changeType=6 一致）
        await c.env.stateStore?.put(lbDedupKey, txHash, { expirationTtl: 86400 * 30 });
        console.log(`[Transfer] LB/LD wallet transfer done: requestId=${requestId} changeType=${changeType} tx=${txHash} totalMs=${Date.now() - reqStart}`);

        return c.json({
          success: true,
          data: {
            requestId,
            privyTransactionId: txHash,
            coboTransactionId: txHash, // 兼容旧字段
            status: "confirmed",
            message: changeType === 3 ? "Consume transfer submitted" : "Refund transfer submitted",
            explorerUrl,
          },
        });
      }

      // 非 LB/LD 钱包 - 检查是否是用户的 Privy 钱包
      // 通过 tradeAccountId 查找用户钱包
      if (tradeAccountId) {
        const walletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${tradeAccountId}`);
        const walletAddress = walletId ? await c.env.stateStore?.get(`solana:wallet:address:${walletId}`) : null;

        // 双钱包拆分后，MUSD 结算(changeType=3)等场景 Java 传的 fromAddress 是用户【MUSD 钱包】
        // （非收款钱包），需一并识别，否则会跌穿到下方 "Unknown source address" 400。
        const musdWalletId = await c.env.stateStore?.get(`solana:wallet:musd:trade-account:${tradeAccountId}`);
        const musdWalletAddress = musdWalletId ? await c.env.stateStore?.get(`solana:wallet:musd:address:${musdWalletId}`) : null;

        const matchesReceivingWallet = walletAddress && walletAddress.toLowerCase() === fromAddress.toLowerCase();
        const matchesMusdWallet = musdWalletAddress && musdWalletAddress.toLowerCase() === fromAddress.toLowerCase();

        if (matchesReceivingWallet || matchesMusdWallet) {
          console.log(`[Transfer] Using user Privy wallet for transfer (${matchesMusdWallet ? 'MUSD wallet' : 'receiving wallet'})`);

          // 幂等：requestId 去重，防 Java RETRY 重复执行。
          // 此分支含 D1 账本副作用（freeze/burn/transfer/deduct/insert withdrawals），
          // 重复执行不仅重复转账还会重复冻结扣款，故检查放在 freeze 之前。
          // 仅各子分支全部副作用成功后写入 KV，失败重试不被误挡。
          const userDedupKey = `usertransfer:${requestId}`;
          const userPrior = await c.env.stateStore?.get(userDedupKey);
          if (userPrior) {
            console.log(`[Transfer] user wallet idempotent hit: requestId=${requestId} tx=${userPrior}`);
            return c.json({
              success: true,
              data: {
                requestId,
                privyTransactionId: userPrior,
                coboTransactionId: userPrior,
                status: "confirmed",
                message: "Transfer already submitted (idempotent)",
                explorerUrl: `https://solscan.io/tx/${userPrior}`,
              },
            });
          }

          // 划转(5)：用户↔用户 MUSD 直转（2026-07-19 新语义，Java toAddress=对方 MUSD 钱包地址）。
          // 走 TransferChecked——musd-v4 白名单 policy 按 mint==MUSD 放行任意收款人，普通 Transfer
          // 只能转 4 平台钱包。旧实现（USDC 转账+源侧 burn）已废弃：链上从未触发过且与新语义不符。
          if (changeType === 5) {
            console.log('[Transfer] 划转 - 用户↔用户 MUSD 直转 (TransferChecked, Privy 签, memo 合并)');
            const { transferMusdUserToUser } = await import('../services/musd');
            const txHash = await transferMusdUserToUser(
              c.env, transferAmountMicro.toString(), String(tradeAccountId), toAddress, memo,
            );
            await c.env.stateStore?.put(userDedupKey, txHash, { expirationTtl: 86400 * 30 });
            return c.json({
              success: true,
              data: {
                requestId,
                privyTransactionId: txHash,
                coboTransactionId: txHash,
                status: 'confirmed',
                message: 'Transfer submitted',
                explorerUrl: `https://solscan.io/tx/${txHash}`,
              },
            });
          }

          // 纯 MUSD 转账（TRADE_RECORD 成交记录 user→LB，即 LD结算扣费）：直接转，无需冻结 USDC 也无需 burn
          // 双钱包拆分：MUSD 在【MUSD 交易钱包】（非收款钱包 fromAddress）；存量用户回退原钱包。
          if (token === 'MUSD') {
            const { getUserMusdWallet } = await import('../services/musd');
            const _mw = await getUserMusdWallet(c.env, String(tradeAccountId));
            if (!_mw) {
              return c.json({ success: false, error: 'MUSD wallet not found' }, 404);
            }
            // 收款方由 backend 解析平台钱包地址，忽略 Java 传入的目标(原协议金库)：
            //   默认（成交扣费/结算）→ MUSD_LD 结算钱包；
            //   bizType=fiat_withdrawal（法币出金）或 adjustment（负向调账）→ MUSD_MANAGER 管理钱包。
            // 盈利(changeType=4)走上方 payoutMusdFromPlatform(MUSD_LD) 专用块，与此闭环；协议金库不再参与结算。
            const _isManagerReclaim = managerReclaim;
            let _settleDest = toAddress;
            try {
              const { getPlatformWallet, PlatformWalletType } = await import('../services/platform-wallet');
              const _destType = _isManagerReclaim ? PlatformWalletType.MUSD_MANAGER : PlatformWalletType.MUSD_LD;
              // 管理钱包在参数校验前已强制解析并 fail-closed；普通成交结算在此解析 MUSD_LD。
              const _destWallet = _isManagerReclaim ? { address: toAddress } : await getPlatformWallet(c.env, _destType);
              if (_destWallet?.address) {
                _settleDest = _destWallet.address;
                console.log(`[Transfer] MUSD ${_isManagerReclaim ? '管理钱包回收' : '结算扣费'} → ${_destType}(${_destWallet.address})，忽略入参 toAddress=${toAddress}`);
              } else {
                console.warn(`[Transfer] ${_destType} 平台钱包未配置地址，回退入参 toAddress=${toAddress}`);
              }
            } catch (e: any) {
              console.warn(`[Transfer] 解析${_isManagerReclaim ? ' MUSD_MANAGER' : ' MUSD_LD'} 失败，回退入参 toAddress=${toAddress}: ${e?.message}`);
            }
            const result = await handleUserPrivyTransfer(c.env, _mw.walletId, {
              fromAddress: _mw.address,
              toAddress: _settleDest,
              amount,
              token: 'MUSD',
              requestId,
              memo,
              musdTxType: _isManagerReclaim ? 'adjustment' : undefined,
            });
            await c.env.stateStore?.put(userDedupKey, result.txHash, { expirationTtl: 86400 * 30 });
            // 落回收任务（管理后台「MUSD发放回收」页），带结算单号/用户ID；
            // 漏落时 syncMusdTasks cron 从 musd_transactions(recycle) 兜底（单号靠 usertransfer 幂等键反查）
            {
              const { recordMusdTask } = await import('../services/musd-tx-log');
              await recordMusdTask(c.env, {
                taskId: `burn:${result.txHash}`, type: 'burn', txHash: result.txHash,
                userId: String(tradeAccountId), userAddress: _mw.address,
                amountMicro: transferAmountMicro.toString(),
                relatedOrderId: requestId,
              });
            }
            console.log(`[Transfer] MUSD settlement (user Privy) done: requestId=${requestId} changeType=${changeType} tx=${result.txHash} totalMs=${Date.now() - reqStart}`);
            return c.json({
              success: true,
              data: {
                requestId,
                privyTransactionId: result.txHash,
                coboTransactionId: result.txHash,
                status: 'confirmed',
                message: 'MUSD transfer submitted',
                explorerUrl: result.explorerUrl,
              },
            });
          }

          const d1 = c.env.D1_SAFEHERON_DATABASE;
          const userId = String(tradeAccountId);
          const amountMicro = transferAmountMicro.toString();
          const withdrawalId = requestId;

          // 1. 冻结余额 + 写 withdrawal_initiated 账本
          if (d1) {
            const db = drizzle(d1);
            await freezeBalance({
              userId,
              tokenId: 'SOL_USDC',
              amount: amountMicro,
              withdrawalId,
              db,
            });
          }

          // 消费(3)：转 USDC（收款钱包）+ 源侧 burn MUSD。双钱包拆分后 USDC 在收款钱包、MUSD 在 MUSD 钱包，
          // 无法同笔原子 transfer+burn；改为先转 USDC，再单独从 MUSD 钱包 burn（非原子）。
          // 注：现行 Java 流程消费一律 token=MUSD（命中上方分支），此 USDC+burn 分支基本不触发，此处仅保证拆分后正确。
          const consumeBurnAmountMicro = changeType === 3 ? amountMicro : undefined;

          try {
            const result = await handleUserPrivyTransfer(c.env, walletId!, {
              fromAddress,
              toAddress,
              amount,
              token,
              requestId,
              memo,
            });
            if (consumeBurnAmountMicro) {
              try {
                const { burnMusdDirect } = await import('../services/musd');
                await burnMusdDirect(c.env, consumeBurnAmountMicro, String(tradeAccountId), requestId);
              } catch (burnErr: any) {
                console.error('[Transfer] ⚠️ 消费源侧 MUSD burn 失败（需对账核查）:', burnErr);
              }
            }

            // 2. 成功：扣除冻结余额 + 写 withdrawal_completed 账本
            if (d1) {
              const db = drizzle(d1);
              await deductFrozenBalance({
                userId,
                tokenId: 'SOL_USDC',
                chainId: 'SOL',
                amount: amountMicro,
                withdrawalId,
                txHash: result.txHash,
                db,
              });
              // 写入 withdrawals 表，供 fund-flow history JOIN 查询 toAddress/status
              await db.insert(coboSchema.withdrawals).values({
                withdrawId: withdrawalId,
                userId,
                walletId: walletId!,
                chainId: 'SOL',
                tokenId: 'SOL_USDC',
                fromAddress: fromAddress!,
                toAddress: toAddress!,
                amount: amountMicro,
                txHash: result.txHash,
                status: 'completed',
                tradeAccountId: String(tradeAccountId),
                createdAt: new Date(),
                updatedAt: new Date(),
                completedAt: new Date(),
              }).onConflictDoNothing();
            }

            // 账本副作用全部完成后写幂等键
            await c.env.stateStore?.put(userDedupKey, result.txHash, { expirationTtl: 86400 * 30 });

            return c.json({
              success: true,
              data: {
                requestId,
                privyTransactionId: result.txHash,
                coboTransactionId: result.txHash,
                status: "confirmed",
                message: changeType === 3 ? "Consume transfer submitted" : "Refund transfer submitted",
                explorerUrl: result.explorerUrl,
              },
            });
          } catch (transferErr: any) {
            // 3. 失败：解冻 + 写 withdrawal_failed 账本
            console.error('[Transfer] Transfer failed, unfreezing balance:', transferErr);
            if (d1) {
              const db = drizzle(d1);
              await unfreezeBalance({
                userId,
                tokenId: 'SOL_USDC',
                chainId: 'SOL',
                amount: amountMicro,
                withdrawalId,
                failReason: transferErr.message,
                db,
              });
            }
            throw transferErr;
          }
        }
      }

      // 未知钱包地址
      return c.json({
        success: false,
        error: `Unknown source address: ${fromAddress}. Not LB/LD wallet or user wallet.`
      }, 400);

    } catch (error: any) {
      console.error('[Transfer] Error:', error);
      return c.json({
        success: false,
        error: error.message || 'Transfer failed'
      }, 500);
    }
  });

  // GET /api/v1/deposits/pending - 查询待处理充值（mpx-trade 轮询用）
  app.get("/deposits/pending", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getPendingDeposits(c.req.raw);
  });

  // GET /api/v1/musd-deposits/pending - MUSD 到账（已确认、未通知），供 Java 轮询回调 trade-core。
  // 返回【MUSD 钱包地址 + MUSD 发放 tx】：Java 用它回调 trade-core（trade-core 存 MUSD 钱包地址、以此匹配）。
  //
  // 每行独立放行、独立回调，不做 (tradeAccountId, coinKey) 累计/合并——每行本就是各自独立的
  // Safeheron 交易 + 各自独立的 MUSD txHash（见 musd-min-gate.ts 的逐笔独立发放），
  // Java 按各行各自原始金额上账，行数、金额与用户实际入金笔数一一对应。
  app.get("/musd-deposits/pending", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) return c.json({ success: false, error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    try {
      const limit = parseInt(c.req.query('limit') || '100');
      const { drizzle: drzl } = await import('drizzle-orm/d1');
      const { eq: _eq, and: _and, isNull: _isNull, asc: _asc } = await import('drizzle-orm');
      const sch = await import('../database/safeheron-schema');
      const db = drzl(d1, { schema: sch });
      const rows = await db.select().from(sch.musdDeposits)
        .where(_and(_eq(sch.musdDeposits.status, 'confirmed'), _isNull(sch.musdDeposits.notifiedAt)))
        .orderBy(_asc(sch.musdDeposits.createdAt))
        .limit(limit);

      const deposits = rows.map((r) => ({
        id: r.id,
        tradeAccountId: r.tradeAccountId,
        address: r.musdAddress,     // 🔥 MUSD 钱包地址（回调 trade-core 的地址）
        txHash: r.musdTxHash,       // 🔥 该笔独立的 MUSD 发放交易签名
        amount: parseFloat(r.amount).toFixed(6),   // 🔥 该笔原始金额（不合并）
        token: r.coinKey,
        coinKey: r.coinKey,
        chainNetwork: r.chainNetwork,
        contractAddress: r.contractAddress,
        depositTxHash: r.depositTxHash,
        createdAt: r.createdAt instanceof Date ? r.createdAt.getTime() : r.createdAt,
      }));
      return c.json({ success: true, deposits });
    } catch (e: any) {
      console.error('[musd-deposits/pending] error:', e);
      return c.json({ success: false, error: e.message }, 500);
    }
  });

  // POST /api/v1/musd-deposits/mark-notified - Java 回调 trade-core 成功后标记已通知（防重复回调）。
  // Body: { ids?: number[] } 或 { depositTxHash?: string }
  app.post("/musd-deposits/mark-notified", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) return c.json({ success: false, error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    try {
      const body = await c.req.json<{ ids?: number[]; depositTxHash?: string }>();
      const { drizzle: drzl } = await import('drizzle-orm/d1');
      const { eq: _eq, inArray: _inArray } = await import('drizzle-orm');
      const sch = await import('../database/safeheron-schema');
      const db = drzl(d1, { schema: sch });
      if (body.ids && body.ids.length > 0) {
        await db.update(sch.musdDeposits).set({ notifiedAt: new Date() }).where(_inArray(sch.musdDeposits.id, body.ids));
      } else if (body.depositTxHash) {
        await db.update(sch.musdDeposits).set({ notifiedAt: new Date() }).where(_eq(sch.musdDeposits.depositTxHash, body.depositTxHash));
        // 合并放行的组：连带标记全部成员（见 pending 端点的 KV 快照），防下轮重复放行双计
        const groupRaw = await c.env.stateStore?.get(`musd:notify:group:${body.depositTxHash}`);
        if (groupRaw) {
          try {
            const groupIds = JSON.parse(groupRaw) as number[];
            await db.update(sch.musdDeposits).set({ notifiedAt: new Date() }).where(_inArray(sch.musdDeposits.id, groupIds));
            await c.env.stateStore?.delete(`musd:notify:group:${body.depositTxHash}`);
            console.log(`[musd-deposits/mark-notified] 连带标记合并组: ${groupIds}`);
          } catch (ge: any) {
            console.error('[musd-deposits/mark-notified] group mark failed:', ge.message);
          }
        }
      } else {
        return c.json({ success: false, error: "ids or depositTxHash required" }, 400);
      }
      return c.json({ success: true });
    } catch (e: any) {
      console.error('[musd-deposits/mark-notified] error:', e);
      return c.json({ success: false, error: e.message }, 500);
    }
  });

  // GET /api/v1/addresses/all - 获取所有钱包地址（mpx-trade 充值轮询用）
  app.get("/addresses/all", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getAllAddresses(c.req.raw);
  });

  // GET /api/v1/deposit/history
  app.get("/deposit/history", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getDepositHistory(c.req.raw);
  });

  // GET /api/v1/withdraw/history
  app.get("/withdraw/history", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getWithdrawalHistory(c.req.raw);
  });

  // ==================== 钱包管理 API ====================
  
  // POST /api/v1/wallets/create - 创建 MPC 组织控制钱包
  app.post("/wallets/create", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.createWallet(c.req.raw);
  });

  // GET /api/v1/wallets/list - 列出所有钱包
  app.get("/wallets/list", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.listWallets(c.req.raw);
  });

  // GET /api/v1/wallets/musd-ids - MUSD 交易钱包 walletId 名单（kv_store 登记口径）。
  // 供 misc/privy_owner_policy_patch.py 在无 wrangler 的机器上区分 solana 收款/MUSD 钱包挂哪个 policy。
  // 注意：必须注册在 /wallets/:walletId 之前，否则被参数路由吞掉
  app.get("/wallets/musd-ids", async (c) => {
    try {
      const rows = await c.env.D1_SAFEHERON_DATABASE!.prepare(
        `SELECT key FROM kv_store WHERE key LIKE 'solana:wallet:musd:address:%'`,
      ).all<{ key: string }>();
      const ids = (rows.results ?? []).map((r) => r.key.split(":").pop());
      return c.json({ success: true, data: { count: ids.length, walletIds: ids } });
    } catch (error: any) {
      return c.json({ success: false, error: error?.message || String(error) }, 500);
    }
  });

  // GET /api/v1/wallets/policy-audit - 手动触发 Privy 钱包策略巡检（?alert=true 强制推 Lark）
  app.get("/wallets/policy-audit", async (c) => {
    try {
      const { auditPrivyWalletPolicies } = await import("../cron/privy-policy-audit");
      const forceAlert = c.req.query("alert") === "true";
      const result = await auditPrivyWalletPolicies(c.env, forceAlert);
      return c.json({ success: true, data: result });
    } catch (error: any) {
      console.error("policy-audit error:", error);
      return c.json({ success: false, error: error?.message || String(error) }, 500);
    }
  });

  // GET /api/v1/wallets/:walletId - 查询钱包详情
  app.get("/wallets/:walletId", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const walletId = c.req.param("walletId");
    const handler = new CoboApiHandler(d1, c.env);
    return handler.getWallet(c.req.raw, walletId);
  });

  // GET /api/v1/wallet - 根据 userId 查询用户钱包
  app.get("/wallet", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getUserWallet(c.req.raw);
  });

  // POST /api/v1/wallet/create - 为用户创建钱包 (使用 Privy Server Wallet)
  app.post("/wallet/create", async (c) => {
    try {
      const body = await c.req.json();
      const { tradeAccountId, userId, walletName, chain = "SOL" } = body;
      
      // 使用 tradeAccountId 或 userId 作为唯一标识
      const accountId = tradeAccountId || userId;
      
      if (!accountId) {
        return c.json({
          code: 400,
          msg: "Missing tradeAccountId or userId",
          success: false,
          error: "Missing tradeAccountId or userId"
        }, 400);
      }

      console.log('[v1/wallet/create] Creating Privy Server Wallet for tradeAccountId:', accountId);

      // 检查是否已存在钱包
      const existingWalletId = await c.env.stateStore?.get(`solana:wallet:trade-account:${accountId}`);
      if (existingWalletId) {
        const walletAddress = await c.env.stateStore?.get(`solana:wallet:address:${existingWalletId}`);
        
        console.log('[v1/wallet/create] TradeAccount already has wallet:', walletAddress);

        // 标记热钱包（钉钉返回地址，说明用户即将充値）
        if (walletAddress) {
          await c.env.stateStore?.put(`deposit:hot:solana:${walletAddress}`, '1', { expirationTtl: 14400 });
        }

        // 自愈：若首次创建时那次 D1 userDepositAddresses 写入瞬时失败，靠每次访问这里补插一次
        // （onConflictDoNothing 幂等，代价可忽略）。否则地址会永久卡在"能收款/能发MUSD、但归集
        // 链路查无此人"的分裂态——归集只认 userDepositAddresses，不认 KV/monitored_wallets。
        if (walletAddress && c.env.D1_SAFEHERON_DATABASE) {
          try {
            const { drizzle } = await import('drizzle-orm/d1');
            const coboSchema = await import('../database/privy-schema');
            const db = drizzle(c.env.D1_SAFEHERON_DATABASE, { schema: coboSchema });
            const now = new Date();
            await db.insert(coboSchema.userDepositAddresses).values({
              userId: String(accountId),
              chainId: 'SOL',
              address: walletAddress,
              walletId: existingWalletId,
              addressIndex: 0,
              status: 'active',
              createdAt: now,
              updatedAt: now,
            }).onConflictDoNothing();
          } catch (dbError: any) {
            console.error('[v1/wallet/create] ⚠️ self-heal D1 write failed:', dbError);
          }
        }

        // 已有钱包：仅【查询】MUSD 钱包（不创建——只新注册才建，存量用户保持单钱包+回退）
        const exMusdWalletId = await c.env.stateStore?.get(`solana:wallet:musd:trade-account:${accountId}`);
        const exMusdAddress = exMusdWalletId
          ? await c.env.stateStore?.get(`solana:wallet:musd:address:${exMusdWalletId}`)
          : null;
        // 确保多链收款地址就绪并取回（幂等）
        let exChains: any[] = [];
        try {
          const { buildUserChainAddresses } = await import('./deposit-address');
          const r = await buildUserChainAddresses(c.env, String(accountId), null, { ensure: true });
          exChains = Array.isArray(r) ? r : (r ? [r] : []);
        } catch (e: any) {
          console.error('[v1/wallet/create] ⚠️ ensure ETH/TRON (existing) failed:', e);
        }
        const exPick = (id: string) => exChains.find(d => d?.chainId === id) ?? {} as any;
        const exEth = exPick('ETH');
        const exTron = exPick('TRON');

        return c.json({
          code: 200,
          msg: "操作成功",
          success: true,
          data: {
            walletAddress: walletAddress,
            tradeAccountId: accountId,
            walletId: existingWalletId,
            walletName: walletName || `wallet_${accountId}`,
            walletType: "Privy Server Wallet",
            isNew: false,
            message: "TradeAccount already has a wallet address",
            receiving: {
              sol: walletAddress,
              ethereum: exEth.address ?? null,
              tron: exTron.address ?? null,
              evmWalletId: exEth.walletId ?? null,
              tronWalletId: exTron.walletId ?? null,
            },
            musd: {
              sol: exMusdAddress ?? null,   // 存量用户为 null → MUSD 走回退原钱包
              walletId: exMusdWalletId ?? null,
            },
          }
        });
      }

      // 创建 Privy Server Wallet
      const { PrivyClient } = await import('@privy-io/node');
      const privyNode = new PrivyClient({
        appId: c.env.PRIVY_APP_ID || '',
        appSecret: c.env.PRIVY_APP_SECRET || '',
      });

      const authKeyId = c.env.SESSION_SIGNER_ID;
      if (!authKeyId) {
        return c.json({
          code: 500,
          msg: "SESSION_SIGNER_ID not configured",
          success: false,
          error: "SESSION_SIGNER_ID not configured"
        }, 500);
      }

      // owner=Mullet-Owner + additional_signers=[server-sign] + Solana 转账白名单 policy（单一真源 utils/wallet-policy.ts）
      const wallet = await createServerWalletWithPolicy(privyNode, c.env, 'solana');

      console.log('[v1/wallet/create] Created Privy Solana wallet:', wallet.address);

      // 存储钱包映射到 KV
      await c.env.stateStore?.put(`solana:wallet:trade-account:${accountId}`, wallet.id);
      await c.env.stateStore?.put(`solana:wallet:address:${wallet.id}`, wallet.address);
      await c.env.stateStore?.put(`solana:wallet:owner:${wallet.id}`, accountId);
      await c.env.stateStore?.put(`solana:wallet:by-address:${wallet.address}`, accountId);
      await addMonitoredWallet(c.env, 'solana', wallet.address, String(accountId));

      // 标记热钱包（新建钱包，说明用户即将充值）
      await c.env.stateStore?.put(`deposit:hot:solana:${wallet.address}`, '1', { expirationTtl: 14400 });

      // 🔥 同时写入 D1 数据库的 userDepositAddresses 表，供 Java 轮询充值使用
      const d1 = c.env.D1_SAFEHERON_DATABASE;
      if (d1) {
        try {
          const { drizzle } = await import('drizzle-orm/d1');
          const coboSchema = await import('../database/privy-schema');
          const db = drizzle(d1, { schema: coboSchema });
          
          const now = new Date();
          await db.insert(coboSchema.userDepositAddresses).values({
            userId: String(accountId),
            chainId: 'SOL', // Solana
            address: wallet.address,
            walletId: wallet.id,
            addressIndex: 0,
            status: 'active',
            createdAt: now,
            updatedAt: now,
          });
          console.log('[v1/wallet/create] ✅ Saved address to D1 userDepositAddresses table');
        } catch (dbError: any) {
          // D1 写入失败不影响返回，只记录日志
          console.error('[v1/wallet/create] ⚠️ Failed to save to D1:', dbError);
        }
      }

      // ── 创建第二个 Solana 钱包：MUSD 交易钱包（持 MUSD：入金发放/出金回收/LD结算/返佣/活动奖励）──
      // 与收款钱包分离；【不】写 deposit:hot / userDepositAddresses —— 它不收款、不参与入金扫描与归集。
      let musdWalletAddress: string | null = null;
      let musdWalletId: string | null = null;
      try {
        // MUSD 交易钱包挂独立 policy（solana-musd，白名单为 MUSD 平台钱包）
        const musdWallet = await createServerWalletWithPolicy(privyNode, c.env, 'solana', 'solana-musd');
        musdWalletAddress = musdWallet.address;
        musdWalletId = musdWallet.id;
        await c.env.stateStore?.put(`solana:wallet:musd:trade-account:${accountId}`, musdWallet.id);
        await c.env.stateStore?.put(`solana:wallet:musd:address:${musdWallet.id}`, musdWallet.address);
        await c.env.stateStore?.put(`solana:wallet:musd:by-address:${musdWallet.address}`, accountId);
        console.log('[v1/wallet/create] Created Privy Solana MUSD wallet:', musdWallet.address);
      } catch (e: any) {
        console.error('[v1/wallet/create] ⚠️ Failed to create MUSD wallet:', e);
      }

      // ── 确保并取回多链收款地址（SOL/ETH/TRON，全 Privy）──
      let receivingChains: any[] = [];
      try {
        const { buildUserChainAddresses } = await import('./deposit-address');
        const r = await buildUserChainAddresses(c.env, String(accountId), null, { ensure: true });
        receivingChains = Array.isArray(r) ? r : (r ? [r] : []);
      } catch (e: any) {
        console.error('[v1/wallet/create] ⚠️ Failed to ensure ETH/TRON addresses:', e);
      }
      const pick = (id: string) => receivingChains.find(d => d?.chainId === id) ?? {} as any;
      const ethAddr = pick('ETH');
      const tronAddr = pick('TRON');

      // 返回与 Java 兼容的格式（walletAddress 兼容旧字段=收款 SOL；新增 receiving/musd 区分地址）
      return c.json({
        code: 200,
        msg: "操作成功",
        success: true,
        data: {
          walletAddress: wallet.address,
          tradeAccountId: accountId,
          walletId: wallet.id,
          walletName: walletName || `wallet_${accountId}`,
          walletType: "Privy Server Wallet",
          isNew: true,
          message: "Created new Privy Server Wallet",
          // 双钱包拆分：收款（SOL/ETH/TRON）与 MUSD 交易钱包区分，供 Java/trade-core 存储
          receiving: {
            sol: wallet.address,
            ethereum: ethAddr.address ?? null,
            tron: tronAddr.address ?? null,
            evmWalletId: ethAddr.walletId ?? null,
            tronWalletId: tronAddr.walletId ?? null,
          },
          musd: {
            sol: musdWalletAddress,
            walletId: musdWalletId,
          },
        }
      });

    } catch (error: any) {
      console.error('[v1/wallet/create] Error:', error);
      return c.json({
        code: 500,
        msg: error.message || "Internal server error",
        success: false,
        error: error.message || "Internal server error"
      }, 500);
    }
  });

  // POST /api/v1/addresses/create - 为钱包创建新地址
  app.post("/addresses/create", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.createAddresses(c.req.raw);
  });

  // GET /api/v1/transactions - 查询交易列表
  app.get("/transactions", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getTransactions(c.req.raw);
  });

  // GET /api/v1/transactions/:transactionId - 查询单个交易详情（通过 Solana 签名查链上状态）
  app.get("/transactions/:transactionId", async (c) => {
    const signature = c.req.param("transactionId");
    if (!signature) {
      return c.json({ success: false, error: "Missing transactionId" }, 400);
    }

    try {
      const rpcUrl = `https://rpc.ankr.com/solana/${c.env.ANKR_API_KEY}`;
      const rpcResp = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getSignatureStatuses",
          params: [[signature], { searchTransactionHistory: true }],
        }),
      });
      const rpcData = await rpcResp.json() as any;
      const sigStatus = rpcData?.result?.value?.[0];

      let status: string;
      if (!sigStatus) {
        // 尚未找到（还未落链或很老的交易）
        status = "PENDING";
      } else if (sigStatus.err) {
        status = "FAILED";
      } else if (sigStatus.confirmationStatus === "finalized" || sigStatus.confirmationStatus === "confirmed") {
        status = "CONFIRMED";
      } else {
        status = "CONFIRMING";
      }

      return c.json({
        success: true,
        data: {
          transaction_id: signature,
          transaction_hash: signature,
          status,
          updated_timestamp: Date.now(),
        },
      });
    } catch (error: any) {
      console.error("getTransactionStatus error:", error);
      return c.json({ success: false, error: String(error) }, 500);
    }
  });

  // ==================== Webhooks & Callbacks 回调 ====================

  // POST /api/v1/webhooks/cobo - Cobo Webhook 事件回调 (wallets.transaction.xxx 格式)
  app.post("/webhooks/cobo", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    // 传递 ExecutionContext 以支持 waitUntil 后台任务
    return handler.handleWebhook(c.req.raw, c.executionCtx);
  });

  // POST /api/v1/callbacks/cobo - Cobo 直接交易回调 (Deposit/Withdrawal 格式)
  app.post("/callbacks/cobo", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.handleCallback(c.req.raw);
  });

  // ==================== 测试端点 ====================
  
  // POST /api/v1/test/auto-consolidation
  app.post("/test/auto-consolidation", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.testAutoConsolidation(c.req.raw);
  });

  // GET /api/v1/test/cobo-quote
  app.get("/test/cobo-quote", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.testCoboQuote(c.req.raw);
  });

  // ==================== Cobo 链查询 API ====================

  // GET /api/v1/cobo/chains - 查询所有支持的链
  app.get("/cobo/chains", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getChains(c.req.raw);
  });

  // GET /api/v1/cobo/enabled-chains - 查询已启用的链
  app.get("/cobo/enabled-chains", async (c) => {
    const d1 = c.env.D1_SAFEHERON_DATABASE;
    if (!d1) {
      return c.json({ error: "D1_SAFEHERON_DATABASE not configured" }, 500);
    }

    const handler = new CoboApiHandler(d1, c.env);
    return handler.getEnabledChains(c.req.raw);
  });

  /**
   * POST /api/v1/admin/sweep-wallet-by-id
   * 将指定用户 Privy 钱包的 SOL USDC/USDT 转出到目标地址（管理员批量清仓用）。
   * Body: { walletId: string, walletAddress: string, toAddress: string, token?: 'USDC'|'USDT', amount?: string }
   *   token 省略默认 USDC（向后兼容）；amount 省略时转出该币种全部余额
   */
  app.post('/admin/sweep-wallet-by-id', async (c) => {
    // FIXME：抽任意用户钱包资金，强制专用 VAULT_ADMIN_KEY；通用 ADMIN_API_KEY 无权调用。
    const vaultKey = c.env.VAULT_ADMIN_KEY;
    const provided = c.req.header('X-Vault-Key') || c.req.header('X-Admin-Key') || c.req.header('X-API-Key');
    const ok = timingSafeEqualStr(provided, vaultKey);
    await logAdminAudit(
      { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
      provided, ok ? 'allow' : 'deny',
    );
    if (!ok) {
      return c.json({ success: false, error: 'Unauthorized: VAULT_ADMIN_KEY required' }, 401);
    }
    let body: any;
    try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
    // ⚠️ 契约变更：不再接受 body 里的 authPrivateKey。请求体会落进 shell history / CI 日志 /
    // 代理日志，用 HTTP 传签名私钥等于把它公开。授权私钥一律从 env 解析（见 authKeySource）。
    const { walletId, walletAddress, toAddress, amount } = body;
    if (body.authPrivateKey !== undefined) {
      return c.json({
        success: false,
        error: 'authPrivateKey is no longer accepted over HTTP (signing keys must not travel in request bodies). '
          + 'The authorization key is resolved from env.SESSION_SIGNER_PRIVATE_KEY.',
      }, 400);
    }
    const token = (body.token as string | undefined)?.toUpperCase() || 'USDC';
    if (!walletId || !walletAddress || !toAddress) {
      return c.json({ success: false, error: 'walletId, walletAddress, toAddress are required' }, 400);
    }
    if (token !== 'USDC' && token !== 'USDT') {
      return c.json({ success: false, error: `Unsupported token: ${token} (only USDC/USDT)` }, 400);
    }
    const rpcUrl = `https://rpc.ankr.com/solana/${c.env.ANKR_API_KEY}`;
    try {
      const { PublicKey: PK3 } = await import('@solana/web3.js');
      const { getAssociatedTokenAddressSync: gATA3 } = await import('@solana/spl-token');
      const TOKEN_MINTS3: Record<string, string> = {
        USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
      };
      const mint3 = new PK3(TOKEN_MINTS3[token]!);
      const fromPk3 = new PK3(walletAddress);
      const fromAta3 = gATA3(mint3, fromPk3);

      let amountStr = amount as string | undefined;
      if (!amountStr) {
        const balResp = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountBalance', params: [fromAta3.toBase58()] }),
        });
        const balData = await balResp.json() as any;
        if (balData.error || !balData.result?.value?.amount) {
          return c.json({ success: false, error: `No ${token} token account or balance is 0` }, 400);
        }
        const rawAmt = BigInt(balData.result.value.amount);
        if (rawAmt <= 0n) return c.json({ success: false, error: 'Balance is 0' }, 400);
        amountStr = (Number(rawAmt) / 1_000_000).toString();
      }

      const result = await handleUserPrivyTransfer(c.env, walletId, {
        fromAddress: walletAddress,
        toAddress,
        token,
        amount: amountStr,
        requestId: `sweep-${walletId}-${Date.now()}`,
        // 用户钱包 → SESSION_SIGNER_PRIVATE_KEY（从 env 解析，不经过 HTTP）
        authKeySource: 'session-signer',
      });

      console.log(`[admin/sweep-wallet-by-id] ${walletAddress} → ${toAddress} amount=${amountStr} ${token} tx=${result.txHash}`);
      return c.json({ success: true, data: { walletId, walletAddress, toAddress, token, amount: amountStr, txHash: result.txHash } });
    } catch (err: any) {
      console.error('[admin/sweep-wallet-by-id] error:', err);
      return c.json({ success: false, error: err.message }, 500);
    }
  });

  /**
   * POST /api/v1/admin/sweep-musd-by-id
   * 将指定用户 Privy 钱包的 MUSD 转出到目标地址（管理员批量归集用）。
   * Body: { walletId: string, walletAddress: string, toAddress: string, amount?: string }
   *   amount 省略时转出全部 MUSD 余额
   */
  app.post('/admin/sweep-musd-by-id', async (c) => {
    // 与 /admin/sweep-wallet-by-id 同级风险：抽任意用户钱包的 MUSD，
    // 强制专用 VAULT_ADMIN_KEY；通用 ADMIN_API_KEY（已分发给 Java/docker）无权调用。
    const vaultKey = c.env.VAULT_ADMIN_KEY;
    const provided = c.req.header('X-Vault-Key') || c.req.header('X-Admin-Key') || c.req.header('X-API-Key');
    const ok = timingSafeEqualStr(provided, vaultKey);
    await logAdminAudit(
      { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
      provided, ok ? 'allow' : 'deny',
    );
    if (!ok) {
      return c.json({ success: false, error: 'Unauthorized: VAULT_ADMIN_KEY required' }, 401);
    }
    let body: any;
    try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
    // ⚠️ 契约变更：不再接受 body 里的 authPrivateKey（同 sweep-wallet-by-id）
    const { walletId, walletAddress, toAddress, amount } = body;
    if (body.authPrivateKey !== undefined) {
      return c.json({
        success: false,
        error: 'authPrivateKey is no longer accepted over HTTP (signing keys must not travel in request bodies). '
          + 'The authorization key is resolved from env.SESSION_SIGNER_PRIVATE_KEY.',
      }, 400);
    }
    if (!walletId || !walletAddress || !toAddress) {
      return c.json({ success: false, error: 'walletId, walletAddress, toAddress are required' }, 400);
    }
    const rpcUrl = `https://rpc.ankr.com/solana/${c.env.ANKR_API_KEY}`;
    try {
      const { PublicKey: PK_MUSD } = await import('@solana/web3.js');
      const { getAssociatedTokenAddressSync: gATA_MUSD } = await import('@solana/spl-token');
      const MUSD_MINT_PK = new PK_MUSD('MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd');
      const fromPk_MUSD = new PK_MUSD(walletAddress);
      const fromAta_MUSD = gATA_MUSD(MUSD_MINT_PK, fromPk_MUSD);

      let amountStr = amount as string | undefined;
      if (!amountStr) {
        const balResp = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountBalance', params: [fromAta_MUSD.toBase58()] }),
        });
        const balData = await balResp.json() as any;
        if (balData.error || !balData.result?.value?.amount) {
          return c.json({ success: false, error: 'No MUSD token account or balance is 0' }, 400);
        }
        const rawAmt = BigInt(balData.result.value.amount);
        if (rawAmt <= 0n) return c.json({ success: false, error: 'Balance is 0' }, 400);
        amountStr = (Number(rawAmt) / 1_000_000).toString();
      }

      const result = await handleUserPrivyTransfer(c.env, walletId, {
        fromAddress: walletAddress,
        toAddress,
        token: 'MUSD',
        amount: amountStr,
        requestId: `sweep-musd-${walletId}-${Date.now()}`,
        // 用户钱包 → SESSION_SIGNER_PRIVATE_KEY（从 env 解析，不经过 HTTP）
        authKeySource: 'session-signer',
      });

      console.log(`[admin/sweep-musd-by-id] ${walletAddress} → ${toAddress} amount=${amountStr} MUSD tx=${result.txHash}`);
      return c.json({ success: true, data: { walletId, walletAddress, toAddress, amount: amountStr, txHash: result.txHash } });
    } catch (err: any) {
      console.error('[admin/sweep-musd-by-id] error:', err);
      return c.json({ success: false, error: err.message }, 500);
    }
  });

  /**
   * POST /api/v1/admin/sweep-lbld-musd
   * 将旧 LB/LD Privy 钱包的 MUSD 转出到目标地址，使用 LB_LD_AUTH_ID + LB_LD_PRIVATE_KEY 签名。
   * Body: { toAddress: string, walletAddress?: string, amount?: string }
   */
  app.post('/admin/sweep-lbld-musd', async (c) => {
    const adminKey = c.env.ADMIN_API_KEY;
    const provided = c.req.header('X-Admin-Key') || c.req.header('X-API-Key');
    const ok = timingSafeEqualStr(provided, adminKey);
    await logAdminAudit(
      { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
      provided, ok ? 'allow' : 'deny',
    );
    if (!ok) {
      return c.json({ success: false, error: 'Unauthorized' }, 401);
    }
    let body: any;
    try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
    const { toAddress, walletAddress, amount } = body;
    if (!toAddress) return c.json({ success: false, error: 'toAddress is required' }, 400);

    const lbLdAuthId  = c.env.LB_LD_AUTH_ID;
    const lbLdPrivKey = c.env.LB_LD_PRIVATE_KEY;
    const fromAddr    = walletAddress || (c.env as any).LB_LD_SOL_ADDRESS as string;

    if (!lbLdAuthId || !lbLdPrivKey) {
      return c.json({ success: false, error: 'LB_LD_AUTH_ID and LB_LD_PRIVATE_KEY must be configured' }, 500);
    }
    if (!fromAddr) return c.json({ success: false, error: 'walletAddress or LB_LD_SOL_ADDRESS required' }, 500);

    const rpcUrl = `https://rpc.ankr.com/solana/${c.env.ANKR_API_KEY}`;
    try {
      const { PublicKey: PK_LB } = await import('@solana/web3.js');
      const { getAssociatedTokenAddressSync: gATA_LB } = await import('@solana/spl-token');
      const MUSD_MINT_LB = new PK_LB('MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd');
      const fromAta_LB = gATA_LB(MUSD_MINT_LB, new PK_LB(fromAddr));

      let amountStr = amount as string | undefined;
      if (!amountStr) {
        const balResp = await fetch(rpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountBalance', params: [fromAta_LB.toBase58()] }),
        });
        const balData = await balResp.json() as any;
        if (balData.error || !balData.result?.value?.amount) {
          return c.json({ success: false, error: 'No MUSD token account or balance is 0' }, 400);
        }
        const rawAmt = BigInt(balData.result.value.amount);
        if (rawAmt <= 0n) return c.json({ success: false, error: 'Balance is 0' }, 400);
        amountStr = (Number(rawAmt) / 1_000_000).toString();
      }

      const result = await handleUserPrivyTransfer(c.env, lbLdAuthId, {
        fromAddress: fromAddr,
        toAddress,
        token: 'MUSD',
        amount: amountStr,
        requestId: `sweep-lbld-musd-${Date.now()}`,
        // LB/LD 金库钱包用它自己的授权私钥（env.LB_LD_PRIVATE_KEY），按枚举选择而不是传明文
        authKeySource: 'lb-ld',
      });

      console.log(`[admin/sweep-lbld-musd] ${fromAddr} → ${toAddress} amount=${amountStr} MUSD tx=${result.txHash}`);
      return c.json({ success: true, data: { from: fromAddr, to: toAddress, amount: amountStr, txHash: result.txHash } });
    } catch (err: any) {
      console.error('[admin/sweep-lbld-musd] error:', err);
      return c.json({ success: false, error: err.message }, 500);
    }
  });

  /**
   * POST /api/privy/admin/sweep-lbld-usdc
   * 将 LB/LD Privy 钱包的 USDC 转出到指定地址（管理员操作）。
   * 使用 LB_LD_AUTH_ID（Privy walletId）+ LB_LD_PRIVATE_KEY（authorization key）签名。
   *
   * Body: { toAddress: string, amount?: string }
   *   amount — USDC 小数字符串（如 "0.46"），省略时转出全部余额
   */
  app.post('/admin/sweep-lbld-usdc', async (c) => {
    // 高危：抽 LB/LD 金库资金，强制专用 VAULT_ADMIN_KEY；通用 ADMIN_API_KEY 无权调用。
    const vaultKey = c.env.VAULT_ADMIN_KEY;
    const provided = c.req.header('X-Vault-Key') || c.req.header('X-Admin-Key') || c.req.header('X-API-Key');
    const ok = timingSafeEqualStr(provided, vaultKey);
    await logAdminAudit(
      { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
      provided, ok ? 'allow' : 'deny',
    );
    if (!ok) {
      return c.json({ success: false, error: 'Unauthorized: VAULT_ADMIN_KEY required' }, 401);
    }
    let body: any;
    try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
    const { toAddress, amount } = body;
    if (!toAddress || typeof toAddress !== 'string') {
      return c.json({ success: false, error: 'toAddress is required' }, 400);
    }

    const lbLdAuthId  = c.env.LB_LD_AUTH_ID;
    const lbLdPrivKey = c.env.LB_LD_PRIVATE_KEY;
    const lbLdAddress = (c.env as any).LB_LD_SOL_ADDRESS as string | undefined;

    if (!lbLdAuthId || !lbLdPrivKey) {
      return c.json({ success: false, error: 'LB_LD_AUTH_ID and LB_LD_PRIVATE_KEY must be configured' }, 500);
    }
    if (!lbLdAddress) {
      return c.json({ success: false, error: 'LB_LD_SOL_ADDRESS not configured' }, 500);
    }

    try {
      const token = 'USDC';
      // 先查余额确定 amount
      let amountStr = amount as string | undefined;
      if (!amountStr) {
        const { PublicKey: PK2 } = await import('@solana/web3.js');
        const { getAssociatedTokenAddressSync: gATA2 } = await import('@solana/spl-token');
        const USDC_MINT2 = new PK2('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
        const rpcUrl2 = `https://rpc.ankr.com/solana/${c.env.ANKR_API_KEY}`;
        const fromAta2 = gATA2(USDC_MINT2, new PK2(lbLdAddress));
        const balResp = await fetch(rpcUrl2, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountBalance', params: [fromAta2.toBase58()] }),
        });
        const balData = await balResp.json() as any;
        const rawAmt = BigInt(balData.result?.value?.amount ?? '0');
        if (rawAmt <= 0n) return c.json({ success: false, error: 'Nothing to transfer (balance is 0)' }, 400);
        // handlePrivyTransfer 接受小数字符串
        amountStr = (Number(rawAmt) / 1_000_000).toString();
      }

      const result = await handlePrivyTransfer(c.env, {
        fromAddress: lbLdAddress,
        toAddress,
        token,
        amount: amountStr,
        requestId: `sweep-lbld-${Date.now()}`,
      });

      const txHash = result.txHash;
      console.log(`[Privy Route] sweep-lbld-usdc: ${lbLdAddress} → ${toAddress} amount=${amountStr} USDC sig=${txHash}`);
      return c.json({ success: true, data: { from: lbLdAddress, to: toAddress, amount: amountStr, txHash } });
    } catch (err: any) {
      console.error('[Privy Route] sweep-lbld-usdc error:', err);
      return c.json({ success: false, error: err.message }, 500);
    }
  });

  // GET /api/v1/withdraw/status?requestId=xxx
  // Java 查询 Safeheron 出金状态（当 privyTransactionId 不是 Solana txHash 时，Java 可轮询此接口获取实际 txHash）
  // Auth: TRADE_SERVICE_API_KEY 或 ADMIN_API_KEY
  app.get('/withdraw/status', async (c) => {
    const requestId = c.req.query('requestId');
    if (!requestId) return c.json({ ok: false, error: 'requestId is required' }, 400);

    const auth = c.req.header('X-Api-Key') ?? c.req.header('Authorization')?.replace('Bearer ', '');
    const envAny = c.env as any;
    const authOk = timingSafeEqualStr(auth, envAny.TRADE_SERVICE_API_KEY) || timingSafeEqualStr(auth, envAny.ADMIN_API_KEY);
    await logAdminAudit(
      { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
      auth, authOk ? 'allow' : 'deny',
    );
    if (!authOk) {
      return c.json({ ok: false, error: 'Unauthorized' }, 401);
    }

    if (!c.env.D1_SAFEHERON_DATABASE) {
      return c.json({ ok: false, error: 'D1_SAFEHERON_DATABASE not configured' }, 500);
    }

    const { drizzle: drzl } = await import('drizzle-orm/d1');
    const { eq: deq } = await import('drizzle-orm');
    const sfSchema = await import('../database/safeheron-schema');
    const db = drzl(c.env.D1_SAFEHERON_DATABASE, { schema: sfSchema });
    const txKey = `withdraw:${requestId}`;

    const rows = await db
      .select()
      .from(sfSchema.safeheronTransactions)
      .where(deq(sfSchema.safeheronTransactions.txKey, txKey))
      .limit(1);

    if (rows.length === 0) {
      return c.json({ ok: false, error: 'Withdrawal not found', requestId }, 404);
    }
    const row = rows[0]!;
    return c.json({
      ok: true,
      data: {
        requestId,
        txKey: row.txKey,
        safeheronTxId: row.safeheronTxId,
        txHash: row.txHash,          // Solana/ETH/Tron 实际交易 hash（Safeheron 完成后更新）
        status: row.status,          // pending | processing | broadcasting | success | failed | rejected
        toAddress: row.toAddress,
        amount: row.amount,
        coin: row.coin,
        chainType: row.chainType,
      },
    });
  });

  // POST /api/v1/withdraw/refund-musd  Body: { requestId }
  // 出金最终失败后把 Step1 回收的 MUSD 从管理钱包退回用户（幂等，见 refundMusdForFailedWithdrawal 三层闸门）。
  // 触发方：Java 出金失败回调分支 / 管理员手动补退；每分钟 fast-tasks sweep 兜底漏触发。
  // Auth: TRADE_SERVICE_API_KEY 或 ADMIN_API_KEY
  app.post('/withdraw/refund-musd', async (c) => {
    const auth = c.req.header('X-Api-Key') ?? c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
    const envAny = c.env as any;
    const authOk = timingSafeEqualStr(auth, envAny.TRADE_SERVICE_API_KEY) || timingSafeEqualStr(auth, envAny.ADMIN_API_KEY);
    await logAdminAudit(
      { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
      auth, authOk ? 'allow' : 'deny',
    );
    if (!authOk) return c.json({ ok: false, error: 'Unauthorized' }, 401);

    const body = await c.req.json().catch(() => ({})) as { requestId?: string; allowUnsubmitted?: boolean };
    if (!body.requestId) return c.json({ ok: false, error: 'requestId is required' }, 400);

    try {
      const { refundMusdForFailedWithdrawal } = await import('../services/deposit-issuance');
      // allowUnsubmitted：仅 Java poison 链路（提交 Safeheron 前持续失败、已放弃）传 true，
      // 放行「从未建成单」的退回；/withdraw 入口的已退回闸门保证退回后该单号无法再出金
      const result = await refundMusdForFailedWithdrawal(c.env, body.requestId, { allowUnsubmitted: body.allowUnsubmitted === true });
      return c.json({ ok: true, data: { requestId: body.requestId, ...result } });
    } catch (e: any) {
      console.error(`[WithdrawRefund] endpoint error requestId=${body.requestId}: ${e.message}`, e);
      return c.json({ ok: false, error: e.message, requestId: body.requestId }, 500);
    }
  });

  // GET /api/v1/transaction/status?requestId=xxx （或 &safeheronTxId=xxx）
  // 通用 Safeheron 交易状态查询：按 requestId 跨 txKey 前缀（withdraw:/settle4_/gift_/adjust_）或直接按 safeheronTxId
  // 查 safeheron_transactions 拿真实链上 txHash + status。用于成交/返佣/划转结算的终态确认（不止出金）。
  // Auth: TRADE_SERVICE_API_KEY 或 ADMIN_API_KEY
  app.get('/transaction/status', async (c) => {
    const requestId = c.req.query('requestId');
    const safeheronTxId = c.req.query('safeheronTxId');
    if (!requestId && !safeheronTxId) {
      return c.json({ ok: false, error: 'requestId or safeheronTxId is required' }, 400);
    }

    const auth = c.req.header('X-Api-Key') ?? c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
    const envAny = c.env as any;
    // 常量时间比较 + 未配置即 503：原来的 `auth !== A && auth !== B` 有两个问题——
    // (1) 非常量时间，可被计时侧信道逐字节爆破；
    // (2) 两个 env 都未配置时，无 auth 头的请求让 auth 为 undefined，
    //     `undefined !== undefined` 为 false → 条件短路成 false → **未授权请求直接放行**。
    if (!envAny.TRADE_SERVICE_API_KEY && !envAny.ADMIN_API_KEY) {
      return c.json({ ok: false, error: 'Service unavailable (no API key configured)' }, 503);
    }
    const authOk = timingSafeEqualStr(auth, envAny.TRADE_SERVICE_API_KEY)
      || timingSafeEqualStr(auth, envAny.ADMIN_API_KEY);
    await logAdminAudit(
      { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
      auth, authOk ? 'allow' : 'deny',
    );
    if (!authOk) {
      return c.json({ ok: false, error: 'Unauthorized' }, 401);
    }
    if (!c.env.D1_SAFEHERON_DATABASE) {
      return c.json({ ok: false, error: 'D1_SAFEHERON_DATABASE not configured' }, 500);
    }

    const { drizzle: drzl } = await import('drizzle-orm/d1');
    const { eq: deq, inArray: dInArray } = await import('drizzle-orm');
    const sfSchema = await import('../database/safeheron-schema');
    const db = drzl(c.env.D1_SAFEHERON_DATABASE, { schema: sfSchema });

    let rows: any[] = [];
    // 1) 优先按 safeheronTxId 精确查（Java 侧持有的 privyTransactionId 即为该值）
    if (safeheronTxId) {
      rows = await db
        .select()
        .from(sfSchema.safeheronTransactions)
        .where(deq(sfSchema.safeheronTransactions.safeheronTxId, safeheronTxId))
        .limit(1);
    }
    // 2) 退化：按 requestId 重建各业务前缀的 txKey 候选（与 privy-routes 构造方式保持一致）
    if (rows.length === 0 && requestId) {
      const candidates = buildTransferStatusTxKeyCandidates(requestId);
      rows = await db
        .select()
        .from(sfSchema.safeheronTransactions)
        .where(dInArray(sfSchema.safeheronTransactions.txKey, candidates))
        .limit(1);
    }

    // 3) MPC Sign 直发路径（MPC_SIGN_PAYOUT_ENABLED）：提交时返回给 Java 的已是真实
    //    Solana 签名（base58 ~87-88 字符，区别于 Safeheron txKey 的 "tx..." 34 字符），
    //    且不写 safeheron_transactions（无托管单）。直接按 success+txHash 回给 Java，
    //    Java 侧仍会做 Solana RPC 二次确认（fee/slot + meta.err）后才回调 trade-core 终态。
    if (rows.length === 0 && safeheronTxId && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(safeheronTxId)) {
      return c.json({
        ok: true,
        data: {
          requestId: requestId ?? null,
          txKey: null,
          safeheronTxId,
          txHash: safeheronTxId,
          status: 'success',
          toAddress: null,
          amount: null,
          coin: 'MUSD_SPLTOKEN_SOLANA_MAINNET',
          chainType: 'SOL',
        },
      });
    }

    if (rows.length === 0) {
      return c.json({ ok: false, error: 'Transaction not found', requestId, safeheronTxId }, 404);
    }
    const row = rows[0]!;
    return c.json({
      ok: true,
      data: {
        requestId: requestId ?? null,
        txKey: row.txKey,
        safeheronTxId: row.safeheronTxId,
        txHash: row.txHash,          // 真实链上 hash（Safeheron webhook 回填后才有值）
        status: row.status,          // pending | processing | broadcasting | success | failed | rejected
        toAddress: row.toAddress,
        amount: row.amount,
        coin: row.coin,
        chainType: row.chainType,
      },
    });
  });

  // GET /safeheron/accounts — 列出所有 Safeheron 账户及各链地址（用于配置热钱包 secrets）
  app.get('/safeheron/accounts', async (c) => {
    const auth = c.req.header('X-Api-Key') ?? c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
    const envAny = c.env as any;
    // 常量时间比较 + 未配置即 503：原来的 `auth !== A && auth !== B` 有两个问题——
    // (1) 非常量时间，可被计时侧信道逐字节爆破；
    // (2) 两个 env 都未配置时，无 auth 头的请求让 auth 为 undefined，
    //     `undefined !== undefined` 为 false → 条件短路成 false → **未授权请求直接放行**。
    if (!envAny.TRADE_SERVICE_API_KEY && !envAny.ADMIN_API_KEY) {
      return c.json({ ok: false, error: 'Service unavailable (no API key configured)' }, 503);
    }
    const authOk = timingSafeEqualStr(auth, envAny.TRADE_SERVICE_API_KEY)
      || timingSafeEqualStr(auth, envAny.ADMIN_API_KEY);
    await logAdminAudit(
      { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
      auth, authOk ? 'allow' : 'deny',
    );
    if (!authOk) {
      return c.json({ ok: false, error: 'Unauthorized' }, 401);
    }

    try {
      const { createWalletService } = await import('../services/safeheron/wallet.service');
      const walletSvc = createWalletService(c.env as any);

      const accounts = await walletSvc.listWallets();

      // 对每个账户查询各链地址（创建或幂等返回已有地址）
      const TARGET_COINS = [
        { coin: 'USDC_SPLTOKEN_SOLANA_MAINNET', chainType: 'SOL', label: 'Solana USDC' },
        { coin: 'USDT_SPLTOKEN_SOLANA_MAINNET', chainType: 'SOL', label: 'Solana USDT' },
        { coin: 'USDC_ERC20',                   chainType: 'ETH', label: 'ETH USDC' },
        { coin: 'USDT_ERC20',                   chainType: 'ETH', label: 'ETH USDT' },
        { coin: 'USDT_TRC20',                   chainType: 'TRON', label: 'TRON USDT' },
        { coin: 'TRX',                          chainType: 'TRON', label: 'TRON TRX' },
      ];
      const enriched = await Promise.all(accounts.map(async (a) => {
        const addresses: Array<{ label: string; coin: string; address: string }> = [];
        for (const t of TARGET_COINS) {
          try {
            const r = await walletSvc.getOrCreateAddress({ walletId: a.walletId, chainType: t.chainType, coin: t.coin });
            if (r.address) addresses.push({ label: t.label, coin: t.coin, address: r.address });
          } catch { /* coin 未激活则跳过 */ }
        }
        return { walletId: a.walletId, walletName: a.walletName, walletType: a.walletType, addresses };
      }));

      return c.json({ ok: true, data: enriched });
    } catch (err: any) {
      return c.json({ ok: false, error: err.message }, 500);
    }
  });

  // GET /api/safeheron/transaction-detail?txKey=withdraw:xxx
  // 诊断用：直接透传 Safeheron /v1/transactions/one 原始返回（含 failReason/auditUser 等我们平时不落库的字段），
  // 排查"为什么这笔交易失败"时用，不做字段裁剪。
  app.get('/safeheron/transaction-detail', async (c) => {
    const auth = c.req.header('X-Api-Key') ?? c.req.header('Authorization')?.replace(/^Bearer\s+/i, '');
    const envAny = c.env as any;
    // 常量时间比较 + 未配置即 503：原来的 `auth !== A && auth !== B` 有两个问题——
    // (1) 非常量时间，可被计时侧信道逐字节爆破；
    // (2) 两个 env 都未配置时，无 auth 头的请求让 auth 为 undefined，
    //     `undefined !== undefined` 为 false → 条件短路成 false → **未授权请求直接放行**。
    if (!envAny.TRADE_SERVICE_API_KEY && !envAny.ADMIN_API_KEY) {
      return c.json({ ok: false, error: 'Service unavailable (no API key configured)' }, 503);
    }
    const authOk = timingSafeEqualStr(auth, envAny.TRADE_SERVICE_API_KEY)
      || timingSafeEqualStr(auth, envAny.ADMIN_API_KEY);
    await logAdminAudit(
      { method: c.req.method, path: c.req.path, ip: c.req.header('CF-Connecting-IP'), db: c.env.D1_SAFEHERON_DATABASE },
      auth, authOk ? 'allow' : 'deny',
    );
    if (!authOk) {
      return c.json({ ok: false, error: 'Unauthorized' }, 401);
    }
    const txKey = c.req.query('txKey');
    if (!txKey) return c.json({ ok: false, error: 'txKey is required' }, 400);

    try {
      const { createSafeheronClient, createSafeheronGasClient } = await import('../services/safeheron/client');
      const isGasTx = txKey.startsWith('gas_sponsor:') || txKey.startsWith('gas2:') || txKey.startsWith('gas_topup:');
      // Gas 交易凭证选择（2026-08-14 方案二）：prod 的 Gas Wallet 补水走主凭证（createTransactionService），
      // 因此 prod 的 gas_topup: 交易也用主凭证查询；test/dev 用隔离的 Gas 专用凭证。
      const isProd = (c.env as any).NODE_ENV === 'production';
      const client = isGasTx && !isProd
        ? createSafeheronGasClient(c.env as any)
        : createSafeheronClient(c.env as any);
      const raw = await client.post('/v1/transactions/one', { customerRefId: txKey });
      return c.json({ ok: true, data: raw });
    } catch (err: any) {
      return c.json({ ok: false, error: err.message }, 500);
    }
  });

  return app;
}

/**
 * 使用 LB/LD Privy 钱包进行 SPL Token 转账
 * LB/LD 是协议金库钱包，使用独立的授权密钥
 */
async function handlePrivyTransfer(
  env: Env,
  params: {
    fromAddress: string;
    toAddress: string;
    amount: string;
    token: string;
    requestId: string;
    memo?: string;
  }
): Promise<{ txHash: string; explorerUrl: string }> {
  const { fromAddress, toAddress, amount, token, requestId, memo } = params;

  console.log('[LB/LD Transfer] Starting transfer:', {
    from: fromAddress,
    to: toAddress,
    amount,
    token,
    requestId,
  });

  // 获取 LB/LD 钱包配置
  const lbLdAuthId = env.LB_LD_AUTH_ID;
  const lbLdPrivateKey = env.LB_LD_PRIVATE_KEY;

  if (!lbLdAuthId || !lbLdPrivateKey) {
    throw new Error('LB/LD wallet not configured: missing LB_LD_AUTH_ID or LB_LD_PRIVATE_KEY');
  }

  // Token mint addresses
  const USDC_MINT_ADDR = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const tokenMints: Record<string, string> = {
    'USDC': USDC_MINT_ADDR,
    'USDT': 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
    'SOL_USDC': USDC_MINT_ADDR,
    'MUSD': 'MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd',
  };

  const mintAddress = tokenMints[token] || USDC_MINT_ADDR;

  // Import Solana dependencies
  const { 
    PublicKey, 
    VersionedTransaction, 
    TransactionMessage,
    TransactionInstruction,
  } = await import('@solana/web3.js');
  const {
    getAssociatedTokenAddressSync,
    createTransferInstruction,
    createAssociatedTokenAccountIdempotentInstruction,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  } = await import('@solana/spl-token');

  const walletPubkey = new PublicKey(fromAddress);
  const destinationPubkey = new PublicKey(toAddress);
  const mintPubkey = new PublicKey(mintAddress);

  // Get associated token accounts
  const sourceATA = getAssociatedTokenAddressSync(mintPubkey, walletPubkey);
  const destinationATA = getAssociatedTokenAddressSync(mintPubkey, destinationPubkey);

  console.log('[LB/LD Transfer] ATAs:', {
    source: sourceATA.toBase58(),
    destination: destinationATA.toBase58(),
  });

  const rpcUrl = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;

  // amount 是 USDC 十进制字符串，如 "10" = 10 USDC，"0.1" = 0.1 USDC
  // 统一转换为最小单位（USDC 6位小数）
  const amountUsdc = parseFloat(amount);
  if (isNaN(amountUsdc) || amountUsdc <= 0) {
    throw new Error(`Invalid amount: ${amount}`);
  }
  const amountInSmallestUnits = BigInt(Math.round(amountUsdc * 1_000_000));

  console.log('[LB/LD Transfer] Amount in smallest units:', amountInSmallestUnits.toString(), '(from', amount, 'USDC)');

  // Build instructions（ataPayer：sponsor 模式=金库钱包自身；faucet 模式=faucet 承担创建租金）
  //
  // 无条件预置幂等创建指令（源+目标 ATA），不再靠 RPC existence-check 决定要不要创建——
  // 多节点网关下 getAccountInfo 读到的存在性可能跟广播节点看到的状态不一致（TOCTOU），
  // idempotent 指令已存在时是 no-op，从根上消掉这类竞态。
  const buildIxs = (ataPayer: InstanceType<typeof PublicKey>): TransactionInstruction[] => {
    const ixs: TransactionInstruction[] = [];
    ixs.push(
      createAssociatedTokenAccountIdempotentInstruction(
        ataPayer,
        sourceATA,
        walletPubkey,
        mintPubkey,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        ataPayer,
        destinationATA,
        destinationPubkey,
        mintPubkey,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
    ixs.push(
      createTransferInstruction(
        sourceATA, // source
        destinationATA, // destination
        walletPubkey, // owner (LB/LD wallet signs as authority)
        amountInSmallestUnits // amount in smallest units
      )
    );
    // Append Memo instruction (business data) if provided
    if (memo && memo.trim().length > 0) {
      const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
      const memoBytes = Buffer.from(memo, 'utf-8');
      ixs.push(
        new TransactionInstruction({
          keys: [{ pubkey: walletPubkey, isSigner: true, isWritable: false }],
          programId: MEMO_PROGRAM_ID,
          data: memoBytes.length > 566 ? memoBytes.subarray(0, 566) : memoBytes,
        })
      );
    }
    return ixs;
  };

  // Get authorization context for LB/LD wallet
  const authContext = {
    authorization_private_keys: [
      lbLdPrivateKey.startsWith('wallet-auth:')
        ? lbLdPrivateKey.substring('wallet-auth:'.length)
        : lbLdPrivateKey,
    ],
  };

  // 默认走 Privy 原生 sponsor（sponsor=true，Privy fee payer 代付 gas）；仅被 Privy
  // 明确 4xx 拒绝（必然未广播）才回落 faucet fee-payer + Ankr 自播老路径。
  // 其余错误（网络/5xx，结果未知）由 trySponsorSendSolana 原样抛出、不打
  // broadcastRejected —— claimPayoutOnce 幂等占位保留，与 fetch 层异常同语义。
  const sponsorHash = await trySponsorSendSolana(
    env, lbLdAuthId, fromAddress, buildIxs(walletPubkey), 'LB/LD Transfer', authContext,
  );
  if (sponsorHash) {
    console.log('[LB/LD Transfer] ✅ Sponsored transaction sent:', sponsorHash);
    return {
      txHash: sponsorHash,
      explorerUrl: `https://solscan.io/tx/${sponsorHash}`,
    };
  }

  // ── faucet fee-payer 老路径（sponsor 关闭或被拒时）────────────────────────────
  // Load faucet keypair as fee payer (avoids Privy gas sponsor which uses a different RPC)
  if (!env.SOLANA_FAUCET_PRIVATE_KEY) {
    throw new Error('SOLANA_FAUCET_PRIVATE_KEY not configured – required as fee payer for LB/LD transfer');
  }
  const bs58LbLd = (await import('bs58')).default;
  const { Keypair: KpLbLd } = await import('@solana/web3.js');
  const faucetKeypairLbLd = KpLbLd.fromSecretKey(bs58LbLd.decode(env.SOLANA_FAUCET_PRIVATE_KEY));

  const instructions = buildIxs(faucetKeypairLbLd.publicKey);

  // Fetch blockhash from Ankr. Since we broadcast via Ankr ourselves (not Privy),
  // 'confirmed' commitment is fine – Ankr always has its own confirmed blockhashes.
  const blockhashResp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLatestBlockhash', params: [{ commitment: 'confirmed' }] }),
  });
  const blockhashData = await blockhashResp.json() as any;
  const recentBlockhash = blockhashData.result?.value?.blockhash;
  if (!recentBlockhash) {
    throw new Error(`Failed to fetch blockhash from RPC: ${JSON.stringify(blockhashData)}`);
  }
  console.log('[LB/LD Transfer] Using blockhash:', recentBlockhash);

  // Build transaction – faucet pays the fee, LB/LD wallet signs as instruction authority
  const message = new TransactionMessage({
    payerKey: faucetKeypairLbLd.publicKey,
    instructions,
    recentBlockhash,
  });

  const transaction = new VersionedTransaction(message.compileToV0Message());

  console.log('[LB/LD Transfer] Signing via Privy (sign-only, no broadcast)...');

  // Initialize Privy client
  const privyNode = new PrivyClient({
    appId: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
  });

  // Sign via Privy (LB/LD wallet signs as the USDC transfer authority)
  // We broadcast ourselves via Ankr so there is no Privy RPC blockhash mismatch.
  const signResult = await privyNode.wallets().solana().signTransaction(
    lbLdAuthId,
    {
      transaction: Buffer.from(transaction.serialize()).toString('base64'),
      authorization_context: authContext,
    }
  );

  // Add faucet signature (fee payer) to the already-signed transaction
  const signedTx = VersionedTransaction.deserialize(
    Buffer.from(signResult.signed_transaction, 'base64')
  );
  signedTx.sign([faucetKeypairLbLd]);

  // Broadcast via Ankr – the same RPC that provided the blockhash, so it is guaranteed
  // to accept the transaction without "Blockhash not found" simulation failure.
  const broadcastResp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'sendTransaction',
      params: [
        Buffer.from(signedTx.serialize()).toString('base64'),
        { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' },
      ],
    }),
  });
  const broadcastData = await broadcastResp.json() as any;
  if (broadcastData.error) {
    // 拿到了 JSON-RPC error → 这笔交易被节点明确拒绝，肯定没有上链。
    // 打上 broadcastRejected 标记，claimPayoutOnce 据此释放幂等占位，允许正常重试
    // （区别于 fetch 层网络异常：那种结果未知，占位必须保留，重试一律 409）。
    const bcErr: any = new Error(`Error broadcasting transaction: ${broadcastData.error.message || JSON.stringify(broadcastData.error)}`);
    bcErr.broadcastRejected = true;
    throw bcErr;
  }
  const txHash = broadcastData.result as string;

  console.log('[LB/LD Transfer] ✅ Transaction broadcast:', txHash);

  return {
    txHash,
    explorerUrl: `https://solscan.io/tx/${txHash}`,
  };
}

/**
 * 使用用户 Privy 钱包进行 SPL Token 转账
 * 用户钱包使用 SESSION_SIGNER 授权密钥
 */
async function handleUserPrivyTransfer(
  env: Env,
  walletId: string,
  params: {
    fromAddress: string;
    toAddress: string;
    amount: string;
    token: string;
    requestId: string;
    memo?: string;
    burnAmountMicro?: string; // 若提供，则在同一笔 tx 中原子化 burn MUSD
    musdTransferAmountMicro?: string; // 若提供，则在同一笔 tx 中同时转 MUSD（划转场景）
    /** MUSD 业务子类型提示（如 'adjustment'），传给 recordMusdTx 精确落 musd_transactions.type，
     *  不传时维持旧行为（由 classifyMusdTxTypes 按地址事后分类）。 */
    musdTxType?: string;
    /**
     * 授权私钥来源（枚举，不是私钥本身）。原来这里是 `authPrivateKey?: string`，
     * 由 HTTP 请求体直接传入签名私钥 —— 请求体会落进 shell history / CI 日志 / 代理日志。
     * 现在只允许指名 env 里的签名者：
     *   'session-signer'（默认）→ env.SESSION_SIGNER_PRIVATE_KEY（用户钱包）
     *   'lb-ld'                → env.LB_LD_PRIVATE_KEY（LB/LD 金库钱包）
     */
    authKeySource?: 'session-signer' | 'lb-ld';
  }
): Promise<{ txHash: string; explorerUrl: string }> {
  const { fromAddress, toAddress, amount, token, requestId, memo, burnAmountMicro, musdTransferAmountMicro, musdTxType, authKeySource } = params;

  console.log('[User Transfer] Starting transfer:', {
    walletId,
    from: fromAddress,
    to: toAddress,
    amount,
    token,
    requestId,
  });

  // Token mint addresses
  const USDC_MINT_ADDR = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const tokenMints: Record<string, string> = {
    'USDC': USDC_MINT_ADDR,
    'USDT': 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
    'SOL_USDC': USDC_MINT_ADDR,
    'MUSD': 'MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd',
  };

  const mintAddress = tokenMints[token] || USDC_MINT_ADDR;

  // Import Solana dependencies
  const { 
    PublicKey, 
    VersionedTransaction, 
    TransactionMessage,
    TransactionInstruction,
  } = await import('@solana/web3.js');
  const {
    getAssociatedTokenAddressSync,
    createTransferInstruction,
    createAssociatedTokenAccountIdempotentInstruction,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  } = await import('@solana/spl-token');

  const walletPubkey = new PublicKey(fromAddress);
  const destinationPubkey = new PublicKey(toAddress);
  const mintPubkey = new PublicKey(mintAddress);

  // Get associated token accounts
  const sourceATA = getAssociatedTokenAddressSync(mintPubkey, walletPubkey);
  const destinationATA = getAssociatedTokenAddressSync(mintPubkey, destinationPubkey);

  console.log('[User Transfer] ATAs:', {
    source: sourceATA.toBase58(),
    destination: destinationATA.toBase58(),
  });

  const rpcUrl = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;

  // amount 是 USDC 十进制字符串，如 "10" = 10 USDC，"0.1" = 0.1 USDC
  // 统一转换为最小单位（USDC 6位小数）
  const amountUsdc = parseFloat(amount);
  if (isNaN(amountUsdc) || amountUsdc <= 0) {
    throw new Error(`Invalid amount: ${amount}`);
  }
  const amountInSmallestUnits = BigInt(Math.round(amountUsdc * 1_000_000));

  console.log('[User Transfer] Amount in smallest units:', amountInSmallestUnits.toString(), '(from', amount, 'USDC)');

  // Build instructions（ataPayer：sponsor 模式=用户钱包自身；faucet 模式=faucet 承担创建租金）
  //
  // 无条件预置幂等创建指令（源+目标 ATA），不依赖 RPC existence-check 的时点状态——
  // 源账户此前完全没有保护，新拆分出的用户 MUSD 钱包首次结算最容易撞上这个坑；
  // 幂等指令已存在时是 no-op，同时消掉 TOCTOU 竞态和多节点网关状态不一致的问题。
  const buildIxs = (ataPayer: InstanceType<typeof PublicKey>): TransactionInstruction[] => {
    const ixs: TransactionInstruction[] = [];
    ixs.push(
      createAssociatedTokenAccountIdempotentInstruction(
        ataPayer,
        sourceATA,
        walletPubkey,
        mintPubkey,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        ataPayer,
        destinationATA,
        destinationPubkey,
        mintPubkey,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );

    // 若需要原子化 burn MUSD，在 USDC transfer 前插入 burn 指令
    // burn + transfer 同一笔 tx，Privy 一次签名，链上原子执行
    if (burnAmountMicro) {
      ixs.push(buildMusdBurnIx(walletPubkey, BigInt(burnAmountMicro)));
    }

    ixs.push(
      createTransferInstruction(
        sourceATA, // source
        destinationATA, // destination
        walletPubkey, // owner (user wallet signs as authority)
        amountInSmallestUnits // amount in smallest units
      )
    );

    // 若需要原子化转 MUSD（划转场景），在 USDC transfer 后追加 MUSD transfer 指令
    // USDC + MUSD 同一笔 tx，Privy 一次签名，链上原子执行
    if (musdTransferAmountMicro) {
      const musdMintPubkey = new PublicKey('MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd');
      const sourceMusdATA = getAssociatedTokenAddressSync(musdMintPubkey, walletPubkey);
      const destinationMusdATA = getAssociatedTokenAddressSync(musdMintPubkey, destinationPubkey);
      // 无条件幂等创建源+目标 MUSD ATA（原来只在 RPC 查到目标不存在时才创建目标、且用非幂等指令）
      ixs.push(
        createAssociatedTokenAccountIdempotentInstruction(
          ataPayer,
          sourceMusdATA,
          walletPubkey,
          musdMintPubkey,
          TOKEN_PROGRAM_ID,
          ASSOCIATED_TOKEN_PROGRAM_ID,
        ),
        createAssociatedTokenAccountIdempotentInstruction(
          ataPayer,
          destinationMusdATA,
          destinationPubkey,
          musdMintPubkey,
          TOKEN_PROGRAM_ID,
          ASSOCIATED_TOKEN_PROGRAM_ID,
        )
      );
      ixs.push(
        createTransferInstruction(
          sourceMusdATA,
          destinationMusdATA,
          walletPubkey,
          BigInt(musdTransferAmountMicro),
        )
      );
    }

    // Append Memo instruction (business data) if provided
    if (memo && memo.trim().length > 0) {
      const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
      const memoBytes = Buffer.from(memo, 'utf-8');
      ixs.push(
        new TransactionInstruction({
          keys: [{ pubkey: walletPubkey, isSigner: true, isWritable: false }],
          programId: MEMO_PROGRAM_ID,
          data: memoBytes.length > 566 ? memoBytes.subarray(0, 566) : memoBytes,
        })
      );
    }
    return ixs;
  };

  // Get authorization context for user wallet
  // server-sign policy wallets: no authorization_private_keys needed (authorized by app secret)
  // session-signer policy wallets: use SESSION_SIGNER_PRIVATE_KEY
  //
  // 授权私钥只从 env 解析（authKeySource 枚举选签名者），绝不接受调用方传入明文私钥。
  const rawAuthKey = authKeySource === 'lb-ld'
    ? env.LB_LD_PRIVATE_KEY
    : env.SESSION_SIGNER_PRIVATE_KEY;
  if (!rawAuthKey) {
    throw new Error(
      `Authorization key not configured for authKeySource=${authKeySource ?? 'session-signer'} `
      + '(expected env.SESSION_SIGNER_PRIVATE_KEY or env.LB_LD_PRIVATE_KEY)',
    );
  }
  const resolvedAuthKey = rawAuthKey.startsWith('wallet-auth:')
    ? rawAuthKey.substring('wallet-auth:'.length)
    : rawAuthKey;

  const authContext = {
    authorization_private_keys: [resolvedAuthKey],
  };

  // 默认走 Privy 原生 sponsor（sponsor=true，Privy fee payer 代付 gas）；仅被 Privy
  // 明确 4xx 拒绝（必然未广播）才回落 faucet fee-payer + Ankr 自播老路径。
  // 其余错误（网络/5xx，结果未知）由 trySponsorSendSolana 原样抛出、不打
  // broadcastRejected —— claimPayoutOnce 幂等占位保留，与 fetch 层异常同语义。
  let txHash = await trySponsorSendSolana(
    env, walletId, fromAddress, buildIxs(walletPubkey), 'User Transfer', authContext,
  );

  if (!txHash) {
    // ── faucet fee-payer 老路径（sponsor 关闭或被拒时）──────────────────────────
    // Load faucet keypair as fee payer (avoids Privy gas sponsor which uses a different RPC)
    if (!env.SOLANA_FAUCET_PRIVATE_KEY) {
      throw new Error('SOLANA_FAUCET_PRIVATE_KEY not configured – required as fee payer for user transfer');
    }
    const bs58User = (await import('bs58')).default;
    const { Keypair: KpUser } = await import('@solana/web3.js');
    const faucetKeypairUser = KpUser.fromSecretKey(bs58User.decode(env.SOLANA_FAUCET_PRIVATE_KEY));

    const instructions = buildIxs(faucetKeypairUser.publicKey);

    // Fetch blockhash from Ankr. Since we broadcast via Ankr ourselves (not Privy),
    // 'confirmed' commitment is fine – Ankr always has its own confirmed blockhashes.
    const blockhashResp = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLatestBlockhash', params: [{ commitment: 'confirmed' }] }),
    });
    const blockhashData = await blockhashResp.json() as any;
    const recentBlockhash = blockhashData.result?.value?.blockhash;
    if (!recentBlockhash) {
      throw new Error(`Failed to fetch blockhash from RPC: ${JSON.stringify(blockhashData)}`);
    }
    console.log('[User Transfer] Using blockhash:', recentBlockhash);

    // Build transaction – faucet pays the fee, user wallet signs as instruction authority
    const message = new TransactionMessage({
      payerKey: faucetKeypairUser.publicKey,
      instructions,
      recentBlockhash,
    });

    const transaction = new VersionedTransaction(message.compileToV0Message());

    console.log('[User Transfer] Signing via Privy (sign-only, no broadcast)...');

    // Initialize Privy client
    const privyNode = new PrivyClient({
      appId: env.PRIVY_APP_ID || '',
      appSecret: env.PRIVY_APP_SECRET || '',
    });

    // Sign via Privy (user wallet signs as the USDC transfer authority)
    // We broadcast ourselves via Ankr so there is no Privy RPC blockhash mismatch.
    const signResult = await privyNode.wallets().solana().signTransaction(
      walletId,
      {
        transaction: Buffer.from(transaction.serialize()).toString('base64'),
        authorization_context: authContext,
      }
    );

    // Add faucet signature (fee payer) to the already-signed transaction
    const signedTx = VersionedTransaction.deserialize(
      Buffer.from(signResult.signed_transaction, 'base64')
    );
    signedTx.sign([faucetKeypairUser]);

    // Broadcast via Ankr – the same RPC that provided the blockhash, so it is guaranteed
    // to accept the transaction without "Blockhash not found" simulation failure.
    const broadcastResp = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'sendTransaction',
        params: [
          Buffer.from(signedTx.serialize()).toString('base64'),
          { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' },
        ],
      }),
    });
    const broadcastData = await broadcastResp.json() as any;
    if (broadcastData.error) {
      // 拿到了 JSON-RPC error → 这笔交易被节点明确拒绝，肯定没有上链。
      // 打上 broadcastRejected 标记，claimPayoutOnce 据此释放幂等占位，允许正常重试
      // （区别于 fetch 层网络异常：那种结果未知，占位必须保留，重试一律 409）。
      const bcErr: any = new Error(`Error broadcasting transaction: ${broadcastData.error.message || JSON.stringify(broadcastData.error)}`);
      bcErr.broadcastRejected = true;
      throw bcErr;
    }
    txHash = broadcastData.result as string;
  }

  console.log('[User Transfer] ✅ Transaction broadcast:', txHash);

  // MUSD 链上交易记录（musd_transactions，管理后台 MUSD 监控 Tab1）：
  // 本函数承载三种 MUSD 场景——纯 MUSD 转账（结算扣费 user→MUSD_LD）、
  // 原子随转 MUSD（划转）、原子 burn MUSD。记录失败不阻断（recordMusdTx 内部吞错）。
  try {
    const { recordMusdTx } = await import('../services/musd-tx-log');
    if (token === 'MUSD') {
      await recordMusdTx(env, {
        signature: txHash, fromAddress, toAddress,
        amountMicro: String(Math.round(parseFloat(amount) * 1_000_000)),
        type: musdTxType ?? null,
      });
    } else if (musdTransferAmountMicro) {
      await recordMusdTx(env, { signature: txHash, fromAddress, toAddress, amountMicro: musdTransferAmountMicro, type: musdTxType ?? null });
    } else if (burnAmountMicro) {
      await recordMusdTx(env, { signature: txHash, fromAddress, toAddress: null, amountMicro: burnAmountMicro, type: musdTxType ?? null });
    }
  } catch (e: any) {
    console.error('[User Transfer] recordMusdTx failed (non-blocking):', e?.message);
  }

  return {
    txHash,
    explorerUrl: `https://solscan.io/tx/${txHash}`,
  };
}
