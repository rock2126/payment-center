/**
 * 最低入金累计闸门 — 未达 (交易账户, 链+币种) 累计最低入金额时不发 MUSD
 *
 * 业务规则（资产文档 §4「待上账明细」注释早有此设计，本服务落地）：
 *   - 检测到入金 < 累计最低额：写 musd_deposit 行（musd_issued=0，safeheron_tx_key=null），
 *     不发 MUSD。Java 轮询 /musd-deposits/pending 只取 confirmed，天然不可见；
 *     管理后台「待上账明细」照常可见（pending），符合文档口径。
 *   - 某笔入金使 (本笔 + 此前未发累计) ≥ 最低额：本笔与每一条此前累计行**各自独立**发一笔
 *     Safeheron 交易（各自原始金额、各自独立 txKey/MUSD txHash）——不再合并成一笔总额发放。
 *     累计行原地认领（musd_issued=1 + 挂自己独立的 safeheron_tx_key），webhook/对账按各自
 *     key 精确匹配翻 confirmed、回填各自的 musdTxHash。Java 按行各自金额、各自签名逐条上账，
 *     与用户实际入金笔数、金额一一对应，不再出现"多笔入金合并成一次回调"。
 *
 * 最低额来源：deposit_withdraw_config（Java 定时推送），按 coinKey（如 SOL_USDC）查；
 * 无配置的链币（如 BSC 暂未配置）min=0 → 保持"来一笔发一笔"的原行为。
 */

import { drizzle } from 'drizzle-orm/d1';
import { and, eq, isNull } from 'drizzle-orm';
import { musdDeposits } from '../database/safeheron-schema';
import { loadDepositWithdrawConfig, buildConfigLookup } from './deposit-config';
import { getUserMusdWallet } from './musd';
import { resolveSourceChainInfo } from '../routes/deposit-monitor';
import { issueMusdToUser } from './deposit-issuance';
import type { Env } from '../index';
import { parseDecimalAmount, MUSD_DECIMALS } from '../utils/amount';

export interface MinGateParams {
  tradeAccountId: string;
  /** 本笔入金微单位（6 位精度） */
  amountMicro: bigint;
  /** 检测链（小写：solana/ethereum/bsc/tron）与币种符号 */
  chain: string;
  symbol: string;
  /** 本笔入金的链上 hash（musd_deposit.deposit_tx_hash 唯一键） */
  depositTxHash: string;
  /** 本笔的 Safeheron txKey：达标时作为本笔独立发放的 key */
  safeheronTxKey: string;
}

export interface MinGateIssueItem {
  /** true = 本笔（当前检测到的入金，尚未写 musd_deposit 行，需调用方在发放成功后 insert）；
   *  false = 此前的累计行（已存在 musd_deposit 行，本次只需独立发放，行自身已被原子认领） */
  isCurrent: boolean;
  /** 累计行主键（isCurrent=false 时有效，供失败回滚定位） */
  id?: number;
  /** 该笔（不合并）的原始金额 */
  amountMicro: bigint;
  /** 该笔原始入金 tx */
  depositTxHash: string;
  /** 该笔独立 Safeheron txKey（webhook 按此精确匹配翻 confirmed） */
  safeheronTxKey: string;
}

export interface MinGateResult {
  /** true = 应发放（按 items 逐笔独立发放）；false = 未达累计最低，已落累计行，跳过发放 */
  issue: boolean;
  /** 本笔 + 原子认领到的累计行，逐笔独立发放（issue=true 时有效） */
  items: MinGateIssueItem[];
  /** 诊断信息 */
  minMicro: bigint;
  /** 闸门真正生效（minMicro>0）时携带的链币上下文——供发放失败时把本笔"停靠"为累计行
   *  自愈（issueGatedMusdItems）。passThrough（无配置/min=0/闸门异常）不携带：这些场景
   *  没有合并发放机制，停靠行会永远滞留，宁可保持旧行为（失败删防重 key 等人工补）。 */
  ctx?: { coinKey: string; chainNetwork: string; contractAddress: string | null };
}

/**
 * 安全解析「人类可读十进制 → 微单位」，失败返回 null 而不抛。
 *
 * SECURITY: 原实现三处都是 `BigInt(Math.round(parseFloat(x) * 1_000_000))`。
 * 这个表达式在 x 非法时（"NaN" / "" / "abc" / null）会让 BigInt 抛 RangeError，
 * 而 musdMinDepositGate 的外层 catch 是**刻意 fail-open** 的（放行发币，见函数注释）——
 * 于是「一条脏配置或一行脏 DB 数据」会静默地把**所有**入金的最低额闸门关掉，且没人看得见。
 *
 * fail-open 本身是业务取舍（宁可早发币也不卡住用户入金），这里不改它；
 * 改的是「静默」：解析失败改为不抛 + 打 console.error（会进 Lark 告警）+ 取保守值，
 * 让闸门失效这件事必须被看见，而不是靠外层 catch 悄悄吞掉。
 */
function parseHumanToMicroOrNull(raw: unknown, what: string): bigint | null {
  try {
    return parseDecimalAmount(raw, MUSD_DECIMALS, { field: what, allowZero: true });
  } catch {
    console.error(
      `[MusdMinGate] ⚠️ 金额格式非法，已跳过该项（闸门判定会偏保守）: ${what}=${String(raw).slice(0, 40)}`,
    );
    return null;
  }
}

/** 由原始入金 tx hash 派生该行独立的 Safeheron txKey（幂等：同一 hash 总是算出同一个 key） */
function deriveIssueKeyFromTxHash(depositTxHash: string): string {
  return `musdissue_${depositTxHash.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 60);
}

/**
 * 发放前调用。issue=false 时已把本笔写成累计行（幂等），调用方直接跳过发放；
 * issue=true 时调用方按 items 逐笔独立发放——累计行已**原子认领**（逐行条件 UPDATE，
 * 并发两笔同时跨阈值时每行只会被其中一方领到，从根上消除累计行双发）。
 * 发放（issueMusdToUser）失败时调用方须对失败的那一项调 rollbackAccumulatedClaimItem
 * 释放认领（issueGatedMusdItems 已内置此逻辑，推荐直接使用它）。
 * 任何内部异常 → 放行（issue=true, items=[本笔]），绝不因闸门故障卡死正常发币。
 */
export async function musdMinDepositGate(env: Env, p: MinGateParams): Promise<MinGateResult> {
  const currentItem: MinGateIssueItem = {
    isCurrent: true, amountMicro: p.amountMicro, depositTxHash: p.depositTxHash, safeheronTxKey: p.safeheronTxKey,
  };
  const passThrough: MinGateResult = { issue: true, items: [currentItem], minMicro: 0n };
  try {
    if (!env.D1_SAFEHERON_DATABASE) return passThrough;

    const { coinKey, chainNetwork, contractAddress } = resolveSourceChainInfo(p.chain, p.symbol);

    // 最低额（人类可读 → 微单位）；无配置视为 0（不拦）
    const rows = await loadDepositWithdrawConfig(env);
    const cfg = rows ? buildConfigLookup(rows).byChainToken.get(coinKey) : undefined;
    // 配置解析不了时按「未配置最低额」处理（与 minMicro<=0 同路径放行），但必须告警：
    // 静默按 0 处理等于闸门对所有人失效。
    const minMicro = cfg ? (parseHumanToMicroOrNull(cfg.minDepositAmount || '0', 'minDepositAmount') ?? 0n) : 0n;
    if (minMicro <= 0n) return passThrough;

    const db = drizzle(env.D1_SAFEHERON_DATABASE);

    // 预读未发累计行（阈值判断 + 逐行认领候选）。
    // 排除与本笔同 depositTxHash 的行：那是本笔自己此前发放失败后停靠的累计行（见
    // issueGatedMusdItems 的自愈停靠）——若极端情况下同一笔入金被重扫（dedup key 过期
    // + 游标回退），把停靠行算进累计再认领，等于同一笔钱计两次、发两份。
    const priorRows = (await db.select({
      id: musdDeposits.id, amount: musdDeposits.amount, depositTxHash: musdDeposits.depositTxHash,
    })
      .from(musdDeposits)
      .where(and(
        eq(musdDeposits.tradeAccountId, p.tradeAccountId),
        eq(musdDeposits.coinKey, coinKey),
        eq(musdDeposits.musdIssued, 0),
      )).all()).filter(r => r.depositTxHash !== p.depositTxHash);

    // 先解析、再认领：解析不了的行直接排除在候选之外。
    // 顺序很关键 —— 如果先 UPDATE 认领、之后才发现金额解析不了而跳过，那一行会停在
    // musd_issued=1 且带着有效 txKey，却永远不会被发放，资金卡死。
    const priorParsed = priorRows
      .map((r) => ({ row: r, micro: parseHumanToMicroOrNull(r.amount, `musd_deposits.id=${r.id}.amount`) }))
      .filter((x): x is { row: typeof priorRows[number]; micro: bigint } => x.micro !== null);
    const accumulatedMicro = priorParsed.reduce((s, x) => s + x.micro, 0n);

    if (p.amountMicro + accumulatedMicro >= minMicro) {
      // 逐行原子认领：每行各自条件 UPDATE（WHERE id=? AND musd_issued=0），并发跨阈值时
      // 每行只会被其中一次调用领到，不会出现同一行被两笔发放各发一次。
      const claimedItems: MinGateIssueItem[] = [];
      let claimedMicro = 0n;
      for (const { row, micro: amt } of priorParsed) {
        const rowKey = deriveIssueKeyFromTxHash(row.depositTxHash);
        const claimed = await db.update(musdDeposits)
          .set({ musdIssued: 1, safeheronTxKey: rowKey })
          .where(and(eq(musdDeposits.id, row.id), eq(musdDeposits.musdIssued, 0)))
          .returning({ id: musdDeposits.id });
        if (claimed.length > 0) {
          claimedItems.push({ isCurrent: false, id: row.id, amountMicro: amt, depositTxHash: row.depositTxHash, safeheronTxKey: rowKey });
          claimedMicro += amt;
        }
      }

      // 兜底：候选累计行的预读金额可能被并发的另一笔入金抢先认领走一部分——
      // 必须按"实际认领到的金额"重新判定是否真的达标，而不是沿用认领前的预读金额，
      // 否则本笔会在实际不达标的情况下被单独发放，绕过最低入金闸门。
      if (p.amountMicro + claimedMicro >= minMicro) {
        const items = [currentItem, ...claimedItems];
        console.log(`[MusdMinGate] ✅ 累计达标，逐笔独立发放本笔 + 认领 ${claimedItems.length} 行累计: ` +
          `user=${p.tradeAccountId} ${coinKey} items=${items.length}`);
        return { issue: true, items, minMicro, ctx: { coinKey, chainNetwork, contractAddress } };
      }
      if (claimedItems.length > 0) {
        console.warn(`[MusdMinGate] ⚠️ 认领竞态：候选累计行被并发抢走，实际认领 ${claimedItems.length} 行(${claimedMicro}) ` +
          `不足以达标(${p.amountMicro + claimedMicro}/${minMicro})，释放已认领并把本笔改落累计行: user=${p.tradeAccountId} ${coinKey}`);
        for (const item of claimedItems) await rollbackAccumulatedClaimItem(env, item);
      }
      // 跌落到未达标分支，本笔落累计行（见下方）
    }

    // 未达标：落累计行（musd_issued=0，无 safeheronTxKey）。musdAddress 为 NOT NULL，
    // 预解析用户 MUSD 钱包地址（发放时也是它）；解析失败则放行发币，不做累计（保守）。
    const musdWallet = await getUserMusdWallet(env, p.tradeAccountId);
    if (!musdWallet) {
      console.warn(`[MusdMinGate] 无法解析 MUSD 钱包，放行发币: user=${p.tradeAccountId}`);
      return passThrough;
    }
    await db.insert(musdDeposits).values({
      tradeAccountId: p.tradeAccountId,
      musdAddress: musdWallet.address,
      musdTxHash: null,
      amount: (Number(p.amountMicro) / 1_000_000).toFixed(6),
      coinKey,
      depositTxHash: p.depositTxHash,
      safeheronTxKey: null,
      chainNetwork,
      contractAddress,
      status: 'pending',
      musdIssued: 0,
    }).onConflictDoNothing();
    console.log(`[MusdMinGate] ⏸️ 未达累计最低入金，暂不发放: user=${p.tradeAccountId} ${coinKey} ` +
      `本笔=${p.amountMicro} 累计=${p.amountMicro + accumulatedMicro}/${minMicro} tx=${p.depositTxHash.slice(0, 16)}`);
    return { issue: false, items: [], minMicro };
  } catch (e: any) {
    console.error(`[MusdMinGate] 闸门异常，放行发币: ${e.message}`, e);
    return passThrough;
  }
}

/**
 * 发放（issueMusdToUser）失败时释放某一项累计行的认领：恢复为未发状态
 * （musd_issued=0 + 清 key），下笔入金可重新并入。isCurrent=true 的当前笔无需回滚
 * （尚未写入 musd_deposit 行）。
 * 条件含 musd_tx_hash IS NULL：若 Safeheron 实际已受理（仅调用方在发放后的其它步骤
 * 抛错），webhook 回填后行不满足条件 → 不会误释放导致双发。
 */
export async function rollbackAccumulatedClaimItem(env: Env, item: MinGateIssueItem): Promise<void> {
  if (item.isCurrent || item.id == null) return;
  if (!env.D1_SAFEHERON_DATABASE) return;
  try {
    const db = drizzle(env.D1_SAFEHERON_DATABASE);
    const rows = await db.update(musdDeposits)
      .set({ musdIssued: 0, safeheronTxKey: null })
      .where(and(
        eq(musdDeposits.id, item.id),
        eq(musdDeposits.safeheronTxKey, item.safeheronTxKey),
        isNull(musdDeposits.musdTxHash),
      ))
      .returning({ id: musdDeposits.id });
    if (rows.length > 0) console.log(`[MusdMinGate] ↩️ 发放失败，释放累计行认领: id=${item.id} txKey=${item.safeheronTxKey}`);
  } catch (e: any) {
    // 释放失败：累计行停留在 issued=1 + 无效 txKey → 永不 confirmed，会滞留「待上账明细」
    // 供人工发现处理（不会双发，只会少发），打日志即可。
    console.error(`[MusdMinGate] ❌ 释放认领失败（累计行将滞留待上账明细，需人工处理）: id=${item.id} key=${item.safeheronTxKey}: ${e.message}`, e);
  }
}

export interface IssueGatedResult {
  /** 当前笔（isCurrent=true）发放成功的 Safeheron txHash；未发放/失败则为 undefined */
  currentTxHash?: string;
  /** 当前笔发放的目标 MUSD 钱包地址 */
  currentMusdAddress?: string;
}

/**
 * 本笔发放失败时的自愈：把本笔写成累计行（musd_issued=0，无 key），下一笔同
 * (账户, coinKey) 入金触发合并时会连同它一起认领发放——不再出现"检测过了、归集把钱
 * 收走了、账却没落任何地方"的静默吞单（实测：Safeheron team disabled 期间 2.909/3.0
 * 两笔触发发放失败，chain_deposits 有记录但 musd_deposit 全空，只能人工对账发现）。
 * 返回是否停靠成功——成功时调用方必须保留 mint 防重 key（该笔已入账本，重扫再发就是双发）。
 */
async function parkCurrentAsAccumulateRow(
  env: Env,
  gate: MinGateResult,
  tradeAccountId: string,
  item: MinGateIssueItem,
): Promise<boolean> {
  if (!gate.ctx || !env.D1_SAFEHERON_DATABASE) return false;
  try {
    const musdWallet = await getUserMusdWallet(env, tradeAccountId);
    if (!musdWallet) {
      console.error(`[MusdMinGate] ❌ 停靠失败：无法解析 MUSD 钱包，本笔将无账可循（需人工 manual-credit）: user=${tradeAccountId} tx=${item.depositTxHash.slice(0, 16)}`);
      return false;
    }
    const db = drizzle(env.D1_SAFEHERON_DATABASE);
    await db.insert(musdDeposits).values({
      tradeAccountId,
      musdAddress: musdWallet.address,
      musdTxHash: null,
      amount: (Number(item.amountMicro) / 1_000_000).toFixed(6),
      coinKey: gate.ctx.coinKey,
      depositTxHash: item.depositTxHash,
      safeheronTxKey: null,
      chainNetwork: gate.ctx.chainNetwork,
      contractAddress: gate.ctx.contractAddress,
      status: 'pending',
      musdIssued: 0,
    }).onConflictDoNothing();
    console.error(`[MusdMinGate] 🩹 发放失败已停靠为累计行（下笔入金触发时自动合并发放）: ` +
      `user=${tradeAccountId} ${gate.ctx.coinKey} amount=${item.amountMicro} tx=${item.depositTxHash.slice(0, 16)}`);
    return true;
  } catch (e: any) {
    console.error(`[MusdMinGate] ❌ 停靠累计行写入失败（本笔无账可循，需人工 manual-credit）: user=${tradeAccountId} tx=${item.depositTxHash.slice(0, 16)}: ${e.message}`, e);
    return false;
  }
}

/**
 * 按 musdMinDepositGate 返回的 items 逐笔独立调用 Safeheron 发放。
 * 每一项都是独立的 Safeheron 交易 + 独立 MUSD txHash：
 *   - isCurrent=true（本笔）：失败会在处理完其余 items 后统一抛出，交调用方走原有失败
 *     处理（上报异常等）；不会插入 musd_deposit 行——由调用方在成功后自行插入。
 *     抛出前会尝试把本笔停靠为累计行自愈（parkCurrentAsAccumulateRow）；停靠成功时
 *     所抛错误带 `currentParked=true`，调用方**必须据此保留 mint 防重 key**。
 *   - isCurrent=false（累计行）：该行已在 musd_deposit 表中，发放成功后无需额外写库
 *     （webhook 按其独立 safeheronTxKey 精确匹配翻 confirmed）；失败会自动回滚认领
 *     （释放 musd_issued=0），并静默继续处理其余 items，不影响本笔（或其它累计行）的发放结果。
 */
export async function issueGatedMusdItems(
  env: Env,
  gate: MinGateResult,
  tradeAccountId: string,
  logLabel: string,
): Promise<IssueGatedResult> {
  const result: IssueGatedResult = {};
  let currentError: any = null;
  for (const item of gate.items) {
    try {
      const { txHash: sig, musdAddress: issuedAddr } = await issueMusdToUser(env, item.amountMicro, tradeAccountId, item.safeheronTxKey)
        .catch(async (e) => { await rollbackAccumulatedClaimItem(env, item); throw e; });
      console.log(`[MusdMinGate] ✅ MUSD issued (${logLabel}${item.isCurrent ? '' : ', 累计行'}): ` +
        `user=${tradeAccountId} amount=${item.amountMicro} sig=${sig} txKey=${item.safeheronTxKey}`);
      if (item.isCurrent) {
        result.currentTxHash = sig;
        result.currentMusdAddress = issuedAddr;
      }
    } catch (e: any) {
      console.error(`[MusdMinGate] ❌ MUSD issue failed (${logLabel}${item.isCurrent ? '' : `, 累计行 id=${item.id}`}): ${e.message}`, e);
      if (item.isCurrent) {
        currentError = e;
        // 自愈：本笔至少落成累计行，等下笔触发合并发放；停靠成功则通知调用方保留防重 key
        const parked = await parkCurrentAsAccumulateRow(env, gate, tradeAccountId, item);
        if (parked) try { (currentError as any).currentParked = true; } catch { /* 只读错误对象则放弃标记 */ }
      }
    }
  }
  if (currentError) throw currentError;
  return result;
}
