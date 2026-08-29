/**
 * Faucet Wallet Balance Monitor
 *
 * 定时检查以下 faucet 钱包余额，低于阈值时通过 Lark webhook 告警。
 *
 * 监控地址：
 *   ETH  : 0x1871eaaa7c53194bde15d2948867e86143c8c820
 *   BNB  : 0x1871eaaa7c53194bde15d2948867e86143c8c820  (同一 EVM 地址)
 *   TRX  : TSwg6oaee7r9AK8fE5L7zvNSf8nzZVuBJj  (租能量专用钱包)
 *   SOL  : 9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y
 */

import type { Env } from '../index';
import { getPlatformWallet, PlatformWalletType } from '../services/platform-wallet';
import { getTronSaveAccountBalance } from '../services/tron-energy-rental';
import { loadMusdTreasuryTopupRules } from '../services/musd-treasury-topup';

// ── 配置 ────────────────────────────────────────────────────────────────────

// ── Lark 告警 webhook：只从 env 读，源码里不再保留任何字面量 ─────────────────────
//
// 🔒 这里曾内置 4 条 https://open.larksuite.com/open-apis/bot/v2/hook/... 字面量作为
// env 缺失时的兜底（LARK_WEBHOOK_URL / LBLD_ / WITHDRAW_HOT_ / MUSD_WALLET_）。
// 机器人 webhook 是「拿到 URL 就能往群里发消息」的凭证；写进源码等于永久进 git 历史，
// 而且只要对应 env 变量缺失就又落回硬编码地址——把它们改成 secret 也白改。
// 现在：env 未配置 → sendLarkTable 跳过发送并打一条警告，绝不回落内置地址。
// env 变量名保持不变（LARK_WEBHOOK_URL / LBLD_LARK_WEBHOOK_URL /
// WITHDRAW_HOT_LARK_WEBHOOK_URL / MUSD_WALLET_LARK_WEBHOOK_URL），wrangler.toml 无需改。

/**
 * @deprecated 仅为兼容 services/safeheron/gas-wallet.service.ts 里既有的
 * `env.GAS_WALLET_LARK_WEBHOOK_URL || LARK_WEBHOOK_URL` 表达式而保留的导出，值恒为
 * undefined（不再内置字面量）。新代码请直接用 env.LARK_WEBHOOK_URL；
 * gas-wallet.service.ts 应改成 `env.GAS_WALLET_LARK_WEBHOOK_URL || env.LARK_WEBHOOK_URL`。
 */
export const LARK_WEBHOOK_URL: string | undefined = undefined;

/** 要监控的钱包地址 */
const MONITOR_ADDRESSES = {
  eth: '0x1871eaaa7c53194bde15d2948867e86143c8c820',
  bnb: '0x1871eaaa7c53194bde15d2948867e86143c8c820',
  trx: 'TSwg6oaee7r9AK8fE5L7zvNSf8nzZVuBJj', // 租能量专用钱包（TronSave sponsor，给未激活地址补 TRX/租能量）
  sol: '9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y',
} as const;

/** 告警阈值（低于此值时发送告警） */
const ALERT_THRESHOLDS = {
  eth: 0.1,  // 0.1 ETH
  bnb: 0.1,  // 0.1 BNB
  trx: 500,   // 500 TRX
  sol: 0.5,   // 0.5 SOL
} as const;

// ── 余额查询 ─────────────────────────────────────────────────────────────────

export async function getEvmBalance(address: string, rpcUrl: string): Promise<string> {
  const { ethers } = await import('ethers');
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const balanceWei = await provider.getBalance(address);
  return ethers.formatEther(balanceWei);
}

export async function getTrxBalance(address: string, env: Env): Promise<string> {
  const { TronWeb } = await import('tronweb');
  const fullHost = env.ANKR_API_KEY
    ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`
    : 'https://api.trongrid.io';
  // TronWeb constructor requires a privateKey for signing; pass dummy for read-only
  const tronWeb = new TronWeb({ fullHost, privateKey: 'a'.repeat(64) });
  const balanceSun: number = await tronWeb.trx.getBalance(address);
  return (balanceSun / 1_000_000).toFixed(2);
}

export async function getSolBalance(address: string, env: Env): Promise<string> {
  const { Connection, PublicKey } = await import('@solana/web3.js');
  const rpcUrl = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;
  const connection = new Connection(rpcUrl);
  const lamports = await connection.getBalance(new PublicKey(address));
  return (lamports / 1e9).toFixed(4);
}

// ── Lark 通知 ─────────────────────────────────────────────────────────────────

export interface LarkTableRow {
  name: string;
  value: string;
  ok: boolean;
  /** 仅告警/异常行展示（正常行省略，减少刷屏） */
  address?: string;
  errorText?: string;
}

/**
 * Test 只配置了一条 MUSD 监控群 webhook；gas 专用 webhook 缺失时统一回退到该群。
 * 生产不使用此回退，继续严格走各自专用/通用运维群，避免改变线上告警路由。
 */
export function resolveTestMonitoringWebhook(
  env: Env,
  preferred: string | undefined,
  productionFallback?: string,
): string | undefined {
  if (preferred) return preferred;
  if (env.NODE_ENV === 'test') return env.MUSD_WALLET_LARK_WEBHOOK_URL;
  return productionFallback;
}

/**
 * 发送 Lark 交互卡片，正文用 lark_md 表格代替一行行文本 —— 比纯文本紧凑、好读。
 * 每行都带地址列，查询失败时额外附错误原因，避免表格上方/下方两处找信息。
 */
export async function sendLarkTable(
  headerText: string,
  timestamp: string,
  rows: LarkTableRow[],
  footer: string,
  /** 目标 Lark webhook（来自 env）。缺失时只打日志、不发送——源码里没有兜底地址。 */
  webhookUrl: string | undefined,
): Promise<void> {
  const hasAlert = rows.some((r) => !r.ok);

  const tableLines = [
    '| 项目 | 数值 | 地址 | 状态 |',
    '| --- | --- | --- | --- |',
    ...rows.map((r) => {
      const status = r.errorText ? '❌' : r.ok ? '✅' : '🚨';
      const value = r.errorText ? `查询失败${r.errorText ? `：${r.errorText}` : ''}` : r.value;
      return `| ${r.name} | ${value} | ${r.address ?? '—'} | ${status} |`;
    }),
  ];

  const md = [
    `**${timestamp}**`,
    '',
    ...tableLines,
    footer ? `\n${footer}` : '',
  ].filter((l) => l !== undefined).join('\n');

  console.log(`[LarkTable] ${headerText}\n${md}`);

  // env 里没配 webhook → 只留上面那条日志，不发送。绝不回落内置地址。
  if (!webhookUrl) {
    console.warn(`[LarkTable] 未配置对应的 Lark webhook 环境变量，跳过发送：${headerText}`);
    return;
  }

  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msg_type: 'interactive',
        card: {
          header: {
            title: { tag: 'plain_text', content: headerText },
            template: hasAlert ? 'red' : 'green',
          },
          elements: [
            { tag: 'div', text: { tag: 'lark_md', content: md } },
          ],
        },
      }),
    });
    if (!res.ok) {
      console.error(`[WalletMonitor] Lark card webhook failed: ${res.status} ${await res.text()}`);
    }
  } catch (err) {
    console.error('[WalletMonitor] Failed to send Lark card:', err);
  }
}

// ── 主函数 ────────────────────────────────────────────────────────────────────

interface ChainResult {
  chain: string;
  address: string;
  balance: string;
  unit: string;
  below: boolean;
  threshold: number;
  error?: string;
}

export async function checkFaucetWalletBalances(env: Env): Promise<void> {
  const ethRpcUrl =
    env.ETHEREUM_RPC_URL ??
    (env.ANKR_API_KEY ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}` : 'https://rpc.ankr.com/eth');
  const bscRpcUrl =
    env.BSC_MAINNET_RPC_URL ??
    (env.ANKR_API_KEY ? `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY}` : 'https://rpc.ankr.com/bsc');

  // 并行查余额
  const [ethResult, bnbResult, trxResult, solResult] = await Promise.allSettled([
    getEvmBalance(MONITOR_ADDRESSES.eth, ethRpcUrl),
    getEvmBalance(MONITOR_ADDRESSES.bnb, bscRpcUrl),
    getTrxBalance(MONITOR_ADDRESSES.trx, env),
    getSolBalance(MONITOR_ADDRESSES.sol, env),
  ]);

  function toChainResult(
    label: string,
    address: string,
    unit: string,
    threshold: number,
    settled: PromiseSettledResult<string>
  ): ChainResult {
    if (settled.status === 'fulfilled') {
      const balance = settled.value;
      return { chain: label, address, balance, unit, below: parseFloat(balance) < threshold, threshold };
    }
    return { chain: label, address, balance: '?', unit, below: false, threshold, error: String((settled as PromiseRejectedResult).reason) };
  }

  const results: ChainResult[] = [
    toChainResult('ETH', MONITOR_ADDRESSES.eth, 'ETH', ALERT_THRESHOLDS.eth, ethResult),
    toChainResult('BNB', MONITOR_ADDRESSES.bnb, 'BNB', ALERT_THRESHOLDS.bnb, bnbResult),
    toChainResult('TRX（租能量专用钱包）', MONITOR_ADDRESSES.trx, 'TRX', ALERT_THRESHOLDS.trx, trxResult),
    toChainResult('SOL', MONITOR_ADDRESSES.sol, 'SOL', ALERT_THRESHOLDS.sol, solResult),
  ];

  const hasAlert = results.some((r) => r.below || r.error);
  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  const rows: LarkTableRow[] = results.map((r) => ({
    name: r.chain,
    value: r.error ? '—' : `${r.balance} ${r.unit}`,
    ok: !r.below && !r.error,
    address: r.address,
    errorText: r.error,
  }));

  const header = hasAlert ? '🚨 gas faucet 余额告警' : '💰 gas faucet 余额巡检';
  const footer = [
    hasAlert ? '⛽ Gas 快没了，钱包在哭泣 😭 请速速充值，拯救用户于水深火热之中 🚒💨' : '',
    '💡 以上仅为链上地址余额，Privy Dashboard 的 Gas Station 余额也请顺手看一眼，别只盯着这张表。',
  ].filter(Boolean).join('\n');

  await sendLarkTable(
    header,
    timestamp,
    rows,
    footer,
    resolveTestMonitoringWebhook(env, env.GAS_WALLET_LARK_WEBHOOK_URL, env.LARK_WEBHOOK_URL),
  );
}

// ── LB/LD 池 MUSD & USDC 余额监控 ────────────────────────────────────────────

export const MUSD_MINT_ADDRESS = 'MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd'; // 已验证真实值，见 trade-payment.ts assets/musd 展示用
const USDC_MINT_ADDRESS = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT_MINT_ADDRESS = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'; // SPL USDT (6 decimals)

/** 告警阈值 */
const LBLD_THRESHOLDS = {
  usdc: 1000,   // 1,000 USDC
  musd: 1000,   // 1,000 MUSD
};

/** ERC-20 balanceOf via eth_call */
export async function getEvmErc20Balance(
  rpcUrl: string,
  tokenAddress: string,
  walletAddress: string,
  decimals: number,
): Promise<number> {
  const data = `0x70a08231${'0'.repeat(24)}${walletAddress.slice(2).toLowerCase()}`;
  const resp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: tokenAddress, data }, 'latest'] }),
  });
  const json = await resp.json() as { result?: string; error?: any };
  if (json.error) throw new Error(`RPC error: ${JSON.stringify(json.error)}`);
  const hex = json.result;
  if (!hex || hex === '0x') return 0;
  return Number(BigInt(hex)) / Math.pow(10, decimals);
}

/** TRON base58check → 32-byte ABI parameter (hex, no 0x) */
function tronBase58ToAbiHex(base58Address: string): string {
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let num = BigInt(0);
  for (const char of base58Address) {
    const idx = ALPHABET.indexOf(char);
    if (idx < 0) throw new Error(`Invalid base58 char: ${char}`);
    num = num * BigInt(58) + BigInt(idx);
  }
  // 25 bytes total: [1B version][20B address][4B checksum] — skip version + checksum
  const hex50 = num.toString(16).padStart(50, '0');
  const addr20 = hex50.slice(2, 42);
  return '000000000000000000000000' + addr20;
}

/** TRC-20 balanceOf via triggerConstantContract */
export async function getTronTrc20Balance(
  walletAddress: string,
  tokenAddress: string,
  decimals: number,
  env: Env,
): Promise<number> {
  const abiParam = tronBase58ToAbiHex(walletAddress);
  const base = env.ANKR_API_KEY ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}` : 'https://api.trongrid.io';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const resp = await fetch(`${base}/wallet/triggerconstantcontract`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      owner_address: walletAddress,
      contract_address: tokenAddress,
      function_selector: 'balanceOf(address)',
      parameter: abiParam,
      visible: true,
    }),
  });
  if (!resp.ok) throw new Error(`Tron RPC HTTP ${resp.status}`);
  const data = await resp.json() as any;
  const hexResult = data?.constant_result?.[0];
  if (!hexResult || hexResult.length !== 64) throw new Error(`Unexpected result: ${hexResult}`);
  return Number(BigInt('0x' + hexResult)) / Math.pow(10, decimals);
}

export async function getSplTokenBalance(
  rpcUrl: string,
  walletAddress: string,
  mintAddress: string,
): Promise<number> {
  const { Connection, PublicKey } = await import('@solana/web3.js');
  const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');
  const connection = new Connection(rpcUrl);
  // 直接推导 ATA 后用 getTokenAccountBalance 单账户直读，避免 getTokenAccountsByOwner
  // 这类重查询在 RPC 网关层偶发超时 → "Proxy error"（USDC/MUSD 均为经典 SPL Token）。
  const ata = getAssociatedTokenAddressSync(new PublicKey(mintAddress), new PublicKey(walletAddress));
  try {
    const res = await connection.getTokenAccountBalance(ata);
    return Number(res.value.uiAmountString ?? res.value.uiAmount ?? 0);
  } catch (err) {
    // ATA 不存在（钱包从未持有该 token）→ 余额视为 0；其它错误（含网关故障）向上抛出告警
    const msg = String((err as Error)?.message ?? err);
    if (msg.includes('could not find account') || msg.includes('Invalid param')) return 0;
    throw err;
  }
}

// Mullet Collection 各链合约地址
const ETH_USDC_CONTRACT  = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'; // ETH USDC, 6 decimals
const ETH_USDT_CONTRACT  = '0xdAC17F958D2ee523a2206206994597C13D831ec7'; // ETH USDT, 6 decimals
const BSC_USDC_CONTRACT  = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d'; // BSC USDC, 18 decimals
const BSC_USDT_CONTRACT  = '0x55d398326f99059fF775485246999027B3197955'; // BSC USDT, 18 decimals
const TRON_USDT_CONTRACT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';         // TRON USDT, 6 decimals

export async function checkLbLdPoolBalances(env: Env): Promise<void> {
  const solAddress  = env.LB_LD_SOL_ADDRESS;
  const evmAddress  = (env as any).LB_LD_EVM_ADDRESS  as string | undefined;
  const tronAddress = (env as any).LB_LD_TRON_ADDRESS as string | undefined;

  if (!solAddress) {
    console.warn('[LbLdMonitor] LB_LD_SOL_ADDRESS not configured, skipping');
    return;
  }

  const solRpcUrl =
    (env.ANKR_API_KEY ? `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}` : 'https://api.mainnet-beta.solana.com');
  const ethRpcUrl =
    env.ETHEREUM_RPC_URL ??
    (env.ANKR_API_KEY ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}` : 'https://rpc.ankr.com/eth');
  const bscRpcUrl =
    env.BSC_MAINNET_RPC_URL ??
    (env.ANKR_API_KEY ? `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY}` : 'https://rpc.ankr.com/bsc');

  const [
    solUsdcRes, solUsdtRes, ethUsdcRes, ethUsdtRes, bscUsdtRes, tronUsdtRes,
    solGasRes, ethGasRes, bscGasRes, tronGasRes,
  ] = await Promise.allSettled([
    getSplTokenBalance(solRpcUrl, solAddress,           USDC_MINT_ADDRESS),
    getSplTokenBalance(solRpcUrl, solAddress,           USDT_MINT_ADDRESS),
    evmAddress   ? getEvmErc20Balance(ethRpcUrl, ETH_USDC_CONTRACT,  evmAddress,  6)  : Promise.resolve(null as null),
    evmAddress   ? getEvmErc20Balance(ethRpcUrl, ETH_USDT_CONTRACT,  evmAddress,  6)  : Promise.resolve(null as null),
    evmAddress   ? getEvmErc20Balance(bscRpcUrl, BSC_USDT_CONTRACT,  evmAddress,  18) : Promise.resolve(null as null),
    tronAddress  ? getTronTrc20Balance(tronAddress, TRON_USDT_CONTRACT, 6, env)       : Promise.resolve(null as null),
    getSolBalance(solAddress, env).then(Number),
    evmAddress   ? getEvmBalance(evmAddress, ethRpcUrl).then(Number) : Promise.resolve(null as null),
    evmAddress   ? getEvmBalance(evmAddress, bscRpcUrl).then(Number) : Promise.resolve(null as null),
    tronAddress  ? getTrxBalance(tronAddress, env).then(Number)      : Promise.resolve(null as null),
  ]);

  type Settled = PromiseSettledResult<number | null>;
  const val = (r: Settled) => r.status === 'fulfilled' ? r.value : null;
  const err = (r: Settled) => r.status === 'rejected'  ? String((r as PromiseRejectedResult).reason) : undefined;

  const solUsdc      = val(solUsdcRes);
  const solUsdt      = val(solUsdtRes);
  const ethUsdc      = val(ethUsdcRes);
  const ethUsdt      = val(ethUsdtRes);
  const bscUsdt      = val(bscUsdtRes);
  const tronUsdt     = val(tronUsdtRes);
  const solGas       = val(solGasRes);
  const ethGas       = val(ethGasRes);
  const bscGas       = val(bscGasRes);
  const tronGas      = val(tronGasRes);

  const solUsdcErr     = err(solUsdcRes);
  const solUsdtErr     = err(solUsdtRes);
  const ethUsdcErr     = evmAddress  ? err(ethUsdcRes)  : undefined;
  const ethUsdtErr     = evmAddress  ? err(ethUsdtRes)  : undefined;
  const bscUsdtErr     = evmAddress  ? err(bscUsdtRes)  : undefined;
  const tronUsdtErr    = tronAddress ? err(tronUsdtRes) : undefined;
  const solGasErr      = err(solGasRes);
  const ethGasErr      = evmAddress  ? err(ethGasRes)  : undefined;
  const bscGasErr      = evmAddress  ? err(bscGasRes)  : undefined;
  const tronGasErr     = tronAddress ? err(tronGasRes) : undefined;

  const T = LBLD_THRESHOLDS.usdc; // 1000 for all stablecoins
  // gas 阈值同出金热钱包监控标准（够广播几笔交易的缓冲量）
  const GAS_T = WITHDRAW_HOT_GAS_THRESHOLDS;

  function below(v: number | null): boolean { return v !== null && v < T; }

  const hasAlert =
    below(solUsdc) || !!solUsdcErr ||
    below(solUsdt) || !!solUsdtErr ||
    (evmAddress  && (below(ethUsdc) || !!ethUsdcErr || below(ethUsdt) || !!ethUsdtErr || below(bscUsdt) || !!bscUsdtErr)) ||
    (tronAddress && (below(tronUsdt) || !!tronUsdtErr)) ||
    (solGas !== null && solGas < GAS_T.sol) || !!solGasErr ||
    (evmAddress  && ((ethGas !== null && ethGas < GAS_T.eth) || !!ethGasErr || (bscGas !== null && bscGas < GAS_T.bnb) || !!bscGasErr)) ||
    (tronAddress && ((tronGas !== null && tronGas < GAS_T.trx) || !!tronGasErr));

  function toRow(name: string, v: number | null, e: string | undefined, addr: string, thresh = T): LarkTableRow | null {
    if (e)          return { name, value: '—', ok: false, address: addr, errorText: e };
    if (v === null) return null;
    return { name, value: v.toFixed(2), ok: v >= thresh, address: addr };
  }

  const rows = [
    toRow('SOL USDC',        solUsdc,     solUsdcErr,     solAddress),
    toRow('SOL USDT',        solUsdt,     solUsdtErr,     solAddress),
    evmAddress  ? toRow('ETH USDC', ethUsdc,  ethUsdcErr,  evmAddress)  : null,
    evmAddress  ? toRow('ETH USDT', ethUsdt,  ethUsdtErr,  evmAddress)  : null,
    evmAddress  ? toRow('BSC USDT', bscUsdt,  bscUsdtErr,  evmAddress)  : null,
    tronAddress ? toRow('TRX USDT', tronUsdt, tronUsdtErr, tronAddress) : null,
    // 原生 gas（签名/广播归集出账用，Safeheron 托管地址一般不需要，此处按 Privy/私钥签名地址考虑）
    toRow('SOL gas', solGas, solGasErr, solAddress, GAS_T.sol),
    evmAddress  ? toRow('ETH gas', ethGas,  ethGasErr,  evmAddress,  GAS_T.eth) : null,
    evmAddress  ? toRow('BSC gas', bscGas,  bscGasErr,  evmAddress,  GAS_T.bnb) : null,
    tronAddress ? toRow('TRX gas', tronGas, tronGasErr, tronAddress, GAS_T.trx) : null,
  ].filter((r): r is LarkTableRow => r !== null);

  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const header    = hasAlert ? '🚨 Mullet Collection 余额告警' : '💰 Mullet Collection 余额巡检';
  const footer    = hasAlert ? '⚠️ Mullet Collection 余额不足，请及时处理！' : '';

  console.log(`[LbLdMonitor] hasAlert=${hasAlert}`);

  await sendLarkTable(
    header,
    timestamp,
    rows,
    footer,
    resolveTestMonitoringWebhook(env, env.LBLD_LARK_WEBHOOK_URL),
  );
}

// ── Safeheron 出金热钱包（L1/L2）USDC 余额监控 ────────────────────────────────
// 出金时 Worker 按 Java 分级路由从对应热钱包扣 USDC 付给用户（见 privy-routes.ts Safeheron 分支）：
//   L1  SAFEHERON_HOT_WALLET_ADDRESS{,_ETH,_BSC,_TRON}          单笔 < 阈值自动放行
//   L2  SAFEHERON_HOT_WALLET_ADDRESS_{SOL,ETH,BSC,TRON}_L2      单笔 >= 阈值人工审批
// 这些热钱包被出金逐步抽干后，Safeheron 返回 9026 Insufficient amount，
// Java 侧 TradeSolanaSyncCron 无上限每 5 分钟重试，出金永久卡住。
// 此处定时巡检各链 L1/L2 出金热钱包的 USDC 余额，低于阈值时 Lark 告警提示补仓。

/** 出金热钱包稳定币告警阈值（USDC/USDT），可用 env.WITHDRAW_HOT_WALLET_MIN_USDC 覆盖 */
const WITHDRAW_HOT_WALLET_MIN_USDC_DEFAULT = 200;

/** 出金热钱包原生 gas 告警阈值（广播交易需付 gas，不足则出金无法上链） */
const WITHDRAW_HOT_GAS_THRESHOLDS = { sol: 0.05, eth: 0.02, bnb: 0.02, trx: 100 } as const;

export async function checkWithdrawalHotWalletBalances(env: Env): Promise<void> {
  const e = env as any;
  const stableMin = parseFloat(e.WITHDRAW_HOT_WALLET_MIN_USDC ?? '') || WITHDRAW_HOT_WALLET_MIN_USDC_DEFAULT;
  // L2（大额人工审批钱包）稳定币阈值可单独覆盖，默认与 L1 相同
  const stableMinL2 = parseFloat(e.WITHDRAW_HOT_WALLET_MIN_USDC_L2 ?? '') || stableMin;

  const solRpcUrl = env.ANKR_API_KEY ? `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}` : 'https://api.mainnet-beta.solana.com';
  const ethRpcUrl = env.ETHEREUM_RPC_URL ?? (env.ANKR_API_KEY ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}` : 'https://rpc.ankr.com/eth');
  const bscRpcUrl = env.BSC_MAINNET_RPC_URL ?? (env.ANKR_API_KEY ? `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY}` : 'https://rpc.ankr.com/bsc');

  // 出金热钱包地址（出金扣款来源，与 privy-routes Safeheron 分支取同一组 env）
  // L1：单笔 < 阈值自动放行；L2：单笔 >= 阈值走人工审批（Mullet Withdrawal L2）
  type TierAddrs = { sol?: string; eth?: string; bsc?: string; tron?: string; stableMin: number };
  const tiers: Record<'L1' | 'L2', TierAddrs> = {
    L1: {
      sol:  e.SAFEHERON_HOT_WALLET_ADDRESS,
      eth:  e.SAFEHERON_HOT_WALLET_ADDRESS_ETH,
      bsc:  e.SAFEHERON_HOT_WALLET_ADDRESS_BSC,
      tron: e.SAFEHERON_HOT_WALLET_ADDRESS_TRON,
      stableMin,
    },
    L2: {
      sol:  e.SAFEHERON_HOT_WALLET_ADDRESS_SOL_L2,
      eth:  e.SAFEHERON_HOT_WALLET_ADDRESS_ETH_L2,
      bsc:  e.SAFEHERON_HOT_WALLET_ADDRESS_BSC_L2,
      tron: e.SAFEHERON_HOT_WALLET_ADDRESS_TRON_L2,
      stableMin: stableMinL2,
    },
  };

  // 每条出金热钱包同时巡检：稳定币（出金本金）+ 原生 gas（广播手续费）
  // - SOL/ETH/BSC：USDC + USDT；TRON：仅 USDT（TRC-20 为主）
  // - gas：SOL / ETH / BNB / TRX，余额单位与阈值各异，逐项携带
  type Item = { tier: string; chain: string; label: string; unit: string; addr: string; threshold: number; query: () => Promise<number> };
  const items: Item[] = [];
  for (const [tier, t] of Object.entries(tiers)) {
    const { sol: solAddr, eth: ethAddr, bsc: bscAddr, tron: tronAddr } = t;
    if (solAddr) {
      items.push({ tier, chain: 'SOL', label: 'USDC', unit: 'USDC', addr: solAddr, threshold: t.stableMin, query: () => getSplTokenBalance(solRpcUrl, solAddr, USDC_MINT_ADDRESS) });
      items.push({ tier, chain: 'SOL', label: 'USDT', unit: 'USDT', addr: solAddr, threshold: t.stableMin, query: () => getSplTokenBalance(solRpcUrl, solAddr, USDT_MINT_ADDRESS) });
      items.push({ tier, chain: 'SOL', label: 'gas',  unit: 'SOL',  addr: solAddr, threshold: WITHDRAW_HOT_GAS_THRESHOLDS.sol, query: () => getSolBalance(solAddr, env).then(Number) });
    }
    if (ethAddr) {
      items.push({ tier, chain: 'ETH', label: 'USDC', unit: 'USDC', addr: ethAddr, threshold: t.stableMin, query: () => getEvmErc20Balance(ethRpcUrl, ETH_USDC_CONTRACT, ethAddr, 6) });
      items.push({ tier, chain: 'ETH', label: 'USDT', unit: 'USDT', addr: ethAddr, threshold: t.stableMin, query: () => getEvmErc20Balance(ethRpcUrl, ETH_USDT_CONTRACT, ethAddr, 6) });
      items.push({ tier, chain: 'ETH', label: 'gas',  unit: 'ETH',  addr: ethAddr, threshold: WITHDRAW_HOT_GAS_THRESHOLDS.eth, query: () => getEvmBalance(ethAddr, ethRpcUrl).then(Number) });
    }
    if (bscAddr) {
      items.push({ tier, chain: 'BSC', label: 'USDC', unit: 'USDC', addr: bscAddr, threshold: t.stableMin, query: () => getEvmErc20Balance(bscRpcUrl, BSC_USDC_CONTRACT, bscAddr, 18) });
      items.push({ tier, chain: 'BSC', label: 'USDT', unit: 'USDT', addr: bscAddr, threshold: t.stableMin, query: () => getEvmErc20Balance(bscRpcUrl, BSC_USDT_CONTRACT, bscAddr, 18) });
      items.push({ tier, chain: 'BSC', label: 'gas',  unit: 'BNB',  addr: bscAddr, threshold: WITHDRAW_HOT_GAS_THRESHOLDS.bnb, query: () => getEvmBalance(bscAddr, bscRpcUrl).then(Number) });
    }
    if (tronAddr) {
      items.push({ tier, chain: 'TRON', label: 'USDT', unit: 'USDT', addr: tronAddr, threshold: t.stableMin, query: () => getTronTrc20Balance(tronAddr, TRON_USDT_CONTRACT, 6, env) });
      items.push({ tier, chain: 'TRON', label: 'gas',  unit: 'TRX',  addr: tronAddr, threshold: WITHDRAW_HOT_GAS_THRESHOLDS.trx, query: () => getTrxBalance(tronAddr, env).then(Number) });
    }
  }

  if (items.length === 0) {
    console.warn('[WithdrawHotMonitor] 未配置任何 L1/L2 出金热钱包地址，跳过');
    return;
  }

  const settled = await Promise.allSettled(items.map((it) => it.query()));
  const results = items.map((it, i) => {
    const s = settled[i]!;
    const dedupId = `${it.tier}:${it.chain}:${it.label}`;
    if (s.status === 'fulfilled') {
      return { tier: it.tier, chain: it.chain, label: it.label, unit: it.unit, addr: it.addr, threshold: it.threshold, dedupId, balance: s.value as number | null, below: s.value < it.threshold, error: undefined as string | undefined };
    }
    return { tier: it.tier, chain: it.chain, label: it.label, unit: it.unit, addr: it.addr, threshold: it.threshold, dedupId, balance: null as number | null, below: false, error: String((s as PromiseRejectedResult).reason) };
  });

  const hasAlert = results.some((r) => r.below || r.error);
  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const dec = (unit: string) => (unit === 'USDC' || unit === 'USDT' || unit === 'TRX') ? 2 : 4;
  const rows: LarkTableRow[] = results.map((r) => ({
    name: `${r.tier} ${r.chain} ${r.label}`,
    value: r.error ? '—' : `${(r.balance ?? 0).toFixed(dec(r.unit))} ${r.unit}`,
    ok: !r.below && !r.error,
    address: r.addr,
    errorText: r.error,
  }));
  const header = hasAlert ? '🚨 出金热钱包(L1/L2) 余额告警' : '💰 出金热钱包(L1/L2) 余额巡检';
  const footer = hasAlert
    ? '⚠️ 稳定币不足→Safeheron 拒单(9026)；gas 不足→交易无法广播，两者都会让出金无限重试卡住，请尽快补仓。'
    : '';

  console.log(`[WithdrawHotMonitor] hasAlert=${hasAlert}`);

  // 独立 webhook、独立频道：不做 4h/6h 节流，跟 cron 频率（每 10 分钟）保持一致，每次都发。
  await sendLarkTable(
    header,
    timestamp,
    rows,
    footer,
    resolveTestMonitoringWebhook(env, env.WITHDRAW_HOT_LARK_WEBHOOK_URL),
  );
}

/**
 * 平台钱包健康度监控（§6.1）：检查 USDC 热钱包余额是否低于 healthCapacity 预警阈值，
 * 低于则 Lark 告警，提示人工从冷钱包审批补仓（/admin/platform-wallets/cold-to-hot）。
 */
export async function checkPlatformWalletHealth(env: Env): Promise<void> {
  if (!env.D1_SAFEHERON_DATABASE) return;
  try {
    const { listPlatformWallets } = await import('../services/platform-wallet');
    const { createWalletService } = await import('../services/safeheron/wallet.service');
    const wallets = await listPlatformWallets(env);
    const hot = wallets.find((w) => w.type === 'withdraw_hot');
    if (!hot || !hot.healthCapacity || !hot.safeheronWalletId || !hot.coinKey) return;

    const svc = createWalletService(env);
    let balance = parseFloat(hot.balance || '0');
    try {
      const bal = await svc.getBalance(hot.safeheronWalletId, hot.coinKey);
      if (bal) balance = parseFloat(bal.availableBalance);
    } catch { /* 用 DB 余额兜底 */ }

    const threshold = parseFloat(hot.healthCapacity);
    if (!isNaN(threshold) && threshold > 0 && balance < threshold) {
      const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
      await sendLarkTable(
        '🚨 平台钱包健康度预警',
        timestamp,
        [{ name: '出金热钱包', value: `${balance} / 阈值 ${threshold}`, ok: false, address: hot.address }],
        '请人工从冷钱包审批补仓：POST /admin/platform-wallets/cold-to-hot',
        env.LARK_WEBHOOK_URL,
      );
    }
  } catch (err) {
    console.error('[PlatformWalletHealth] check failed:', err);
  }
}

// ── TronSave 能量租赁预付余额监控 ──────────────────────────────────────────────
// TronSave 是预付费：租能量从内部余额扣（约 4.4 TRX/笔）。余额耗尽则 TRC-20 归集/桥接
// 因无能量而失败。低于阈值时 Lark 告警，提示往 depositAddress 充 TRX。

const TRONSAVE_MIN_TRX_DEFAULT = 50; // 约 11 笔租约缓冲

export async function checkTronSaveBalance(env: Env): Promise<void> {
  const apiKey = (env as any).TRONSAVE_API_KEY;
  if (!apiKey) return; // 未接入则跳过

  const minTrx = parseFloat((env as any).TRONSAVE_MIN_TRX ?? '') || TRONSAVE_MIN_TRX_DEFAULT;

  let balanceTrx: number;
  let depositAddress = '';
  try {
    const account = await getTronSaveAccountBalance(env);
    if (!account) return;
    balanceTrx = account.balanceTrx;
    depositAddress = account.depositAddress;
  } catch (err) {
    console.error('[TronSaveMonitor] balance query failed:', err);
    return; // 查询失败不告警，仅日志（避免误报）
  }

  console.log(`[TronSaveMonitor] TronSave 内部余额: ${balanceTrx.toFixed(2)} TRX (阈值 ${minTrx})`);
  if (balanceTrx >= minTrx) return;

  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  await sendLarkTable(
    '🚨 TronSave 能量预付余额告警',
    timestamp,
    [{ name: 'TronSave 余额', value: `${balanceTrx.toFixed(2)} TRX`, ok: false, address: depositAddress || undefined }],
    '⚡ TRON 能量租赁预付余额不足，请尽快充值，否则 TRC-20 归集/桥接将因缺能量失败！',
    env.LARK_WEBHOOK_URL,
  );
}

// ── CatFee 能量租赁预付余额监控（主用供应商，见 services/energy-rental.ts）──────────
// CatFee 同为预付费模型：/v1/account 返回当前余额(SUN)。低于阈值告警，提示往
// recharge_address 充 TRX。CatFee 余额耗尽时 rentEnergyWithFallback 会自动降级
// TronSave，本监控仅用于提前发现问题，避免长期悄悄跑在备用供应商上。

const CATFEE_MIN_TRX_DEFAULT = 20;

export async function checkCatFeeBalance(env: Env): Promise<void> {
  if (!(env as any).CATFEE_API_KEY || !(env as any).CATFEE_API_SECRET) return; // 未接入则跳过

  const minTrx = parseFloat((env as any).CATFEE_MIN_TRX ?? '') || CATFEE_MIN_TRX_DEFAULT;

  let account: { balanceTrx: number; rechargeAddress: string } | null;
  try {
    const { getAccountBalance } = await import('../services/catfee-energy-rental');
    account = await getAccountBalance(env);
  } catch (err) {
    console.error('[CatFeeMonitor] balance query failed:', err);
    return; // 查询失败不告警，仅日志（避免误报）
  }
  if (!account) return;

  console.log(`[CatFeeMonitor] CatFee 内部余额: ${account.balanceTrx.toFixed(2)} TRX (阈值 ${minTrx})`);
  if (account.balanceTrx >= minTrx) return;

  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  await sendLarkTable(
    '🚨 CatFee 能量预付余额告警',
    timestamp,
    [{ name: 'CatFee 余额', value: `${account.balanceTrx.toFixed(2)} TRX`, ok: false, address: account.rechargeAddress || undefined }],
    '⚡ CatFee（主用能量供应商）预付余额不足，请尽快充值；当前已自动降级 TronSave，请勿长期依赖备用供应商！',
    env.LARK_WEBHOOK_URL,
  );
}

// ── Safeheron Gas Service 余额监控（USDT 预付账户）────────────────────────────
// Safeheron Gas Service 是 Safeheron 平台级的 USDT 预付账户（Ethereum/TRON 的 Gas 代付）。
// 方案定位为「能量租赁的备用通道」：能量租赁（CatFee/TronSave）不可用时降级到它。
// 余额耗尽会导致备用通道失效，故需监控。低于阈值 Lark 告警。
// 查询走 Safeheron 主账户 client 的 /v1/gas/balance（见 aml.service.ts getGasBalance）。

const SAFEHERON_GAS_SERVICE_MIN_USD_DEFAULT = 50; // 默认阈值（USDT），约 10+ 笔 TRON 备用 Gas

export async function checkSafeheronGasServiceBalance(env: Env): Promise<void> {
  // 未配置主账户凭证则跳过（无法查询）
  if (!env.SAFEHERON_API_KEY || !env.SAFEHERON_RSA_PRIVATE_KEY || !env.SAFEHERON_PLATFORM_PUBLIC_KEY) {
    return;
  }
  const minUsd = parseFloat((env as any).SAFEHERON_GAS_SERVICE_MIN_USD ?? '') || SAFEHERON_GAS_SERVICE_MIN_USD_DEFAULT;

  let balances: Array<{ symbol: string; amount: string }>;
  try {
    const { createAmlService } = await import('../services/safeheron/aml.service');
    balances = await createAmlService(env).getGasBalance();
  } catch (err) {
    console.error('[SafeheronGasServiceMonitor] balance query failed:', err);
    return; // 查询失败不告警，仅日志（避免误报）
  }
  if (!balances || balances.length === 0) return;

  // Gas Service 余额按币种返回（symbol + amount），通常为 USDT
  const rows: LarkTableRow[] = balances.map((b) => {
    const amount = parseFloat(b.amount) || 0;
    return {
      name: `Safeheron Gas Service ${b.symbol}`,
      value: `${amount.toFixed(2)} ${b.symbol}`,
      ok: amount >= minUsd,
    };
  });
  const hasAlert = rows.some((r) => !r.ok);
  console.log(`[SafeheronGasServiceMonitor] Gas Service 余额: ${balances.map((b) => `${b.symbol}=${b.amount}`).join(', ')} (阈值 ${minUsd} USD)`);
  if (!hasAlert) return;

  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  await sendLarkTable(
    '🚨 Safeheron Gas Service 余额告警',
    timestamp,
    rows,
    '⚡ Safeheron Gas Service（USDT 预付）是能量租赁的备用通道，余额不足时备用通道失效，请尽快充值！',
    env.LARK_WEBHOOK_URL,
  );
}

// ── MUSD 五大平台钱包余额监控（doc/MUSD四钱包-资金流与对接.md）────────────────
// musd_manager：入金 1:1 发放 MUSD / 出金回收；musd_ld：成交盈亏/手续费/库存费结算；
// musd_agent：代理返佣专项；musd_activity：活动奖励/赠金专项；musd_treasury：总储存库
// Treasury 可经 services/musd-treasury-topup.ts 按可配置阈值自动调拨给前四个账户。
// 均为独立 Safeheron 托管账户，余额耗尽会导致对应业务直接报错。

interface MusdWalletSpec {
  label: string;
  address: string;
  /** 初始备付金（doc 记录值），阈值按此的 20% 估算 */
  initialReserve: number;
}

export const MUSD_WALLETS: MusdWalletSpec[] = [
  { label: 'musd_manager（入金发放/出金回收）', address: 'Hp88nheGLTxULHGziVPxN7T2wD7MpWxCMFVrXSwV5e91', initialReserve: 1000 },
  { label: 'musd_ld（成交结算）',               address: 'F4rSH9ovfSTGMyb34QUze7QbR1wMQYM9MWwfeQPADkeM', initialReserve: 1000 },
  { label: 'musd_agent（代理返佣）',             address: 'HjZKa7tPP8J6iTWeuWV1XBPq8gCcLSJU25XbBGGzHnMU', initialReserve: 500 },
  { label: 'musd_activity（活动/赠金）',         address: '2rm8EywtPEV7hp1ceYh5zQRQ2YR94fAT5ZKjbRAryH7q', initialReserve: 500 },
  { label: 'musd_treasury（MUSD Directory）',     address: 'G3ivnfyvkddJVpEamwBx1BPsZnCyCGCRSgfZoJaQ3oKX', initialReserve: 1000 },
];

/**
 * 平台内部持有地址（非用户）：与 MUSD_WALLETS 一起从"用户钱包余额/持有列表"里排除。
 * 不参与五钱包备付金巡检，仅用于监控口径过滤。
 * - 前四个是 2026-07-17 迁移前老 Safeheron 工作空间的 MUSD 金库（资金尚未迁到新空间）
 * - C51jNvn7 是旧 Treasury 大额存储地址，已不作为自动调拨 source
 */
export const MUSD_INTERNAL_ADDRESSES: string[] = [
  'SAaD16fti2HyNj4M7rAkzWyw2jJmCLKxyUsgRo6Tkck',  // 老工作空间 MUSD Management
  '52qD88kH84yqGtWeZcn4bSVZKfJVinevwpPXpE3uCM9i', // 老工作空间 MUSD Settlement
  '9SkJZ8dDaarerjPEn6WibD6SckSZjV25KzRvvF5DH2uY', // 老工作空间 MUSD Agent
  'GyZgpqGGvudXnqsctbHz58UgWFT5c7Z8oMCjtvQC9Wzr', // 老工作空间 MUSD Activities
  'C51jNvn7Cv2EH924S7fKLcW5ECsTEZn1Kt9F9MtGgLWX', // 旧 Treasury 大额存储地址
];

// 4 个核心 MUSD 钱包类型 → D1 platform_wallets.type，地址按环境各自落库（test/prod 是不同的
// Safeheron 工作空间/账户，不能像以前那样写死 prod 地址）。musd_treasury 不是 §3 六大平台钱包
// 之一，不落库 platform_wallets；其 accountKey 仅从 Worker secret 注入，见下方单独处理。
const MUSD_CORE_TYPES: { type: string; label: string; initialReserve: number }[] = [
  { type: PlatformWalletType.MUSD_MANAGER, label: 'musd_manager（入金发放/出金回收）', initialReserve: 1000 },
  { type: PlatformWalletType.MUSD_LD, label: 'musd_ld（成交结算）', initialReserve: 1000 },
  { type: PlatformWalletType.MUSD_AGENT, label: 'musd_agent（代理返佣）', initialReserve: 500 },
  { type: PlatformWalletType.MUSD_ACTIVITY, label: 'musd_activity（活动/赠金）', initialReserve: 500 },
];

export interface MusdWalletMonitorResult {
  label: string;
  address: string;
  musdBalance: number | null;
  musdThreshold: number;
  musdError?: string;
  solBalance: number | null;
  solThreshold: number;
  solError?: string;
}

export function buildMusdWalletMonitorRows(results: MusdWalletMonitorResult[]): LarkTableRow[] {
  return results.flatMap((result) => [
    {
      name: `${result.label} MUSD`,
      value: result.musdError ? '—' : `${(result.musdBalance ?? 0).toFixed(2)} MUSD`,
      ok: !result.musdError && result.musdBalance !== null && result.musdBalance >= result.musdThreshold,
      address: result.address,
      errorText: result.musdError,
    },
    {
      name: `${result.label} gas`,
      value: result.solError ? '—' : `${(result.solBalance ?? 0).toFixed(4)} SOL`,
      ok: !result.solError && result.solBalance !== null && result.solBalance >= result.solThreshold,
      address: result.address,
      errorText: result.solError,
    },
  ]);
}

export async function checkMusdWalletBalances(env: Env): Promise<void> {
  const solRpcUrl = env.ANKR_API_KEY
    ? `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`
    : 'https://api.mainnet-beta.solana.com';

  // 按当前环境从 D1 platform_wallets 查真实地址（不同环境是不同 Safeheron 工作空间/账户，
  // 不能再用写死的 prod 地址）。某个类型在该环境未落库（address 为空）时该行标记为 error，
  // 不参与余额查询，但仍在报表里提示出来，避免"某个平台钱包压根没配置"被静默漏掉。
  const topupRules = await loadMusdTreasuryTopupRules(env);
  const thresholdByType = new Map(topupRules.map((rule) => [rule.walletType, Number(rule.threshold)]));
  const coreWallets = await Promise.all(
    MUSD_CORE_TYPES.map(async (spec) => {
      const row = await getPlatformWallet(env, spec.type as any).catch(() => null);
      const configuredThreshold = thresholdByType.get(spec.type as any);
      return {
        label: spec.label,
        address: row?.address ?? null,
        initialReserve: spec.initialReserve,
        musdThreshold: Number.isFinite(configuredThreshold) && (configuredThreshold ?? 0) > 0
          ? configuredThreshold!
          : spec.initialReserve * 0.2,
      };
    }),
  );

  // Treasury 总储存库：不属于 §3 六大平台钱包，D1 不落库，仅生产配置了专属地址
  // （MUSD_TREASURY_WALLET_ADDRESS，见 wrangler.toml 顶层 [vars]）；test/dev 未配置则跳过该行，
  // 不再借用任何生产地址兜底（避免测试环境巡检出跟本环境无关的生产金库）。
  const wallets: { label: string; address: string | null; initialReserve: number; musdThreshold: number }[] = [...coreWallets];
  if (env.MUSD_TREASURY_WALLET_ADDRESS) {
    wallets.push({ label: 'musd_treasury（MUSD Directory）', address: env.MUSD_TREASURY_WALLET_ADDRESS, initialReserve: 1000, musdThreshold: 200 });
  }

  const configuredGasThreshold = Number((env as any).MUSD_WALLET_SOL_GAS_MIN ?? '0.01');
  const solGasThreshold = Number.isFinite(configuredGasThreshold) && configuredGasThreshold > 0
    ? configuredGasThreshold
    : 0.01;

  const settled = await Promise.allSettled(wallets.flatMap((wallet) => {
    if (!wallet.address) {
      const missing = () => Promise.reject(new Error('该环境未配置此平台钱包地址（platform_wallets 未落库）'));
      return [missing(), missing()];
    }
    return [
      getSplTokenBalance(solRpcUrl, wallet.address, MUSD_MINT_ADDRESS),
      getSolBalance(wallet.address, env).then(Number),
    ];
  }));

  const results: MusdWalletMonitorResult[] = wallets.map((wallet, index) => {
    const musd = settled[index * 2]!;
    const sol = settled[index * 2 + 1]!;
    return {
      label: wallet.label,
      address: wallet.address ?? '—',
      musdBalance: musd.status === 'fulfilled' ? Number(musd.value) : null,
      musdThreshold: wallet.musdThreshold,
      musdError: musd.status === 'rejected' ? String(musd.reason) : undefined,
      solBalance: sol.status === 'fulfilled' ? Number(sol.value) : null,
      solThreshold: solGasThreshold,
      solError: sol.status === 'rejected' ? String(sol.reason) : undefined,
    };
  });

  const rows = buildMusdWalletMonitorRows(results);
  const hasAlert = rows.some((row) => !row.ok);
  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  const header = hasAlert ? '🚨 MUSD 钱包余额与 Gas 告警' : '💰 MUSD 钱包余额与 Gas 巡检';
  const footer = hasAlert
    ? `⚠️ MUSD 低于可配置备付金阈值或 SOL gas 低于 ${solGasThreshold}；已开启的目标钱包会由 Treasury 自动调拨。`
    : `SOL gas 告警阈值：${solGasThreshold} SOL`;

  console.log(`[MusdWalletMonitor] hasAlert=${hasAlert}`);

  // 独立 webhook、独立频道：不做 4h/6h 节流，跟 cron 频率（每 10 分钟）保持一致，每次都发。
  await sendLarkTable(header, timestamp, rows, footer, env.MUSD_WALLET_LARK_WEBHOOK_URL);
}
