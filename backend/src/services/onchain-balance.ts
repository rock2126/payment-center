/**
 * 链上余额批量查询 — 供管理后台「待归集列表」等页面按当前页实查真实待归集余额
 *
 * user_balances 是入金上账账本（只加不减），拿它当"待归集数量"必然虚高
 * （链上早被归集清零仍显示历史累计）。待归集的唯一真实口径是用户存款地址的链上余额，
 * 与归集执行器扫描的是同一个东西。
 *
 * 批量策略（单页 ≤20 行，成本可控）：
 *   - Solana：全部行的 ATA 合并一次 getMultipleAccounts（≤100/批）
 *   - ETH/BSC：按 (链,币) 分组，各一次 Multicall3（复用 wallet-sweep.getErc20BalancesBatch）
 *   - TRON：tron_jsonrpc eth_call balanceOf 逐地址（页内并发）
 * 任何分组失败 → 该组键缺失，调用方回退账本值并标注 source。
 */

import { TOKEN_CONFIG } from '../routes/deposit-monitor';
import { getErc20BalancesBatch } from '../cron/wallet-sweep';
import type { Env } from '../index';

export interface BalanceQueryItem {
  chainId: string;   // SOL | ETH | BSC | BSC_BNB | TRON（user_balances.chain_id 取值）
  tokenId: string;   // 带链前缀（如 SOL_USDC）或纯符号
  address: string;   // 用户存款地址
}

export const balanceKey = (i: BalanceQueryItem) => `${i.chainId}|${i.tokenId}|${i.address}`;

const CHAIN_ALIAS: Record<string, 'solana' | 'ethereum' | 'bsc' | 'tron'> = {
  SOL: 'solana', SOLANA: 'solana',
  ETH: 'ethereum', ETHEREUM: 'ethereum',
  BSC: 'bsc', BSC_BNB: 'bsc', BNB: 'bsc',
  TRON: 'tron',
};

const tokenSymbol = (tokenId: string) => {
  const parts = (tokenId || '').split('_');
  return (parts.length > 1 ? parts.slice(1).join('_') : tokenId).toUpperCase();
};

async function rpcPost(url: string, method: string, params: any[]): Promise<any> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const data = await resp.json() as any;
  if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
  return data.result;
}

/** TRON base58check → 20 字节 hex（无 0x41 前缀） */
async function tronHex20(addr: string): Promise<string | null> {
  try {
    const bs58 = (await import('bs58')).default;
    const bytes = bs58.decode(addr);
    if (bytes.length !== 25 || bytes[0] !== 0x41) return null;
    return Array.from(bytes.slice(1, 21)).map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return null; }
}

/** Solana：合并一次（每 100 个）getMultipleAccounts。 */
async function scanSolana(ankr: string, solItems: BalanceQueryItem[], out: Map<string, string>): Promise<void> {
  if (!solItems.length) return;
  try {
    const { PublicKey } = await import('@solana/web3.js');
    const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');
    const withAta = solItems.flatMap((i) => {
      const cfg = (TOKEN_CONFIG.solana as any)[tokenSymbol(i.tokenId)];
      if (!cfg) return [];
      try {
        const ata = getAssociatedTokenAddressSync(new PublicKey(cfg.address), new PublicKey(i.address), true).toBase58();
        return [{ item: i, ata, decimals: cfg.decimals as number }];
      } catch { return []; }
    });
    for (let off = 0; off < withAta.length; off += 100) {
      const chunk = withAta.slice(off, off + 100);
      const res = await rpcPost(`https://rpc.ankr.com/solana/${ankr}`, 'getMultipleAccounts',
        [chunk.map((c) => c.ata), { encoding: 'jsonParsed' }]);
      (res?.value ?? []).forEach((acc: any, idx: number) => {
        const c = chunk[idx]!;
        const amt = acc?.data?.parsed?.info?.tokenAmount?.uiAmountString ?? '0';
        out.set(balanceKey(c.item), parseFloat(amt || '0').toFixed(6));
      });
    }
  } catch (e: any) {
    console.warn(`[OnchainBalance] Solana 批量查询失败（回退账本值）: ${e.message}`);
  }
}

/** EVM（ethereum / bsc）：按 (链,币) 分组各一次 Multicall3。两条链互不依赖，内部再并发跑。 */
async function scanEvm(env: Env, ankr: string, items: BalanceQueryItem[], out: Map<string, string>): Promise<void> {
  await Promise.all((['ethereum', 'bsc'] as const).map(async (chain) => {
    const group = items.filter((i) => CHAIN_ALIAS[i.chainId?.toUpperCase()] === chain && i.address);
    if (!group.length) return;
    const rpcUrl = chain === 'ethereum'
      ? ((env as any).ETHEREUM_RPC_URL || `https://rpc.ankr.com/eth/${ankr}`)
      : ((env as any).BSC_MAINNET_RPC_URL || `https://rpc.ankr.com/bsc/${ankr}`);
    const bySymbol = new Map<string, BalanceQueryItem[]>();
    for (const i of group) {
      const s = tokenSymbol(i.tokenId);
      if (!bySymbol.has(s)) bySymbol.set(s, []);
      bySymbol.get(s)!.push(i);
    }
    await Promise.all([...bySymbol.entries()].map(async ([symbol, rows]) => {
      const cfg = (TOKEN_CONFIG as any)[chain]?.[symbol];
      if (!cfg) return;
      try {
        const balMap = await getErc20BalancesBatch(rpcUrl, cfg.address, rows.map((r) => r.address));
        for (const r of rows) {
          const raw = balMap.get(r.address.toLowerCase()) ?? balMap.get(r.address);
          if (raw != null) out.set(balanceKey(r), (Number(raw) / 10 ** cfg.decimals).toFixed(6));
        }
      } catch (e: any) {
        console.warn(`[OnchainBalance] ${chain} ${symbol} Multicall 失败（回退账本值）: ${e.message}`);
      }
    }));
  }));
}

// TRON 未部署 Multicall3（实测标准地址 eth_getCode 返回 0x），批不了，只能逐地址查 eth_call
// balanceOf；候选池可能上千，不分块会把 Ankr 端点瞬时打爆、也容易撞 Workers 单次请求的
// subrequest 上限。
const TRON_BAL_CONCURRENCY = 40;

/** TRON：eth_call balanceOf 逐地址（分块并发）。 */
async function scanTron(ankr: string, tronItems: BalanceQueryItem[], out: Map<string, string>): Promise<void> {
  if (!tronItems.length) return;
  const rpcUrl = `https://rpc.ankr.com/tron_jsonrpc/${ankr}`;
  for (let off = 0; off < tronItems.length; off += TRON_BAL_CONCURRENCY) {
    const chunk = tronItems.slice(off, off + TRON_BAL_CONCURRENCY);
    await Promise.all(chunk.map(async (i) => {
      const cfg = (TOKEN_CONFIG.tron as any)[tokenSymbol(i.tokenId)];
      if (!cfg) return;
      try {
        const [ownerHex, contractHex] = await Promise.all([tronHex20(i.address), tronHex20(cfg.address)]);
        if (!ownerHex || !contractHex) return;
        const data = '0x70a08231' + ownerHex.padStart(64, '0');
        const res = await rpcPost(rpcUrl, 'eth_call', [{ to: `0x${contractHex}`, data }, 'latest']);
        out.set(balanceKey(i), (parseInt(res || '0x0', 16) / 10 ** cfg.decimals).toFixed(6));
      } catch (e: any) {
        console.warn(`[OnchainBalance] TRON ${i.address.slice(0, 8)} 查询失败: ${e.message}`);
      }
    }));
  }
}

/**
 * 批量查链上余额。返回 Map<balanceKey, 人类可读余额字符串>；查询失败的键缺失。
 *
 * 三条链完全独立（互不依赖对方结果，写入 out 的 key 也互不重叠），之前却是 sol→evm→tron
 * 顺序 await，总耗时=三者之和；实测 2026-07-07 sol+evm+tron≈1.4+1.6+4.2≈7.2s。改成
 * Promise.all 并发跑，总耗时降为三者中最慢的那个（通常是 TRON），而不是三者相加。
 */
export async function fetchOnChainBalances(env: Env, items: BalanceQueryItem[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ankr = env.ANKR_API_KEY;
  if (!items.length || !ankr) return out;
  const t0 = Date.now();

  const solItems  = items.filter((i) => CHAIN_ALIAS[i.chainId?.toUpperCase()] === 'solana' && i.address);
  const tronItems = items.filter((i) => CHAIN_ALIAS[i.chainId?.toUpperCase()] === 'tron' && i.address);
  const evmCount  = items.length - solItems.length - tronItems.length;

  await Promise.all([
    scanSolana(ankr, solItems, out),
    scanEvm(env, ankr, items, out),
    scanTron(ankr, tronItems, out),
  ]);

  console.log(`[OnchainBalance] items=${items.length} (sol=${solItems.length} evm=${evmCount} tron=${tronItems.length}) 并发扫描 total=${Date.now() - t0}ms`);

  return out;
}
