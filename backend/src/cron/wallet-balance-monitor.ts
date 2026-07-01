/**
 * Faucet Wallet Balance Monitor
 *
 * 定时检查以下 faucet 钱包余额，低于阈值时通过 Lark webhook 告警。
 *
 * 监控地址：
 *   ETH  : 0x1871eaaa7c53194bde15d2948867e86143c8c820
 *   BNB  : 0x1871eaaa7c53194bde15d2948867e86143c8c820  (同一 EVM 地址)
 *   TRX  : TSwg6oaee7r9AK8fE5L7zvNSf8nzZVuBJj
 *   SOL  : 9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y
 */

import type { Env } from '../index';
import { D1KVAdapter } from '../services/d1-kv-adapter';

// ── 配置 ────────────────────────────────────────────────────────────────────

/** Faucet gas 余额告警 webhook */
const LARK_WEBHOOK_URL =
  'https://open.larksuite.com/open-apis/bot/v2/hook/5bb8d4c7-a0f3-4d9c-8c1e-caab1783febc';

/** LB/LD 池余额告警 webhook */
const LBLD_LARK_WEBHOOK_URL =
  'https://open.larksuite.com/open-apis/bot/v2/hook/4011495a-600b-49bd-aec2-b6fe377990e3';

/** 出金热钱包(L1) 余额告警 webhook（独立于 LB/LD 归集池告警，单独报告） */
const WITHDRAW_HOT_LARK_WEBHOOK_URL =
  'https://open.larksuite.com/open-apis/bot/v2/hook/3e3ef154-fba1-4e9d-8695-1c813e91ab32';

/** MUSD 四大平台钱包余额告警 webhook（独立报告，见 doc/MUSD四钱包-资金流与对接.md） */
const MUSD_WALLET_LARK_WEBHOOK_URL =
  'https://open.larksuite.com/open-apis/bot/v2/hook/1643663e-8491-4627-87da-eea99270b3fa';

/** 要监控的钱包地址 */
const MONITOR_ADDRESSES = {
  eth: '0x1871eaaa7c53194bde15d2948867e86143c8c820',
  bnb: '0x1871eaaa7c53194bde15d2948867e86143c8c820',
  trx: 'TSwg6oaee7r9AK8fE5L7zvNSf8nzZVuBJj',
  sol: '9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y',
} as const;

/** 告警阈值（低于此值时发送告警） */
const ALERT_THRESHOLDS = {
  eth: 0.1,  // 0.1 ETH
  bnb: 0.1,  // 0.1 BNB
  trx: 500,   // 500 TRX
  sol: 0.5,   // 0.5 SOL
} as const;

/** 告警去重间隔（秒）—— 同一链在此时间内只打一次告警 */
const ALERT_DEDUP_TTL = 6 * 3600; // 6 小时

// ── 余额查询 ─────────────────────────────────────────────────────────────────

async function getEvmBalance(address: string, rpcUrl: string): Promise<string> {
  const { ethers } = await import('ethers');
  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const balanceWei = await provider.getBalance(address);
  return ethers.formatEther(balanceWei);
}

async function getTrxBalance(address: string, env: Env): Promise<string> {
  const { TronWeb } = await import('tronweb');
  const fullHost = env.ANKR_API_KEY
    ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`
    : 'https://api.trongrid.io';
  // TronWeb constructor requires a privateKey for signing; pass dummy for read-only
  const tronWeb = new TronWeb({ fullHost, privateKey: 'a'.repeat(64) });
  const balanceSun: number = await tronWeb.trx.getBalance(address);
  return (balanceSun / 1_000_000).toFixed(2);
}

async function getSolBalance(address: string, env: Env): Promise<string> {
  const { Connection, PublicKey } = await import('@solana/web3.js');
  const rpcUrl = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;
  const connection = new Connection(rpcUrl);
  const lamports = await connection.getBalance(new PublicKey(address));
  return (lamports / 1e9).toFixed(4);
}

// ── Lark 通知 ─────────────────────────────────────────────────────────────────

interface LarkTableRow {
  name: string;
  value: string;
  ok: boolean;
  /** 仅告警/异常行展示（正常行省略，减少刷屏） */
  address?: string;
  errorText?: string;
}

/**
 * 发送 Lark 交互卡片，正文用 lark_md 表格代替一行行文本 —— 比纯文本紧凑、好读。
 * 正常行只显示"名称/数值/✅"；告警或查询失败的行额外换行标出地址/错误原因。
 */
async function sendLarkTable(
  headerText: string,
  timestamp: string,
  rows: LarkTableRow[],
  footer: string,
  webhookUrl: string,
): Promise<void> {
  const hasAlert = rows.some((r) => !r.ok);

  const tableLines = [
    '| 项目 | 数值 | 状态 |',
    '| --- | --- | --- |',
    ...rows.map((r) => {
      const status = r.errorText ? '❌' : r.ok ? '✅' : '🚨';
      const value = r.errorText ? `查询失败` : r.value;
      return `| ${r.name} | ${value} | ${status} |`;
    }),
  ];

  const detailLines = rows
    .filter((r) => !r.ok)
    .map((r) => r.errorText
      ? `❌ ${r.name}：${r.errorText}${r.address ? `\n地址: ${r.address}` : ''}`
      : `🚨 ${r.name} 地址: ${r.address ?? '—'}`);

  const md = [
    `**${timestamp}**`,
    '',
    ...tableLines,
    ...(detailLines.length ? ['', ...detailLines] : []),
    footer ? `\n${footer}` : '',
  ].filter((l) => l !== undefined).join('\n');

  console.log(`[LarkTable] ${headerText}\n${md}`);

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
    toChainResult('TRX', MONITOR_ADDRESSES.trx, 'TRX', ALERT_THRESHOLDS.trx, trxResult),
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
  const footer = hasAlert
    ? '⛽ Gas 快没了，钱包在哭泣 😭 请速速充值，拯救用户于水深火热之中 🚒💨'
    : '';

  const sendNow = () => sendLarkTable(header, timestamp, rows, footer, LARK_WEBHOOK_URL);

  // WALLET_MONITOR_DEDUP=false 时跳过所有去重直接发送
  const dedupEnabled = env.WALLET_MONITOR_DEDUP !== 'false';

  if (!dedupEnabled) {
    await sendNow();
    return;
  }

  if (!env.D1_SAFEHERON_DATABASE) {
    await sendNow();
    return;
  }

  const kv = new D1KVAdapter(env.D1_SAFEHERON_DATABASE);

  if (hasAlert) {
    // 告警：每条链单独去重，6 小时内不重复发
    const alertChains = results
      .filter((r) => r.below || r.error)
      .map((r) => r.chain);

    const newAlerts: string[] = [];
    for (const chain of alertChains) {
      const dedupKey = `wallet-monitor:alert:${chain}`;
      const already = await kv.get(dedupKey);
      if (!already) {
        await kv.put(dedupKey, '1', { expirationTtl: ALERT_DEDUP_TTL });
        newAlerts.push(chain);
      }
    }

    if (newAlerts.length > 0) {
      await sendNow();
    } else {
      console.log('[WalletMonitor] Alert deduped, skipping Lark notification.');
    }
  } else {
    // 正常巡检：每 4 小时发一次摘要
    const summaryKey = 'wallet-monitor:summary';
    const lastSent = await kv.get(summaryKey);
    if (!lastSent) {
      await kv.put(summaryKey, '1', { expirationTtl: 4 * 3600 });
      await sendNow();
    }
  }
}

/**
 * 清除所有告警去重 KV key，下次 cron 会立即重新发送 Lark 通知。
 * 供 API endpoint 调用。
 */
export async function resetWalletMonitorDedup(env: Env): Promise<{ cleared: string[] }> {
  if (!env.D1_SAFEHERON_DATABASE) return { cleared: [] };
  const kv = new D1KVAdapter(env.D1_SAFEHERON_DATABASE);
  const chains = ['ETH', 'BNB', 'TRX', 'SOL'];
  const cleared: string[] = [];
  for (const chain of chains) {
    await kv.delete(`wallet-monitor:alert:${chain}`);
    cleared.push(`wallet-monitor:alert:${chain}`);
  }
  await kv.delete('wallet-monitor:summary');
  cleared.push('wallet-monitor:summary');
  return { cleared };
}

// ── LB/LD 池 MUSD & USDC 余额监控 ────────────────────────────────────────────

const MUSD_MINT_ADDRESS = 'MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd';
const USDC_MINT_ADDRESS = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT_MINT_ADDRESS = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'; // SPL USDT (6 decimals)

/** MUSD 托管钱包地址（与 USDC 池地址不同，可用 env.MUSD_WALLET_ADDRESS 覆盖） */
const MUSD_WALLET_ADDRESS_DEFAULT = '9GCWYdcSMwzLkB4b2ppVbEiMihE7vYP9y9t7DhpeSz3Y';

/** 旧 LB/LD Privy 钱包 MUSD 地址（额外监控） */
const MUSD_OLD_LBLD_ADDRESS = 'CB2TLpJBT27b1m1eKFm7ugRNHkx8WmEUa2kyjg8rZw7U';

/** 告警阈值 */
const LBLD_THRESHOLDS = {
  usdc: 1000,   // 1,000 USDC
  musd: 1000,   // 1,000 MUSD
};

/** 巡检摘要发送间隔：4 小时 */
const LBLD_SUMMARY_TTL = 4 * 3600;

/** ERC-20 balanceOf via eth_call */
async function getEvmErc20Balance(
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

/** TRC-20 balanceOf via TronGrid triggerConstantContract */
async function getTronTrc20Balance(
  walletAddress: string,
  tokenAddress: string,
  decimals: number,
  env: Env,
): Promise<number> {
  const abiParam = tronBase58ToAbiHex(walletAddress);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (env.TRONGRID_API_KEY) headers['TRON-PRO-API-KEY'] = env.TRONGRID_API_KEY;
  const resp = await fetch('https://api.trongrid.io/wallet/triggerconstantcontract', {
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
  if (!resp.ok) throw new Error(`TronGrid HTTP ${resp.status}`);
  const data = await resp.json() as any;
  const hexResult = data?.constant_result?.[0];
  if (!hexResult || hexResult.length !== 64) throw new Error(`Unexpected result: ${hexResult}`);
  return Number(BigInt('0x' + hexResult)) / Math.pow(10, decimals);
}

async function getSplTokenBalance(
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
  const musdAddress = env.MUSD_WALLET_ADDRESS || MUSD_WALLET_ADDRESS_DEFAULT;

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
    solUsdcRes, solUsdtRes, musdRes, musdOldLbLdRes, ethUsdcRes, ethUsdtRes, bscUsdtRes, tronUsdtRes,
    solGasRes, ethGasRes, bscGasRes, tronGasRes,
  ] = await Promise.allSettled([
    getSplTokenBalance(solRpcUrl, solAddress,           USDC_MINT_ADDRESS),
    getSplTokenBalance(solRpcUrl, solAddress,           USDT_MINT_ADDRESS),
    getSplTokenBalance(solRpcUrl, musdAddress,          MUSD_MINT_ADDRESS),
    getSplTokenBalance(solRpcUrl, MUSD_OLD_LBLD_ADDRESS, MUSD_MINT_ADDRESS),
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
  const musd         = val(musdRes);
  const musdOldLbLd  = val(musdOldLbLdRes);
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
  const musdErr        = err(musdRes);
  const musdOldLbLdErr = err(musdOldLbLdRes);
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
    (musd !== null && musd < LBLD_THRESHOLDS.musd) || !!musdErr ||
    (musdOldLbLd !== null && musdOldLbLd < LBLD_THRESHOLDS.musd) || !!musdOldLbLdErr ||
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
    toRow('SOL MUSD',        musd,        musdErr,        musdAddress,          LBLD_THRESHOLDS.musd),
    toRow('SOL MUSD (旧LB)', musdOldLbLd, musdOldLbLdErr, MUSD_OLD_LBLD_ADDRESS, LBLD_THRESHOLDS.musd),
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

  if (hasAlert) {
    await sendLarkTable(header, timestamp, rows, footer, LBLD_LARK_WEBHOOK_URL);
  } else if (env.D1_SAFEHERON_DATABASE) {
    const summaryKey = 'lbld-monitor:summary';
    const kv = new D1KVAdapter(env.D1_SAFEHERON_DATABASE);
    const lastSent = await kv.get(summaryKey);
    if (!lastSent) {
      await kv.put(summaryKey, '1', { expirationTtl: LBLD_SUMMARY_TTL });
      await sendLarkTable(header, timestamp, rows, footer, LBLD_LARK_WEBHOOK_URL);
    }
  }
}

/**
 * 清除 LB/LD 监控去重 KV key，下次 cron 立即重发 Lark 通知。
 */
export async function resetLbLdMonitorDedup(env: Env): Promise<{ cleared: string[] }> {
  if (!env.D1_SAFEHERON_DATABASE) return { cleared: [] };
  const kv = new D1KVAdapter(env.D1_SAFEHERON_DATABASE);
  await kv.delete('lbld-monitor:summary');
  return { cleared: ['lbld-monitor:summary'] };
}

/** 旧 LB/LD MUSD 地址，供外部查询用 */
export { MUSD_OLD_LBLD_ADDRESS };

// ── Safeheron 出金热钱包（L1）USDC 余额监控 ──────────────────────────────────
// 出金时 Worker 从 SAFEHERON_HOT_WALLET_ADDRESS{,_ETH,_BSC,_TRON}（L1）扣 USDC 付给用户
// （见 privy-routes.ts Safeheron 分支）。这些热钱包被出金逐步抽干后，Safeheron 返回
// 9026 Insufficient amount，Java 侧 TradeSolanaSyncCron 无上限每 5 分钟重试，出金永久卡住。
// 此处定时巡检各链 L1 出金热钱包的 USDC 余额，低于阈值时 Lark 告警提示补仓。

/** 出金热钱包稳定币告警阈值（USDC/USDT），可用 env.WITHDRAW_HOT_WALLET_MIN_USDC 覆盖 */
const WITHDRAW_HOT_WALLET_MIN_USDC_DEFAULT = 200;

/** 出金热钱包原生 gas 告警阈值（广播交易需付 gas，不足则出金无法上链） */
const WITHDRAW_HOT_GAS_THRESHOLDS = { sol: 0.05, eth: 0.02, bnb: 0.02, trx: 100 } as const;

export async function checkWithdrawalHotWalletBalances(env: Env): Promise<void> {
  const e = env as any;
  const stableMin = parseFloat(e.WITHDRAW_HOT_WALLET_MIN_USDC ?? '') || WITHDRAW_HOT_WALLET_MIN_USDC_DEFAULT;

  const solRpcUrl = env.ANKR_API_KEY ? `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}` : 'https://api.mainnet-beta.solana.com';
  const ethRpcUrl = env.ETHEREUM_RPC_URL ?? (env.ANKR_API_KEY ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}` : 'https://rpc.ankr.com/eth');
  const bscRpcUrl = env.BSC_MAINNET_RPC_URL ?? (env.ANKR_API_KEY ? `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY}` : 'https://rpc.ankr.com/bsc');

  // L1 各链出金热钱包地址（出金扣款来源，与 privy-routes Safeheron 分支取同一组 env）
  const solAddr  = e.SAFEHERON_HOT_WALLET_ADDRESS      as string | undefined;
  const ethAddr  = e.SAFEHERON_HOT_WALLET_ADDRESS_ETH  as string | undefined;
  const bscAddr  = e.SAFEHERON_HOT_WALLET_ADDRESS_BSC  as string | undefined;
  const tronAddr = e.SAFEHERON_HOT_WALLET_ADDRESS_TRON as string | undefined;

  // 每条 L1 出金热钱包同时巡检：稳定币（出金本金）+ 原生 gas（广播手续费）
  // - SOL/ETH/BSC：USDC + USDT；TRON：仅 USDT（TRC-20 为主）
  // - gas：SOL / ETH / BNB / TRX，余额单位与阈值各异，逐项携带
  type Item = { chain: string; label: string; unit: string; addr: string; threshold: number; query: () => Promise<number> };
  const items: Item[] = [];
  if (solAddr) {
    items.push({ chain: 'SOL', label: 'USDC', unit: 'USDC', addr: solAddr, threshold: stableMin, query: () => getSplTokenBalance(solRpcUrl, solAddr, USDC_MINT_ADDRESS) });
    items.push({ chain: 'SOL', label: 'USDT', unit: 'USDT', addr: solAddr, threshold: stableMin, query: () => getSplTokenBalance(solRpcUrl, solAddr, USDT_MINT_ADDRESS) });
    items.push({ chain: 'SOL', label: 'gas',  unit: 'SOL',  addr: solAddr, threshold: WITHDRAW_HOT_GAS_THRESHOLDS.sol, query: () => getSolBalance(solAddr, env).then(Number) });
  }
  if (ethAddr) {
    items.push({ chain: 'ETH', label: 'USDC', unit: 'USDC', addr: ethAddr, threshold: stableMin, query: () => getEvmErc20Balance(ethRpcUrl, ETH_USDC_CONTRACT, ethAddr, 6) });
    items.push({ chain: 'ETH', label: 'USDT', unit: 'USDT', addr: ethAddr, threshold: stableMin, query: () => getEvmErc20Balance(ethRpcUrl, ETH_USDT_CONTRACT, ethAddr, 6) });
    items.push({ chain: 'ETH', label: 'gas',  unit: 'ETH',  addr: ethAddr, threshold: WITHDRAW_HOT_GAS_THRESHOLDS.eth, query: () => getEvmBalance(ethAddr, ethRpcUrl).then(Number) });
  }
  if (bscAddr) {
    items.push({ chain: 'BSC', label: 'USDC', unit: 'USDC', addr: bscAddr, threshold: stableMin, query: () => getEvmErc20Balance(bscRpcUrl, BSC_USDC_CONTRACT, bscAddr, 18) });
    items.push({ chain: 'BSC', label: 'USDT', unit: 'USDT', addr: bscAddr, threshold: stableMin, query: () => getEvmErc20Balance(bscRpcUrl, BSC_USDT_CONTRACT, bscAddr, 18) });
    items.push({ chain: 'BSC', label: 'gas',  unit: 'BNB',  addr: bscAddr, threshold: WITHDRAW_HOT_GAS_THRESHOLDS.bnb, query: () => getEvmBalance(bscAddr, bscRpcUrl).then(Number) });
  }
  if (tronAddr) {
    items.push({ chain: 'TRON', label: 'USDT', unit: 'USDT', addr: tronAddr, threshold: stableMin, query: () => getTronTrc20Balance(tronAddr, TRON_USDT_CONTRACT, 6, env) });
    items.push({ chain: 'TRON', label: 'gas',  unit: 'TRX',  addr: tronAddr, threshold: WITHDRAW_HOT_GAS_THRESHOLDS.trx, query: () => getTrxBalance(tronAddr, env).then(Number) });
  }

  if (items.length === 0) {
    console.warn('[WithdrawHotMonitor] 未配置任何 L1 出金热钱包地址，跳过');
    return;
  }

  const settled = await Promise.allSettled(items.map((it) => it.query()));
  const results = items.map((it, i) => {
    const s = settled[i]!;
    const dedupId = `${it.chain}:${it.label}`;
    if (s.status === 'fulfilled') {
      return { chain: it.chain, label: it.label, unit: it.unit, addr: it.addr, threshold: it.threshold, dedupId, balance: s.value as number | null, below: s.value < it.threshold, error: undefined as string | undefined };
    }
    return { chain: it.chain, label: it.label, unit: it.unit, addr: it.addr, threshold: it.threshold, dedupId, balance: null as number | null, below: false, error: String((s as PromiseRejectedResult).reason) };
  });

  const hasAlert = results.some((r) => r.below || r.error);
  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const dec = (unit: string) => (unit === 'USDC' || unit === 'USDT' || unit === 'TRX') ? 2 : 4;
  const rows: LarkTableRow[] = results.map((r) => ({
    name: `${r.chain} ${r.label}`,
    value: r.error ? '—' : `${(r.balance ?? 0).toFixed(dec(r.unit))} ${r.unit}`,
    ok: !r.below && !r.error,
    address: r.addr,
    errorText: r.error,
  }));
  const header = hasAlert ? '🚨 出金热钱包(L1) 余额告警' : '💰 出金热钱包(L1) 余额巡检';
  const footer = hasAlert
    ? '⚠️ 稳定币不足→Safeheron 拒单(9026)；gas 不足→交易无法广播，两者都会让出金无限重试卡住，请尽快补仓。'
    : '';

  console.log(`[WithdrawHotMonitor] hasAlert=${hasAlert}`);

  // 独立 webhook、独立频道：不做 4h/6h 节流，跟 cron 频率（每 10 分钟）保持一致，每次都发。
  await sendLarkTable(header, timestamp, rows, footer, WITHDRAW_HOT_LARK_WEBHOOK_URL);
}

/** 清除出金热钱包监控去重 KV key，下次 cron 立即重发 Lark 通知。 */
export async function resetWithdrawHotMonitorDedup(env: Env): Promise<{ cleared: string[] }> {
  if (!env.D1_SAFEHERON_DATABASE) return { cleared: [] };
  const kv = new D1KVAdapter(env.D1_SAFEHERON_DATABASE);
  const cleared: string[] = [];
  // 与巡检项一致：SOL/ETH/BSC 各 USDC+USDT+gas，TRON 仅 USDT+gas
  const combos = [
    'SOL:USDC', 'SOL:USDT', 'SOL:gas',
    'ETH:USDC', 'ETH:USDT', 'ETH:gas',
    'BSC:USDC', 'BSC:USDT', 'BSC:gas',
    'TRON:USDT', 'TRON:gas',
  ];
  for (const ck of combos) {
    await kv.delete(`withdraw-hot-monitor:alert:${ck}`);
    cleared.push(`withdraw-hot-monitor:alert:${ck}`);
  }
  await kv.delete('withdraw-hot-monitor:summary');
  cleared.push('withdraw-hot-monitor:summary');
  return { cleared };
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
        LARK_WEBHOOK_URL,
      );
    }
  } catch (err) {
    console.error('[PlatformWalletHealth] check failed:', err);
  }
}

// ── TronSave 能量租赁预付余额监控 ──────────────────────────────────────────────
// TronSave 是预付费：租能量从内部余额扣（约 4.4 TRX/笔）。余额耗尽则 TRC-20 归集/桥接
// 因无能量而失败。低于阈值时 Lark 告警，提示往 depositAddress 充 TRX。

const TRONSAVE_API_URL_DEFAULT = 'https://api.tronsave.io';
const TRONSAVE_MIN_TRX_DEFAULT = 50; // 约 11 笔租约缓冲

export async function checkTronSaveBalance(env: Env): Promise<void> {
  const apiKey = (env as any).TRONSAVE_API_KEY;
  if (!apiKey) return; // 未接入则跳过

  const baseUrl = (env as any).TRONSAVE_API_URL || TRONSAVE_API_URL_DEFAULT;
  const minTrx = parseFloat((env as any).TRONSAVE_MIN_TRX ?? '') || TRONSAVE_MIN_TRX_DEFAULT;

  let balanceTrx: number;
  let depositAddress = '';
  try {
    const res = await fetch(`${baseUrl}/v2/user-info`, { headers: { apikey: apiKey } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json() as { error?: boolean; data?: { balance?: string; depositAddress?: string } };
    if (body.error || !body.data) throw new Error('no data');
    balanceTrx = Number(body.data.balance ?? '0') / 1_000_000; // SUN → TRX
    depositAddress = body.data.depositAddress ?? '';
  } catch (err) {
    console.error('[TronSaveMonitor] balance query failed:', err);
    return; // 查询失败不告警，仅日志（避免误报）
  }

  console.log(`[TronSaveMonitor] TronSave 内部余额: ${balanceTrx.toFixed(2)} TRX (阈值 ${minTrx})`);
  if (balanceTrx >= minTrx) return;

  // 去重：6 小时内只告警一次
  if (env.D1_SAFEHERON_DATABASE) {
    const kv = new D1KVAdapter(env.D1_SAFEHERON_DATABASE);
    const dedupKey = 'tronsave-monitor:low-balance';
    if (await kv.get(dedupKey)) {
      console.log('[TronSaveMonitor] Alert deduped.');
      return;
    }
    await kv.put(dedupKey, '1', { expirationTtl: ALERT_DEDUP_TTL });
  }

  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  await sendLarkTable(
    '🚨 TronSave 能量预付余额告警',
    timestamp,
    [{ name: 'TronSave 余额', value: `${balanceTrx.toFixed(2)} TRX`, ok: false, address: depositAddress || undefined }],
    '⚡ TRON 能量租赁预付余额不足，请尽快充值，否则 TRC-20 归集/桥接将因缺能量失败！',
    LARK_WEBHOOK_URL,
  );
}

// ── MUSD 四大平台钱包余额监控（doc/MUSD四钱包-资金流与对接.md）────────────────
// musd_manager：入金 1:1 发放 MUSD / 出金回收；musd_ld：成交盈亏/手续费/库存费结算；
// musd_agent：代理返佣专项；musd_activity：活动奖励/赠金专项。四者均为独立 Safeheron
// 托管账户，余额耗尽会导致对应业务（入金发放/结算/返佣/活动）直接报错，需及时补备付金
// （从温钱包 9GCW 经 POST /api/musd/warm-transfer 划入）。

interface MusdWalletSpec {
  label: string;
  address: string;
  /** 初始备付金（doc 记录值），阈值按此的 20% 估算 */
  initialReserve: number;
}

const MUSD_WALLETS: MusdWalletSpec[] = [
  { label: 'musd_manager（入金发放/出金回收）', address: 'SAaD16fti2HyNj4M7rAkzWyw2jJmCLKxyUsgRo6Tkck', initialReserve: 1000 },
  { label: 'musd_ld（成交结算）',               address: '52qD88kH84yqGtWeZcn4bSVZKfJVinevwpPXpE3uCM9i', initialReserve: 1000 },
  { label: 'musd_agent（代理返佣）',             address: '9SkJZ8dDaarerjPEn6WibD6SckSZjV25KzRvvF5DH2uY', initialReserve: 500 },
  { label: 'musd_activity（活动/赠金）',         address: 'GyZgpqGGvudXnqsctbHz58UgWFT5c7Z8oMCjtvQC9Wzr', initialReserve: 500 },
];

export async function checkMusdWalletBalances(env: Env): Promise<void> {
  const solRpcUrl = env.ANKR_API_KEY
    ? `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`
    : 'https://api.mainnet-beta.solana.com';

  const settled = await Promise.allSettled(
    MUSD_WALLETS.map((w) => getSplTokenBalance(solRpcUrl, w.address, MUSD_MINT_ADDRESS)),
  );

  const results = MUSD_WALLETS.map((w, i) => {
    const s = settled[i]!;
    const threshold = w.initialReserve * 0.2; // 低于初始备付金 20% 告警
    if (s.status === 'fulfilled') {
      return { ...w, balance: s.value as number | null, below: s.value < threshold, threshold, error: undefined as string | undefined };
    }
    return { ...w, balance: null as number | null, below: false, threshold, error: String((s as PromiseRejectedResult).reason) };
  });

  const hasAlert = results.some((r) => r.below || r.error);
  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const rows: LarkTableRow[] = results.map((r) => ({
    name: r.label,
    value: r.error ? '—' : `${(r.balance ?? 0).toFixed(2)} MUSD`,
    ok: !r.below && !r.error,
    address: r.address,
    errorText: r.error,
  }));

  const header = hasAlert ? '🚨 MUSD 四钱包余额告警' : '💰 MUSD 四钱包余额巡检';
  const footer = hasAlert
    ? '⚠️ 备付金不足会导致对应业务（入金发放/结算/返佣/活动）直接报错，请从温钱包 9GCW 经 POST /api/musd/warm-transfer 补充。'
    : '';

  console.log(`[MusdWalletMonitor] hasAlert=${hasAlert}`);

  // 独立 webhook、独立频道：不做 4h/6h 节流，跟 cron 频率（每 10 分钟）保持一致，每次都发。
  await sendLarkTable(header, timestamp, rows, footer, MUSD_WALLET_LARK_WEBHOOK_URL);
}

/** 清除 MUSD 四钱包监控去重 KV key，下次 cron 立即重发 Lark 通知。 */
export async function resetMusdWalletMonitorDedup(env: Env): Promise<{ cleared: string[] }> {
  if (!env.D1_SAFEHERON_DATABASE) return { cleared: [] };
  const kv = new D1KVAdapter(env.D1_SAFEHERON_DATABASE);
  const cleared: string[] = [];
  for (const w of MUSD_WALLETS) {
    await kv.delete(`musd-wallet-monitor:alert:${w.label}`);
    cleared.push(`musd-wallet-monitor:alert:${w.label}`);
  }
  await kv.delete('musd-wallet-monitor:summary');
  cleared.push('musd-wallet-monitor:summary');
  return { cleared };
}
