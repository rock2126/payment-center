/**
 * 热钱包监控（管理后台自助配置）
 *
 * 与 cron/wallet-monitor.ts 的区别：那边是运维写死地址+阈值的固定巡检；
 * 这里是管理后台可自助「添加监听币种」「设置预警」的动态配置（存 D1 hot_wallet_watch），
 * 面向 API_DOC_ASSET_ADMIN.md 描述的热钱包监控后台原型。
 *
 * 告警渠道：复用现有 env.LARK_WEBHOOK_URL（同 safeheron/webhook.handler.ts 用的那个），
 * 后续如需独立频道再拆分。
 */
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, desc } from 'drizzle-orm';
import type { Env } from '../index';
import { hotWalletWatch } from '../database/privy-schema';
import {
  getEvmErc20Balance, getTronTrc20Balance, getSplTokenBalance,
  getEvmBalance, getTrxBalance, getSolBalance,
} from '../cron/wallet-monitor';

export type HotWalletChainId = 'ETH' | 'BSC' | 'SOL' | 'TRON';
export type HotWalletStatus = 'normal' | 'low' | 'high';

// 稳定币/MUSD 合约·mint 地址（公开常量，与 cron/wallet-monitor.ts 保持一致值，独立声明
// 避免强耦合到那个高敏感度的巡检文件——这里只读常量，不涉及任何签名/私钥逻辑）。
const CONTRACTS: Record<string, { address: string; decimals: number }> = {
  'ETH_USDC':  { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
  'ETH_USDT':  { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
  'BSC_USDC':  { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
  'BSC_USDT':  { address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
  'TRON_USDT': { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6 },
};
const SOL_MINTS: Record<string, string> = {
  USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
  MUSD: 'MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd',
};
/** 每条链的原生 gas 币种符号（token 传这个值即代表查原生余额，不是 SPL/ERC20 代币） */
const NATIVE_SYMBOL: Record<string, string> = { SOL: 'SOL', ETH: 'ETH', BSC: 'BNB', TRON: 'TRX' };

/** 按 (链, 币种, 地址) 查询当前链上余额（人类可读数字）。token 传链的原生符号（如 SOL/ETH/BNB/TRX）
 *  查原生 gas 余额；传 USDC/USDT/MUSD 查对应代币余额。不支持的组合直接抛错，调用方需兜底展示。 */
export async function getHotWalletTokenBalance(
  env: Env,
  chainId: string,
  token: string,
  walletAddress: string,
): Promise<number> {
  const chain = chainId.toUpperCase();
  const sym = token.toUpperCase();
  const isNative = NATIVE_SYMBOL[chain] === sym;

  if (chain === 'SOL') {
    if (isNative) return getSolBalance(walletAddress, env).then(Number);
    const mint = SOL_MINTS[sym];
    if (!mint) throw new Error(`Unsupported SOL token: ${token}`);
    const rpcUrl = `https://rpc.ankr.com/solana/${(env as any).ANKR_API_KEY}`;
    return getSplTokenBalance(rpcUrl, walletAddress, mint);
  }

  if (chain === 'TRON') {
    if (isNative) return getTrxBalance(walletAddress, env).then(Number);
    const c = CONTRACTS[`TRON_${sym}`];
    if (!c) throw new Error(`Unsupported TRON token: ${token}`);
    return getTronTrc20Balance(walletAddress, c.address, c.decimals, env);
  }

  if (chain === 'ETH' || chain === 'BSC') {
    const rpcUrl = chain === 'ETH'
      ? `https://rpc.ankr.com/eth/${(env as any).ANKR_API_KEY}`
      : `https://rpc.ankr.com/bsc/${(env as any).ANKR_API_KEY}`;
    if (isNative) return getEvmBalance(walletAddress, rpcUrl).then(Number);
    const c = CONTRACTS[`${chain}_${sym}`];
    if (!c) throw new Error(`Unsupported ${chain} token: ${token}`);
    return getEvmErc20Balance(rpcUrl, c.address, walletAddress, c.decimals);
  }

  throw new Error(`Unsupported chain: ${chainId}`);
}

/** 按阈值计算状态：任一阈值为 null 表示不监控该方向。 */
export function computeHotWalletStatus(
  balance: number,
  lowThreshold: string | null,
  highThreshold: string | null,
): HotWalletStatus {
  if (lowThreshold != null && balance < parseFloat(lowThreshold)) return 'low';
  if (highThreshold != null && balance > parseFloat(highThreshold)) return 'high';
  return 'normal';
}

export async function sendLarkAlert(env: Env, text: string): Promise<void> {
  const webhookUrl = (env as any).LARK_WEBHOOK_URL;
  if (!webhookUrl) return;
  await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msg_type: 'text', content: { text } }),
  }).catch((e) => console.error('[hot-wallet-monitor] Lark send failed:', e));
}

/**
 * 定时巡检所有 hot_wallet_watch 配置行：查余额 → 算状态 → 状态较上次发生变化才推 Lark
 * （避免同一异常每轮都刷屏）；状态无变化只静默更新余额侧信息。
 */
export async function checkHotWalletWatchAlerts(env: Env): Promise<void> {
  if (!env.D1_SAFEHERON_DATABASE) return;
  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const rows = await db.select().from(hotWalletWatch).all();
  if (rows.length === 0) return;

  const changedAlerts: string[] = [];

  for (const row of rows) {
    // 🚫 BSC 暂停巡检（业务未开 BSC，10 分钟一轮的余额查询白烧 Ankr credits）。
    // 配置行保留在表里（管理后台列表仍可手动看实时余额），重开 BSC 时删掉这行即可。
    if (row.chainId === 'BSC') continue;
    let status: HotWalletStatus;
    let balance: number;
    try {
      balance = await getHotWalletTokenBalance(env, row.chainId, row.token, row.walletAddress);
      status = computeHotWalletStatus(balance, row.lowThreshold, row.highThreshold);
    } catch (e: any) {
      console.error(`[hot-wallet-monitor] balance query failed: ${row.chainId}/${row.token}`, e);
      continue; // 查询失败不改变已记录状态，等下一轮重试
    }

    if (status !== row.lastStatus) {
      const walletDesc = row.label ? `${row.label}（${row.chainId} ${row.token}）` : `${row.chainId} ${row.token}`;
      if (status !== 'normal') {
        const levelLabel = status === 'low' ? '超低' : '超高';
        changedAlerts.push(
          `🚨 热钱包${levelLabel}告警：${walletDesc}\n` +
          `地址：${row.walletAddress}\n` +
          `当前余额：${balance}\n` +
          `阈值：${status === 'low' ? row.lowThreshold : row.highThreshold}`,
        );
      } else {
        changedAlerts.push(`✅ 热钱包恢复正常：${walletDesc}（当前余额 ${balance}）`);
      }
      await db.update(hotWalletWatch)
        .set({ lastStatus: status, lastAlertedAt: new Date(), updatedAt: new Date() })
        .where(eq(hotWalletWatch.id, row.id));
    }
  }

  if (changedAlerts.length > 0) {
    await sendLarkAlert(env, changedAlerts.join('\n\n'));
  }
}

/**
 * 管理后台「热钱包监控」列表：按具体钱包（label+chainId+walletAddress）分组，每组
 * 含该钱包下所有监听币种的实时余额+状态。同一条链可以有多个不同用途的钱包各自成组
 * （如 SOL 上的 MUSD 管理钱包 / 出金热钱包 / LB-LD 归集钱包互不覆盖）。
 */
export async function listHotWalletMonitor(env: Env): Promise<Array<{
  label: string;
  chainId: string;
  address: string;
  totalBalance: number;
  tokens: Array<{ token: string; balance: number; status: HotWalletStatus; lowThreshold: string | null; highThreshold: string | null; lastAlertedAt: number | null }>;
}>> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  // 按 lastAlertedAt 降序：最近触发预警的行排最前；从未触发过（null）的排最后
  // （SQLite DESC 排序 NULL 在最后，与 ASC 时 NULL 在最前正好相反，无需再手写 NULLS LAST）。
  const rows = await db.select().from(hotWalletWatch).orderBy(desc(hotWalletWatch.lastAlertedAt)).all();

  const byWallet = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = `${r.chainId}:${r.walletAddress}`;
    if (!byWallet.has(key)) byWallet.set(key, []);
    byWallet.get(key)!.push(r);
  }

  const result = [];
  for (const walletRows of byWallet.values()) {
    const tokens = await Promise.all(walletRows.map(async (r) => {
      let balance = 0;
      try {
        balance = await getHotWalletTokenBalance(env, r.chainId, r.token, r.walletAddress);
      } catch (e: any) {
        console.error(`[hot-wallet-monitor] list balance query failed: ${r.chainId}/${r.token}`, e);
      }
      return {
        token: r.token,
        balance,
        status: computeHotWalletStatus(balance, r.lowThreshold, r.highThreshold),
        lowThreshold: r.lowThreshold,
        highThreshold: r.highThreshold,
        lastAlertedAt: r.lastAlertedAt ? r.lastAlertedAt.getTime() : null,
      };
    }));
    result.push({
      label: walletRows[0]!.label,
      chainId: walletRows[0]!.chainId,
      address: walletRows[0]!.walletAddress,
      totalBalance: tokens.reduce((sum, t) => sum + t.balance, 0),
      tokens,
    });
  }
  return result;
}

/** 新增/更新一个监听币种（幂等：(chainId, walletAddress, token) 已存在则更新 label 与阈值）。 */
export async function addHotWalletWatch(env: Env, params: {
  label?: string; chainId: string; token: string; walletAddress: string;
  lowThreshold?: number | string | null; highThreshold?: number | string | null;
}): Promise<void> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const chainId = params.chainId.toUpperCase();
  const token = params.token.toUpperCase();
  const now = new Date();

  const existing = await db.select().from(hotWalletWatch)
    .where(and(
      eq(hotWalletWatch.chainId, chainId),
      eq(hotWalletWatch.walletAddress, params.walletAddress),
      eq(hotWalletWatch.token, token),
    ))
    .limit(1).all();

  const low = params.lowThreshold != null ? String(params.lowThreshold) : null;
  const high = params.highThreshold != null ? String(params.highThreshold) : null;
  const label = params.label ?? '';

  if (existing.length > 0) {
    await db.update(hotWalletWatch)
      .set({ label, lowThreshold: low, highThreshold: high, updatedAt: now })
      .where(eq(hotWalletWatch.id, existing[0]!.id));
  } else {
    await db.insert(hotWalletWatch).values({
      label, chainId, token, walletAddress: params.walletAddress,
      lowThreshold: low, highThreshold: high,
      lastStatus: 'normal', createdAt: now, updatedAt: now,
    });
  }
}

/** 更新已监听币种的预警阈值（不存在则 404，由调用方处理）。按 (chainId, walletAddress, token) 定位。 */
export async function setHotWalletAlert(env: Env, params: {
  chainId: string; walletAddress: string; token: string;
  lowThreshold?: number | string | null; highThreshold?: number | string | null;
}): Promise<boolean> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const chainId = params.chainId.toUpperCase();
  const token = params.token.toUpperCase();

  const existing = await db.select().from(hotWalletWatch)
    .where(and(
      eq(hotWalletWatch.chainId, chainId),
      eq(hotWalletWatch.walletAddress, params.walletAddress),
      eq(hotWalletWatch.token, token),
    ))
    .limit(1).all();
  if (existing.length === 0) return false;

  const low = params.lowThreshold !== undefined ? (params.lowThreshold != null ? String(params.lowThreshold) : null) : existing[0]!.lowThreshold;
  const high = params.highThreshold !== undefined ? (params.highThreshold != null ? String(params.highThreshold) : null) : existing[0]!.highThreshold;

  await db.update(hotWalletWatch)
    .set({ lowThreshold: low, highThreshold: high, updatedAt: new Date() })
    .where(eq(hotWalletWatch.id, existing[0]!.id));
  return true;
}

/** 移除监听币种。按 (chainId, walletAddress, token) 定位。 */
export async function removeHotWalletWatch(env: Env, chainId: string, walletAddress: string, token: string): Promise<boolean> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const existing = await db.select().from(hotWalletWatch)
    .where(and(
      eq(hotWalletWatch.chainId, chainId.toUpperCase()),
      eq(hotWalletWatch.walletAddress, walletAddress),
      eq(hotWalletWatch.token, token.toUpperCase()),
    ))
    .limit(1).all();
  if (existing.length === 0) return false;
  await db.delete(hotWalletWatch).where(eq(hotWalletWatch.id, existing[0]!.id));
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// 一次性迁移：把 cron/wallet-monitor.ts 里写死的监控项（Gas 水龙头 / LB-LD 归集金库 /
// 出金热钱包(L1) / MUSD 五钱包）灌进本表，友好命名后统一走这一套动态配置 API 管理。
// 幂等（底层 addHotWalletWatch 按 chainId+walletAddress+token upsert），重复调用安全。
// 地址来自 env secrets（与 wallet-monitor.ts 读的是同一批变量），未配置的链自动跳过。
// ─────────────────────────────────────────────────────────────────────────────

const MUSD_WALLETS_FOR_MIGRATION = [
  { label: 'MUSD 管理钱包（入金发放/出金回收）', address: 'Hp88nheGLTxULHGziVPxN7T2wD7MpWxCMFVrXSwV5e91', threshold: 1000 * 0.2 },
  { label: 'MUSD 结算钱包（成交结算）',           address: 'F4rSH9ovfSTGMyb34QUze7QbR1wMQYM9MWwfeQPADkeM', threshold: 1000 * 0.2 },
  { label: 'MUSD 代理返佣钱包',                   address: 'HjZKa7tPP8J6iTWeuWV1XBPq8gCcLSJU25XbBGGzHnMU', threshold: 500 * 0.2 },
  { label: 'MUSD 活动/赠金钱包',                   address: '2rm8EywtPEV7hp1ceYh5zQRQ2YR94fAT5ZKjbRAryH7q', threshold: 500 * 0.2 },
  { label: 'MUSD Treasury 金库',                   address: 'C51jNvn7Cv2EH924S7fKLcW5ECsTEZn1Kt9F9MtGgLWX', threshold: 1000 * 0.2 },
] as const;

export async function migrateLegacyMonitors(env: Env): Promise<{ migrated: string[]; skipped: string[] }> {
  const e = env as any;
  const migrated: string[] = [];
  const skipped: string[] = [];

  const add = async (params: Parameters<typeof addHotWalletWatch>[1]) => {
    await addHotWalletWatch(env, params);
    migrated.push(`${params.label} / ${params.chainId} ${params.token}`);
  };

  // 1) Gas 水龙头（faucet 归集/签名用零钱，见 MONITOR_ADDRESSES + ALERT_THRESHOLDS）
  const faucet = [
    { chainId: 'ETH', token: 'ETH', addr: '0x1871eaaa7c53194bde15d2948867e86143c8c820', low: 0.1 },
    { chainId: 'BSC', token: 'BNB', addr: '0x1871eaaa7c53194bde15d2948867e86143c8c820', low: 0.1 },
    { chainId: 'TRON', token: 'TRX', addr: 'TSwg6oaee7r9AK8fE5L7zvNSf8nzZVuBJj', low: 500 },
    { chainId: 'SOL', token: 'SOL', addr: '9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y', low: 0.5 },
  ];
  for (const f of faucet) {
    await add({ label: 'Gas 水龙头', chainId: f.chainId, token: f.token, walletAddress: f.addr, lowThreshold: f.low });
  }

  // 2) LB/LD 归集金库（USDC/USDT/MUSD 存量 + 各链 gas），地址来自 env，未配置则跳过该链
  const lbldSol = e.LB_LD_SOL_ADDRESS as string | undefined;
  const lbldEvm = e.LB_LD_EVM_ADDRESS as string | undefined;
  const lbldTron = e.LB_LD_TRON_ADDRESS as string | undefined;
  const musdWarmAddr = e.MUSD_WALLET_ADDRESS || 'MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd';
  const GAS_T = { sol: 0.05, eth: 0.02, bnb: 0.02, trx: 100 };

  if (lbldSol) {
    await add({ label: 'LB/LD 归集金库', chainId: 'SOL', token: 'USDC', walletAddress: lbldSol, lowThreshold: 1000 });
    await add({ label: 'LB/LD 归集金库', chainId: 'SOL', token: 'USDT', walletAddress: lbldSol, lowThreshold: 1000 });
    await add({ label: 'LB/LD 归集金库', chainId: 'SOL', token: 'SOL', walletAddress: lbldSol, lowThreshold: GAS_T.sol });
    // MUSD_WALLET_ADDRESS 现指向 Treasury（C51jNvn…），与 MUSD_WALLETS_FOR_MIGRATION 的 Treasury 行同一地址，
    // 标签保持一致，避免迁移重跑时把名字改回去
    await add({ label: 'MUSD Treasury 金库', chainId: 'SOL', token: 'MUSD', walletAddress: musdWarmAddr, lowThreshold: 1000 });
  } else skipped.push('LB/LD SOL（LB_LD_SOL_ADDRESS 未配置）');

  if (lbldEvm) {
    await add({ label: 'LB/LD 归集金库', chainId: 'ETH', token: 'USDC', walletAddress: lbldEvm, lowThreshold: 1000 });
    await add({ label: 'LB/LD 归集金库', chainId: 'ETH', token: 'USDT', walletAddress: lbldEvm, lowThreshold: 1000 });
    await add({ label: 'LB/LD 归集金库', chainId: 'ETH', token: 'ETH', walletAddress: lbldEvm, lowThreshold: GAS_T.eth });
    await add({ label: 'LB/LD 归集金库', chainId: 'BSC', token: 'USDT', walletAddress: lbldEvm, lowThreshold: 1000 });
    await add({ label: 'LB/LD 归集金库', chainId: 'BSC', token: 'BNB', walletAddress: lbldEvm, lowThreshold: GAS_T.bnb });
  } else skipped.push('LB/LD EVM（LB_LD_EVM_ADDRESS 未配置）');

  if (lbldTron) {
    await add({ label: 'LB/LD 归集金库', chainId: 'TRON', token: 'USDT', walletAddress: lbldTron, lowThreshold: 1000 });
    await add({ label: 'LB/LD 归集金库', chainId: 'TRON', token: 'TRX', walletAddress: lbldTron, lowThreshold: GAS_T.trx });
  } else skipped.push('LB/LD TRON（LB_LD_TRON_ADDRESS 未配置）');

  // 3) 出金热钱包 L1（稳定币出金本金 + gas 广播手续费）
  const whSol = e.SAFEHERON_HOT_WALLET_ADDRESS as string | undefined;
  const whEth = e.SAFEHERON_HOT_WALLET_ADDRESS_ETH as string | undefined;
  const whBsc = e.SAFEHERON_HOT_WALLET_ADDRESS_BSC as string | undefined;
  const whTron = e.SAFEHERON_HOT_WALLET_ADDRESS_TRON as string | undefined;
  const stableMin = parseFloat(e.WITHDRAW_HOT_WALLET_MIN_USDC ?? '') || 200;

  if (whSol) {
    await add({ label: '出金热钱包(L1)', chainId: 'SOL', token: 'USDC', walletAddress: whSol, lowThreshold: stableMin });
    await add({ label: '出金热钱包(L1)', chainId: 'SOL', token: 'USDT', walletAddress: whSol, lowThreshold: stableMin });
    await add({ label: '出金热钱包(L1)', chainId: 'SOL', token: 'SOL', walletAddress: whSol, lowThreshold: GAS_T.sol });
  } else skipped.push('出金热钱包 SOL（SAFEHERON_HOT_WALLET_ADDRESS 未配置）');

  if (whEth) {
    await add({ label: '出金热钱包(L1)', chainId: 'ETH', token: 'USDC', walletAddress: whEth, lowThreshold: stableMin });
    await add({ label: '出金热钱包(L1)', chainId: 'ETH', token: 'USDT', walletAddress: whEth, lowThreshold: stableMin });
    await add({ label: '出金热钱包(L1)', chainId: 'ETH', token: 'ETH', walletAddress: whEth, lowThreshold: GAS_T.eth });
  } else skipped.push('出金热钱包 ETH（SAFEHERON_HOT_WALLET_ADDRESS_ETH 未配置）');

  if (whBsc) {
    await add({ label: '出金热钱包(L1)', chainId: 'BSC', token: 'USDC', walletAddress: whBsc, lowThreshold: stableMin });
    await add({ label: '出金热钱包(L1)', chainId: 'BSC', token: 'USDT', walletAddress: whBsc, lowThreshold: stableMin });
    await add({ label: '出金热钱包(L1)', chainId: 'BSC', token: 'BNB', walletAddress: whBsc, lowThreshold: GAS_T.bnb });
  } else skipped.push('出金热钱包 BSC（SAFEHERON_HOT_WALLET_ADDRESS_BSC 未配置）');

  if (whTron) {
    await add({ label: '出金热钱包(L1)', chainId: 'TRON', token: 'USDT', walletAddress: whTron, lowThreshold: stableMin });
    await add({ label: '出金热钱包(L1)', chainId: 'TRON', token: 'TRX', walletAddress: whTron, lowThreshold: GAS_T.trx });
  } else skipped.push('出金热钱包 TRON（SAFEHERON_HOT_WALLET_ADDRESS_TRON 未配置）');

  // 3b) 出金热钱包 L2（大额人工审批，Mullet Withdrawal L2；阈值可用 WITHDRAW_HOT_WALLET_MIN_USDC_L2 单独覆盖）
  const whSolL2 = e.SAFEHERON_HOT_WALLET_ADDRESS_SOL_L2 as string | undefined;
  const whEthL2 = e.SAFEHERON_HOT_WALLET_ADDRESS_ETH_L2 as string | undefined;
  const whBscL2 = e.SAFEHERON_HOT_WALLET_ADDRESS_BSC_L2 as string | undefined;
  const whTronL2 = e.SAFEHERON_HOT_WALLET_ADDRESS_TRON_L2 as string | undefined;
  const stableMinL2 = parseFloat(e.WITHDRAW_HOT_WALLET_MIN_USDC_L2 ?? '') || stableMin;

  if (whSolL2) {
    await add({ label: '出金热钱包(L2)', chainId: 'SOL', token: 'USDC', walletAddress: whSolL2, lowThreshold: stableMinL2 });
    await add({ label: '出金热钱包(L2)', chainId: 'SOL', token: 'USDT', walletAddress: whSolL2, lowThreshold: stableMinL2 });
    await add({ label: '出金热钱包(L2)', chainId: 'SOL', token: 'SOL', walletAddress: whSolL2, lowThreshold: GAS_T.sol });
  } else skipped.push('出金热钱包 SOL L2（SAFEHERON_HOT_WALLET_ADDRESS_SOL_L2 未配置）');

  if (whEthL2) {
    await add({ label: '出金热钱包(L2)', chainId: 'ETH', token: 'USDC', walletAddress: whEthL2, lowThreshold: stableMinL2 });
    await add({ label: '出金热钱包(L2)', chainId: 'ETH', token: 'USDT', walletAddress: whEthL2, lowThreshold: stableMinL2 });
    await add({ label: '出金热钱包(L2)', chainId: 'ETH', token: 'ETH', walletAddress: whEthL2, lowThreshold: GAS_T.eth });
  } else skipped.push('出金热钱包 ETH L2（SAFEHERON_HOT_WALLET_ADDRESS_ETH_L2 未配置）');

  if (whBscL2) {
    await add({ label: '出金热钱包(L2)', chainId: 'BSC', token: 'USDC', walletAddress: whBscL2, lowThreshold: stableMinL2 });
    await add({ label: '出金热钱包(L2)', chainId: 'BSC', token: 'USDT', walletAddress: whBscL2, lowThreshold: stableMinL2 });
    await add({ label: '出金热钱包(L2)', chainId: 'BSC', token: 'BNB', walletAddress: whBscL2, lowThreshold: GAS_T.bnb });
  } else skipped.push('出金热钱包 BSC L2（SAFEHERON_HOT_WALLET_ADDRESS_BSC_L2 未配置）');

  if (whTronL2) {
    await add({ label: '出金热钱包(L2)', chainId: 'TRON', token: 'USDT', walletAddress: whTronL2, lowThreshold: stableMinL2 });
    await add({ label: '出金热钱包(L2)', chainId: 'TRON', token: 'TRX', walletAddress: whTronL2, lowThreshold: GAS_T.trx });
  } else skipped.push('出金热钱包 TRON L2（SAFEHERON_HOT_WALLET_ADDRESS_TRON_L2 未配置）');

  // 4) MUSD 四钱包（备付金，阈值=初始备付金的 20%）
  for (const w of MUSD_WALLETS_FOR_MIGRATION) {
    await add({ label: w.label, chainId: 'SOL', token: 'MUSD', walletAddress: w.address, lowThreshold: w.threshold });
  }

  return { migrated, skipped };
}
