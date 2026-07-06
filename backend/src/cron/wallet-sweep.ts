/**
 * Wallet Sweep Cron Job
 *
 * 定时将所有用户 Privy 钱包余额归集到 LB/LD 地址：
 *   - Solana USDC      → LB_LD_SOL_ADDRESS（Solana）
 *   - ETH/BNB 原生币   → LB_LD_EVM_ADDRESS（EVM）
 *   - TRX 原生币       → LB_LD_TRON_ADDRESS（TRON）
 *
 * 数据来源：D1 user_deposit_addresses 表（避免 Privy API 全量分页）
 * 批次控制：每次 cron 最多处理 SWEEP_BATCH 个钱包，KV 记录游标，下次接续
 * 防重：每个钱包 24h 内只扫一次（KV key: sweep:done:{walletId}）
 */

import { PrivyClient } from '@privy-io/node';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and, inArray } from 'drizzle-orm';
import type { Env } from '../index';
import { userDepositAddresses } from '../database/privy-schema';
import { checkWalletDeposits } from '../routes/deposit-monitor';
import { consolidateUsdt, consolidateUsdc } from '../services/deposit-issuance';

// ── 策略驱动归集：每钱包结果回收（sink）+ 选择条件 ───────────────────────────
//
// 设计：以下三个 sweep 函数全部「向后兼容」—— 不传 opts 时行为与改造前逐字节一致
// （runWalletSweep 全量兜底路径仍走老逻辑）。传 opts 时进入策略驱动模式：
//   - token        只归集指定币种
//   - minAmountMicro 触发阈值（余额 < 此值跳过）；不传用各链默认最小值
//   - maxWallets   单次最多处理多少钱包
//   - sink         每处理一个钱包回调一条记录（执行器据此写 collection_transactions）
export interface SweepRecord {
  chainId:     string;
  token:       string;
  userId?:     string;
  fromAddress: string;
  toWallet:    string;
  amountMicro: string;             // 6 位微单位字符串
  txHash:      string | null;
  gasFee:      string | null;
  status:      'confirmed' | 'confirmation_failed';
}
export interface SweepOpts {
  token?:            string;
  minAmountMicro?:   bigint;
  maxWallets?:       number;
  addresses?:        string[];        // 仅归集这些地址（手动归集勾选行）；不传=全量
  excludeAddresses?: Set<string>;     // 失败熔断名单：跳过这些地址（自动路径专用，手动归集不传）
  sink?:             (r: SweepRecord) => void;
}

// ── 配置 ────────────────────────────────────────────────────────────────────

const SWEEP_BATCH      = 30;    // 每次 cron 最多处理多少个钱包

// Solana token mints
const SOL_USDC_MINT    = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_USDT_MINT    = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

// 最小归集阈值（低于此值跳过，避免 gas 超过转出额）
const MIN_SOL_TOKEN    = 0.01;   // 0.01 USDC/USDT（SPL，6 位小数）
const MIN_ETH_WEI      = BigInt('300000000000000');  // 0.0003 ETH
const MIN_BNB_WEI      = BigInt('500000000000000');  // 0.0005 BNB
const MIN_TRX_SUN      = 18_000_000; // 18 TRX（15 energy + 2 带宽 + 1 余量）
const TRX_FEE_SUN      = 15_000_000; // 15 TRX 预留（覆盖 TRC-20 energy 费用）
const MIN_TRC20_USDT   = 1_000_000n; // 1 USDT TRC-20（6 位小数）

// TRON 归集目标地址白名单（应用层防护，防止 env 配置错误或注入攻击）
const TRON_ALLOWED_DESTINATIONS = new Set([
  'TUUtxxse8DBHCyffor9X5cDZTQurH3AwPg', // LB_LD_TRON_ADDRESS
]);

// EVM gas 参数
const ETH_GAS_LIMIT    = 21_000;
const ERC20_GAS_LIMIT  = 80_000;   // ERC-20 transfer gas 上限
const ETH_MIN_GAS      = 2_000_000_000;   // 2 gwei ETH
const BSC_MIN_GAS      = 3_000_000_000;   // 3 gwei BSC

// ── D1 分页查询（避免 .limit(10000) 硬截断） ─────────────────────────────────
//
// 活跃地址数一旦超过单次查询上限就会被静默截断且无告警。用 orderBy(address) +
// offset 分页取代单次 limit，保证数据量再大也不漏，量小时（当前几百条）行为不变。
const WALLET_PAGE_SIZE = 5000;

async function fetchAllActiveWallets(
  db: ReturnType<typeof drizzle>,
  chainId: string
): Promise<Array<{ walletId: string; address: string; userId: string }>> {
  const all: Array<{ walletId: string; address: string; userId: string }> = [];
  let offset = 0;

  while (true) {
    const page = await db.select({
      walletId: userDepositAddresses.walletId,
      address: userDepositAddresses.address,
      userId: userDepositAddresses.userId,
    })
      .from(userDepositAddresses)
      .where(and(eq(userDepositAddresses.chainId, chainId), eq(userDepositAddresses.status, 'active')))
      .groupBy(userDepositAddresses.address)
      .orderBy(userDepositAddresses.address)
      .limit(WALLET_PAGE_SIZE)
      .offset(offset);

    all.push(...page);
    if (page.length < WALLET_PAGE_SIZE) break;
    offset += WALLET_PAGE_SIZE;
  }

  return all;
}

// ── Privy 工具函数 ────────────────────────────────────────────────────────────

function getPrivyClient(env: Env): PrivyClient {
  return new PrivyClient({
    appId: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
  });
}

function getAuthContext(env: Env) {
  const key = env.SESSION_SIGNER_PRIVATE_KEY || '';
  return {
    authorization_private_keys: [
      key.startsWith('wallet-auth:') ? key.substring('wallet-auth:'.length) : key,
    ],
  };
}

// ── RPC 工具函数 ──────────────────────────────────────────────────────────────

async function rpcPost(url: string, method: string, params: any[]): Promise<any> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const data = await resp.json() as any;
  if (data.error) throw new Error(`RPC ${method} error: ${JSON.stringify(data.error)}`);
  return data.result;
}

async function getEvmBalanceWei(rpcUrl: string, address: string): Promise<bigint> {
  const hex = await rpcPost(rpcUrl, 'eth_getBalance', [address, 'latest']);
  return BigInt(hex);
}

async function getEvmGasPriceWei(rpcUrl: string): Promise<bigint> {
  const hex = await rpcPost(rpcUrl, 'eth_gasPrice', []);
  return BigInt(hex);
}

/**
 * 广播后轮询回执，返回真实上链状态（EVM 与 TRON tron_jsonrpc 通用）。
 * ⚠️ 归集明细必须按回执落账——此前广播成功即记 confirmed，实测 ETH 一笔 50.01 USDT
 * 链上 reverted 却被记成功。回执超时保守记失败（资金若稍后上链已入金库，
 * 下轮扫描该地址余额为 0 自然不再重试；记录可人工核正）。
 */
async function waitEvmStyleReceiptStatus(
  rpcUrl: string, txHash: string, attempts = 6, intervalMs = 6000,
): Promise<'confirmed' | 'confirmation_failed'> {
  for (let i = 0; i < attempts; i++) {
    await new Promise(r => setTimeout(r, intervalMs));
    try {
      const rec = await rpcPost(rpcUrl, 'eth_getTransactionReceipt', [txHash]);
      if (rec) return (rec.status === '0x1' || rec.status === 1) ? 'confirmed' : 'confirmation_failed';
    } catch { /* 节点瞬时错误，下一轮重试 */ }
  }
  console.warn(`[WalletSweep] receipt 超时未见回执，保守记失败: ${txHash}`);
  return 'confirmation_failed';
}

async function getTrxBalanceSun(ankrKey: string, address: string): Promise<number> {
  const resp = await fetch(`https://rpc.ankr.com/premium-http/tron/${ankrKey}/wallet/getaccount`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address, visible: true }),
  });
  const data = await resp.json() as any;
  return parseInt(data?.balance ?? '0') || 0;
}

// ── Solana USDC 归集 ──────────────────────────────────────────────────────────

/**
 * 直接用 walletId + walletAddress（来自 D1）构建并广播 SPL USDC 转账。
 * 绕过 sweepUsdcToLbLd 的 KV 查找（KV key 依赖 tradeAccountId，可能与 userId 不一致）。
 * 使用 faucet 作为 fee payer，Privy 仅签名 transfer authority。
 */
async function sendSolanaTokenTransfer(
  env: Env,
  walletId: string,
  walletAddress: string,
  amountMicro: bigint,
  toAddress: string,
  rpcUrl: string,
  mintAddress: string,
): Promise<string> {
  const { PublicKey, Transaction } = await import('@solana/web3.js');
  const { Keypair }                = await import('@solana/web3.js');
  const {
    getAssociatedTokenAddressSync,
    createTransferInstruction,
    createAssociatedTokenAccountInstruction,
    TOKEN_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
  } = await import('@solana/spl-token');
  const bs58 = (await import('bs58')).default;

  if (!env.SOLANA_FAUCET_PRIVATE_KEY) {
    throw new Error('SOLANA_FAUCET_PRIVATE_KEY not configured');
  }
  const faucet = Keypair.fromSecretKey(bs58.decode(env.SOLANA_FAUCET_PRIVATE_KEY));

  const walletPk = new PublicKey(walletAddress);
  const toPk     = new PublicKey(toAddress);
  const mintPk   = new PublicKey(mintAddress);

  const sourceATA = getAssociatedTokenAddressSync(mintPk, walletPk);
  const destATA   = getAssociatedTokenAddressSync(mintPk, toPk);

  // ATA 存在检查
  const destAtaResp = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [destATA.toBase58(), { encoding: 'base64' }] }),
  });
  const destAtaData = await destAtaResp.json() as any;

  const needCreateAta = destAtaData?.result?.value === null;

  const privy = getPrivyClient(env);
  const auth  = getAuthContext(env);

  // 重试 3 次：每次取新的 finalized blockhash（各节点均已知，规避 preflight 节点滞后导致的 BlockhashNotFound）
  // → 重新构建+签名 → skipPreflight 广播（跳过会因节点滞后误报 BlockhashNotFound 的 preflight 模拟）。
  // 归集幂等：若某笔实际未落账，余额仍在，下一轮 */5 会重新扫到并再次归集，故 skipPreflight 安全。
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const bhResp = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'getLatestBlockhash', params: [{ commitment: 'finalized' }] }),
    });
    const bhData = await bhResp.json() as any;
    const recentBlockhash = bhData?.result?.value?.blockhash;
    if (!recentBlockhash) {
      lastErr = `blockhash fetch failed: ${JSON.stringify(bhData)}`;
      await new Promise(r => setTimeout(r, 400));
      continue;
    }

    const tx = new Transaction();
    tx.feePayer = faucet.publicKey;
    tx.recentBlockhash = recentBlockhash;
    if (needCreateAta) {
      tx.add(createAssociatedTokenAccountInstruction(
        faucet.publicKey, destATA, toPk, mintPk,
        TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
      ));
    }
    tx.add(createTransferInstruction(sourceATA, destATA, walletPk, amountMicro));

    // Privy 签名（用户子地址）+ faucet 付费签名
    const signResult = await privy.wallets().solana().signTransaction(walletId, {
      transaction: tx.serialize({ requireAllSignatures: false }).toString('base64'),
      authorization_context: auth,
    });
    const signedTx = Transaction.from(Buffer.from(signResult.signed_transaction, 'base64'));
    signedTx.partialSign(faucet);

    const bcastResp = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 3, method: 'sendTransaction',
        params: [signedTx.serialize().toString('base64'), { encoding: 'base64', skipPreflight: true, maxRetries: 3 }],
      }),
    });
    const bcastData = await bcastResp.json() as any;
    if (!bcastData.error) return bcastData.result as string;
    lastErr = JSON.stringify(bcastData.error);
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error(`Solana broadcast failed after 3 attempts: ${lastErr}`);
}

export async function sweepSolanaUsdc(env: Env, opts?: SweepOpts): Promise<{ swept: number; skipped: number; failed: number }> {
  // V2.0 §4.2：归集目标优先解析 USDC 冷钱包，未配置则回落 LB/LD（待 6 钱包就绪后自动切换）
  let lbAddress = env.LB_LD_SOL_ADDRESS;
  try {
    const { getPlatformWallet, PlatformWalletType } = await import('../services/platform-wallet');
    const cold = await getPlatformWallet(env, PlatformWalletType.SOL_COLLECT);
    if (cold?.address) lbAddress = cold.address;
  } catch { /* 解析失败回落 LB/LD */ }
  if (!lbAddress) {
    console.warn('[WalletSweep:SOL] 既无 sol_collect 也无 LB_LD_SOL_ADDRESS，skipping');
    return { swept: 0, skipped: 0, failed: 0 };
  }

  const rpcUrl = `https://rpc.ankr.com/solana/${(env as any).ANKR_API_KEY ?? ''}`;
  const db = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  if (!db) return { swept: 0, skipped: 0, failed: 0 };

  // 全量高效扫描：每轮扫「所有」活跃 SOL 地址，一轮内完成全部归集。
  // 关键提效——不再每地址单独发 2 次 RPC，而是本地推导各 (地址×USDC/USDT) 的 ATA，
  // 再用 getMultipleAccounts 一次查 100 个账户余额：余额查询从 2N 次降到 ⌈2N/100⌉ 次。
  // 随后只对「有余额」的地址并行归集（绝大多数空地址零归集开销）。
  // 手动归集（opts.addresses）：按地址直查、**不过滤 status**——地址轮换后的旧地址
  // （status='invalid'）仍可能收到用户入金（实测 4 个失效地址上躺了 60+ U），
  // 自动扫描不含它们，管理员点名勾选时必须能扫；自动路径仍只扫 active。
  const addrSet = opts?.addresses?.length ? new Set(opts.addresses) : null;
  let wallets = addrSet
    ? await db.select({
        walletId: userDepositAddresses.walletId,
        address: userDepositAddresses.address,
        userId: userDepositAddresses.userId,
      }).from(userDepositAddresses)
        .where(and(eq(userDepositAddresses.chainId, 'SOL'), inArray(userDepositAddresses.address, [...addrSet])))
        .groupBy(userDepositAddresses.address)
        .all()
    : await fetchAllActiveWallets(db, 'SOL');
  if (opts?.excludeAddresses?.size) wallets = wallets.filter((w) => !opts.excludeAddresses!.has(w.address));

  const destAddress = lbAddress; // 已确认非空
  let SOL_TOKENS = [
    { mint: SOL_USDC_MINT, symbol: 'USDC' },
    { mint: SOL_USDT_MINT, symbol: 'USDT' },
  ];
  // 策略驱动：仅归集指定币种
  if (opts?.token) SOL_TOKENS = SOL_TOKENS.filter(t => t.symbol === opts.token);
  // 触发阈值（micro → token 单位）；不传用默认 MIN_SOL_TOKEN
  const minToken = opts?.minAmountMicro != null ? Number(opts.minAmountMicro) / 1_000_000 : MIN_SOL_TOKEN;
  if (!wallets.length || !SOL_TOKENS.length) return { swept: 0, skipped: 0, failed: 0 };

  const { PublicKey } = await import('@solana/web3.js');
  const { getAssociatedTokenAddressSync } = await import('@solana/spl-token');

  // 1) 本地推导所有 (钱包 × 代币) 的 ATA（纯计算，零 RPC）
  type SweepEntry = { walletId: string; address: string; userId: string; symbol: string; mint: string; ata: string };
  const entries: SweepEntry[] = [];
  for (const w of wallets) {
    if (w.address === destAddress) continue;
    for (const token of SOL_TOKENS) {
      try {
        const ata = getAssociatedTokenAddressSync(new PublicKey(token.mint), new PublicKey(w.address));
        entries.push({ walletId: w.walletId, address: w.address, userId: w.userId, symbol: token.symbol, mint: token.mint, ata: ata.toBase58() });
      } catch { /* 非法/off-curve 地址跳过 */ }
    }
  }

  // 2) getMultipleAccounts 批量查余额（每次最多 100 个账户）
  const balanceByAta = new Map<string, number>();
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    try {
      const resp = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'getMultipleAccounts',
          params: [chunk.map(e => e.ata), { encoding: 'jsonParsed' }],
        }),
      });
      const data = await resp.json() as any;
      const vals = data?.result?.value ?? [];
      chunk.forEach((e, idx) => {
        const amt = vals[idx]?.data?.parsed?.info?.tokenAmount?.amount;
        if (amt) balanceByAta.set(e.ata, parseInt(amt) / 1_000_000);
      });
    } catch (e: any) {
      console.error(`[WalletSweep:SOL] getMultipleAccounts chunk@${i} error=${e.message}`, e);
    }
  }

  // 3) 只对有余额（≥阈值）的地址走「入账管线」而非盲转。
  //
  // ⚠️ 竞态修复（§ deposit-pipeline-pitfalls）：旧实现直接 sendSolanaTokenTransfer 把 USDC 扫进金库，
  // 与 deposit-monitor 的入账检测无协调。检测只扫「hot」地址（deposit:hot: TTL 仅 1h），而归集扫「全部」
  // 活跃地址 —— 当桥接到账晚于 hot TTL 过期、或检测尚未轮询时，归集会抢先把币扫走 → 用户拿不到 MUSD、
  // 业务不上账，但币已进池（静默吞单）。
  //
  // 现改为：对有余额地址直接调 checkWalletDeposits（绕过 hot 门），由它「先发 MUSD 再归集」（consolidateUsdc
  // 把币转入同一金库地址）。幂等由 musd:mint:dedup / consol:done KV key 保证；归集失败则币留在用户地址
  //（安全，下轮重试），绝不会出现「未入账先扫走」。
  let funded = entries.filter(e => (balanceByAta.get(e.ata) ?? 0) >= minToken);
  // 策略驱动：单次最多处理 maxWallets 个钱包（按余额降序，先归集大额）
  if (opts?.maxWallets != null && funded.length > opts.maxWallets) {
    funded = funded
      .sort((a, b) => (balanceByAta.get(b.ata) ?? 0) - (balanceByAta.get(a.ata) ?? 0))
      .slice(0, opts.maxWallets);
  }
  let swept = 0, failed = 0;
  const skipped = entries.length - funded.length;

  const CONCURRENCY = 5;
  for (let i = 0; i < funded.length; i += CONCURRENCY) {
    await Promise.all(funded.slice(i, i + CONCURRENCY).map(async (e) => {
      const balance = balanceByAta.get(e.ata)!;
      const amountMicroStr = String(Math.round(balance * 1_000_000));
      if (!e.userId || e.userId === 'unknown') {
        console.warn(`[WalletSweep:SOL] ⏭️ ${e.address.slice(0,12)}… ${balance} ${e.symbol} 无 userId，跳过入账（避免未上账扫走）`);
        return;
      }
      try {
        // 走入账管线：检测余额 → 发 MUSD → 归集到金库（consolidateUsdc）。幂等。
        // ⚠️ 归集明细只记真实链上转账（真 txHash）——此前管线一返回就 sink confirmed
        //    （txHash=null），存量余额（检测游标已越过）实际零转账也被记成功。
        const detected = await checkWalletDeposits(env, 'solana', e.address, e.userId);
        console.log(`[WalletSweep:SOL] ✅ ${e.address.slice(0,12)}… ${balance} ${e.symbol} 已入账管线 detected=${detected.length}`);

        if (addrSet) {
          // 手动归集（管理员点名地址）：管线跑完后重读余额，把剩余存量直接归集转账。
          // consolidateUsdc/Usdt 返回真实 txHash；余额已被管线归集清零则无转账、不落明细。
          const remainResp = await fetch(rpcUrl, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountBalance', params: [e.ata] }),
          });
          const remainData = await remainResp.json() as any;
          const remainMicro = BigInt(remainData?.result?.value?.amount ?? '0');
          if (remainMicro > 0n) {
            const res = e.symbol === 'USDT'
              ? await consolidateUsdt(env, remainMicro, e.userId)
              : await consolidateUsdc(env, remainMicro, e.userId);
            if (res) {
              console.log(`[WalletSweep:SOL] ✅ 手动归集存量 ${e.address.slice(0,12)}… ${Number(remainMicro) / 1e6} ${e.symbol} → ${res.destType} txHash=${res.txHash}`);
              opts?.sink?.({
                chainId: 'SOL', token: e.symbol, userId: e.userId,
                fromAddress: e.address, toWallet: res.destAddress ?? destAddress,
                amountMicro: remainMicro.toString(), txHash: res.txHash, gasFee: null,
                status: 'confirmed',
              });
            } else {
              console.warn(`[WalletSweep:SOL] ⚠️ 手动归集无可用目标金库，跳过 ${e.address.slice(0,12)}…`);
            }
          } else if (detected.length > 0) {
            console.log(`[WalletSweep:SOL] 存量已被入账管线归集清零，无需二次转账 ${e.address.slice(0,12)}…`);
          }
        } else if (e.symbol === 'USDT' && balance > 0) {
          // 自动路径 USDT 兜底归集：checkWalletDeposits 只在检测到新增余额时调 consolidateUsdt，
          // 历史已处理存量（KV 水位已匹配）不会触发。此处直接对链上余额再归集一次。
          // consol:done:usdt: key 防重。自动路径不落归集明细（真实转账审计在入金链路 taskLog）。
          const consolKey = `consol:done:usdt:sweep:${e.address}`;
          const amountMicro = BigInt(Math.round(balance * 1_000_000));
          const alreadySwept = await env.KV?.get(consolKey);
          if (!alreadySwept) {
            try {
              const res = await consolidateUsdt(env, amountMicro, e.userId);
              if (res) {
                await env.KV?.put(consolKey, '1', { expirationTtl: 3600 });
                console.log(`[WalletSweep:SOL] ✅ USDT consolidated ${e.address.slice(0,12)}… ${balance} → ${res.destType} txHash=${res.txHash}`);
              }
            } catch (e2: any) {
              console.warn(`[WalletSweep:SOL] ⚠️ USDT consolidation failed ${e.address.slice(0,12)}…: ${e2.message}`, e2);
            }
          }
        }

        swept++;
      } catch (err: any) {
        console.error(`[WalletSweep:SOL] ❌ ${e.address.slice(0,12)}… ${e.symbol} error=${err.message}`, err);
        // 真实失败才落失败明细（仅手动归集需要给管理员反馈；自动路径审计在入金链路）
        if (addrSet) {
          opts?.sink?.({
            chainId: 'SOL', token: e.symbol, userId: e.userId,
            fromAddress: e.address, toWallet: destAddress,
            amountMicro: amountMicroStr, txHash: null, gasFee: null,
            status: 'confirmation_failed',
          });
        }
        failed++;
      }
    }));
  }

  console.log(`[WalletSweep:SOL] scan-all done: wallets=${wallets.length} accounts=${entries.length} funded=${funded.length} credited=${swept} skipped=${skipped} failed=${failed}`);

  return { swept, skipped, failed };
}

// ── EVM 原生币归集（ETH / BNB）────────────────────────────────────────────────

interface EvmChainConfig {
  chainId: string;       // D1 chainId 字段
  caip2: string;         // eip155:1 / eip155:56
  evmId: number;
  rpcUrl: (env: Env) => string;
  minWei: bigint;
  minGasWei: bigint;
  lbAddressKey: keyof Env;
}

const EVM_CHAINS: EvmChainConfig[] = [
  {
    chainId:    'ETH',
    caip2:      'eip155:1',
    evmId:      1,
    rpcUrl:     (env) => `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}`,
    minWei:     MIN_ETH_WEI,
    minGasWei:  BigInt(ETH_MIN_GAS),
    lbAddressKey: 'LB_LD_EVM_ADDRESS' as keyof Env,
  },
  // BNB 钱包与 ETH 钱包共享同一 EVM 地址，在 D1 中以独立 chainId='BSC_BNB' 存储
  {
    chainId:    'BSC_BNB',
    caip2:      'eip155:56',
    evmId:      56,
    rpcUrl:     (env) => `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY}`,
    minWei:     MIN_BNB_WEI,
    minGasWei:  BigInt(BSC_MIN_GAS),
    lbAddressKey: 'LB_LD_EVM_ADDRESS' as keyof Env,
  },
];

export async function sweepEvmNative(env: Env, opts?: SweepOpts): Promise<{ swept: number; skipped: number; failed: number }> {
  const privy  = getPrivyClient(env);
  const auth   = getAuthContext(env);
  const db     = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  if (!db) return { swept: 0, skipped: 0, failed: 0 };

  // 策略驱动：token='ETH' 只处理 ETH 链，token='BNB' 只处理 BSC_BNB 链；不传则两条链都跑（保留旧行为）
  const wantSymbol = opts?.token?.toUpperCase();
  const chains = wantSymbol
    ? EVM_CHAINS.filter((c) => (c.chainId === 'ETH' ? 'ETH' : 'BNB') === wantSymbol)
    : EVM_CHAINS;
  const addrSet = opts?.addresses?.length ? new Set(opts.addresses) : null;

  let swept = 0, skipped = 0, failed = 0;

  for (const chain of chains) {
    const lbAddress = (env as any)[chain.lbAddressKey] as string | undefined;
    if (!lbAddress) {
      console.warn(`[WalletSweep:EVM-NATIVE] ${chain.lbAddressKey} not configured, skipping ${chain.chainId}`);
      skipped++;
      continue;
    }
    const symbol = chain.chainId === 'ETH' ? 'ETH' : 'BNB';
    const minWei = opts?.minAmountMicro ?? chain.minWei;

    const allWallets = await fetchAllActiveWallets(db, chain.chainId);
    let wallets = addrSet ? allWallets.filter((w) => addrSet.has(w.address)) : allWallets;
    if (opts?.excludeAddresses?.size) wallets = wallets.filter((w) => !opts.excludeAddresses!.has(w.address));
    if (!opts?.maxWallets && wallets.length > SWEEP_BATCH && !addrSet) wallets = wallets.slice(0, SWEEP_BATCH);

    const rpcUrl = chain.rpcUrl(env);

    // 并发检查余额
    const withBalance = await Promise.all(wallets.map(async (w) => {
      const balance = await getEvmBalanceWei(rpcUrl, w.address).catch(() => 0n);
      return { ...w, balance };
    }));

    let funded = withBalance.filter((w) => w.balance >= minWei && w.address.toLowerCase() !== lbAddress.toLowerCase());
    if (opts?.maxWallets != null && funded.length > opts.maxWallets) {
      funded = funded.sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0)).slice(0, opts.maxWallets);
    }
    skipped += withBalance.length - funded.length;

    for (const w of funded) {
      try {
        const gasPrice    = await getEvmGasPriceWei(rpcUrl);
        const effectiveGp = gasPrice > chain.minGasWei ? gasPrice : chain.minGasWei;
        const fee         = BigInt(ETH_GAS_LIMIT) * effectiveGp;
        const sendWei     = w.balance - fee;
        if (sendWei <= 0n) { skipped++; continue; }

        const result = await privy.wallets().ethereum().sendTransaction(
          w.walletId,
          {
            caip2: chain.caip2,
            params: {
              transaction: {
                to:       lbAddress,
                value:    `0x${sendWei.toString(16)}`,
                chain_id: chain.evmId,
              },
            },
            authorization_context: auth,
          }
        );

        // 按链上回执落账（与 sweepEvmTokens 一致，防广播成功但 reverted 的假成功）
        const receiptStatus = await waitEvmStyleReceiptStatus(rpcUrl, result.hash);
        console.log(`[WalletSweep:EVM-NATIVE] ${receiptStatus === 'confirmed' ? '✅' : '❌ reverted'} ${chain.chainId} ${w.address.slice(0,12)}… ${Number(sendWei) / 1e18} ${symbol} → LB tx=${result.hash}`);
        opts?.sink?.({
          chainId: chain.chainId, token: symbol, userId: w.userId ?? undefined,
          fromAddress: w.address, toWallet: lbAddress,
          amountMicro: (sendWei / 10n ** 12n).toString(), // 18位折算6位微单位，与稳定币记账口径一致
          txHash: result.hash ?? null, gasFee: fee.toString(),
          status: receiptStatus,
        });
        if (receiptStatus === 'confirmed') swept++; else failed++;
      } catch (e: any) {
        console.error(`[WalletSweep:EVM-NATIVE] ❌ ${chain.chainId} ${w.address.slice(0,12)}… error=${e.message}`, e);
        opts?.sink?.({
          chainId: chain.chainId, token: symbol, userId: w.userId ?? undefined,
          fromAddress: w.address, toWallet: lbAddress,
          amountMicro: '0', txHash: null, gasFee: null,
          status: 'confirmation_failed',
        });
        failed++;
      }
      await new Promise(r => setTimeout(r, 1000));
    }
  }

  return { swept, skipped, failed };
}

// ── TRON TRX 归集 ────────────────────────────────────────────────────────────

export async function sweepTronNative(env: Env, opts?: SweepOpts): Promise<{ swept: number; skipped: number; failed: number }> {
  if (opts?.token && opts.token !== 'TRX') return { swept: 0, skipped: 0, failed: 0 };
  const lbAddress = (env as any).LB_LD_TRON_ADDRESS as string | undefined;
  if (!lbAddress) {
    console.warn('[WalletSweep:TRON-NATIVE] LB_LD_TRON_ADDRESS not configured, skipping');
    return { swept: 0, skipped: 0, failed: 0 };
  }
  if (!TRON_ALLOWED_DESTINATIONS.has(lbAddress)) {
    console.error(`[WalletSweep:TRON-NATIVE] Destination ${lbAddress} is NOT in whitelist, aborting`);
    return { swept: 0, skipped: 0, failed: 0 };
  }

  const ankrKey = env.ANKR_API_KEY || '';
  const privy   = getPrivyClient(env);
  const auth    = getAuthContext(env);
  const db      = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  if (!db) return { swept: 0, skipped: 0, failed: 0 };

  const addrSet = opts?.addresses?.length ? new Set(opts.addresses) : null;
  const allWallets = await fetchAllActiveWallets(db, 'TRON');
  let wallets = addrSet ? allWallets.filter((w) => addrSet.has(w.address)) : allWallets;
  if (opts?.excludeAddresses?.size) wallets = wallets.filter((w) => !opts.excludeAddresses!.has(w.address));
  if (!opts?.maxWallets && wallets.length > SWEEP_BATCH && !addrSet) wallets = wallets.slice(0, SWEEP_BATCH);

  const minSun = opts?.minAmountMicro != null ? Number(opts.minAmountMicro) : MIN_TRX_SUN;

  // 并发检查余额
  const withBalance = await Promise.all(wallets.map(async (w) => {
    const balanceSun = await getTrxBalanceSun(ankrKey, w.address).catch(() => 0);
    return { ...w, balanceSun };
  }));

  let funded = withBalance.filter((w) => w.balanceSun >= minSun && w.address !== lbAddress);
  if (opts?.maxWallets != null && funded.length > opts.maxWallets) {
    funded = funded.sort((a, b) => b.balanceSun - a.balanceSun).slice(0, opts.maxWallets);
  }
  let swept = 0, failed = 0;
  let skipped = withBalance.length - funded.length;

  for (const w of funded) {
    const sendSun = w.balanceSun - TRX_FEE_SUN;
    if (sendSun <= 0) { skipped++; continue; }

    try {
      // 1. 构建 TRX 转账交易
      const createResp = await fetch(
        `https://rpc.ankr.com/premium-http/tron/${ankrKey}/wallet/createtransaction`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            owner_address: w.address,
            to_address:    lbAddress,
            amount:        sendSun,
            visible:       true,
          }),
        }
      );
      const unsignedTx = await createResp.json() as any;
      if (!unsignedTx.txID) throw new Error(`createtransaction failed: ${JSON.stringify(unsignedTx)}`);

      // 2. Privy raw_sign
      const txIdHex = unsignedTx.txID.startsWith('0x') ? unsignedTx.txID : `0x${unsignedTx.txID}`;
      const signResp = await privy.wallets().rawSign(w.walletId, {
        authorization_context: auth,
        params: { hash: txIdHex },
      });
      const sigHex = signResp.signature.startsWith('0x')
        ? signResp.signature.slice(2)
        : signResp.signature;

      // 3. 广播（先试 1b，失败试 1c）
      let txid: string | null = null;
      for (const recovery of ['1b', '1c']) {
        const signedTx = { ...unsignedTx, signature: [sigHex + recovery] };
        const bcastResp = await fetch(
          `https://rpc.ankr.com/premium-http/tron/${ankrKey}/wallet/broadcasttransaction`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(signedTx),
          }
        );
        const bcastData = await bcastResp.json() as any;
        if (bcastData.result) { txid = bcastData.txid; break; }
        if (bcastData.code !== 'SIGERROR') {
          throw new Error(`TRON broadcast failed: ${bcastData.code} ${bcastData.message}`);
        }
      }
      if (!txid) throw new Error('TRON broadcast failed for both 1b and 1c recovery IDs');

      // 按链上回执落账（tron_jsonrpc 支持 EVM 风格回执；防 OUT_OF_ENERGY 假成功）
      const tronReceiptStatus = await waitEvmStyleReceiptStatus(
        `https://rpc.ankr.com/tron_jsonrpc/${ankrKey}`, `0x${txid}`, 8, 4000);
      console.log(`[WalletSweep:TRON-NATIVE] ${tronReceiptStatus === 'confirmed' ? '✅' : '❌ reverted'} ${w.address.slice(0,12)}… ${sendSun / 1e6} TRX → LB txid=${txid}`);
      opts?.sink?.({
        chainId: 'TRON', token: 'TRX', userId: w.userId ?? undefined,
        fromAddress: w.address, toWallet: lbAddress,
        amountMicro: sendSun.toString(), txHash: txid, gasFee: null,
        status: tronReceiptStatus,
      });
      if (tronReceiptStatus === 'confirmed') swept++; else failed++;
    } catch (e: any) {
      console.error(`[WalletSweep:TRON-NATIVE] ❌ ${w.address.slice(0,12)}… error=${e.message}`, e);
      opts?.sink?.({
        chainId: 'TRON', token: 'TRX', userId: w.userId ?? undefined,
        fromAddress: w.address, toWallet: lbAddress,
        amountMicro: '0', txHash: null, gasFee: null,
        status: 'confirmation_failed',
      });
      failed++;
    }
    await new Promise(r => setTimeout(r, 1200));
  }

  return { swept, skipped, failed };
}

// ── EVM ERC-20 稳定币归集（ETH/BNB USDT/USDC）────────────────────────────────

/**
 * 补充 EVM 用户钱包的 native gas（ETH/BNB）。
 * 与 auto-bridge.ts autoSponsorWallet 逻辑对齐：顶到目标余额，带乐观锁防重。
 * ETH 目标 0.001 ETH，BSC 目标 0.005 BNB（与 auto-bridge 保持一致）。
 */
async function fundEvmGas(
  chain: 'ethereum' | 'bsc',
  address: string,
  rpcUrl: string,
  env: Env,
): Promise<boolean> {
  const faucetKey = env.ETHEREUM_FAUCET_PRIVATE_KEY;
  if (!faucetKey) {
    console.warn(`[WalletSweep:GasFund] ETHEREUM_FAUCET_PRIVATE_KEY not set, skip`);
    return false;
  }

  const lockKey = `sponsor:lock:${chain}:${address}`;
  const existing = await env.KV?.get(lockKey);
  if (existing) {
    console.log(`[WalletSweep:GasFund] Lock held for ${chain}:${address.slice(0, 10)}…, skip`);
    return false;
  }
  const lockId = crypto.randomUUID();
  await env.KV?.put(lockKey, lockId, { expirationTtl: 120 });
  await new Promise(r => setTimeout(r, 80));
  if (await env.KV?.get(lockKey) !== lockId) {
    console.log(`[WalletSweep:GasFund] Lock race lost for ${chain}:${address.slice(0, 10)}…, skip`);
    return false;
  }

  try {
    const { ethers } = await import('ethers');
    const targetAmount = chain === 'ethereum' ? '0.001' : '0.005';
    const provider = new ethers.JsonRpcProvider(rpcUrl);
    const currentBal = await provider.getBalance(address);
    const targetWei = ethers.parseEther(targetAmount);

    if (currentBal >= targetWei) {
      await env.KV?.delete(lockKey);
      return true;
    }

    const topUpWei = targetWei - currentBal;
    const faucetWallet = new ethers.Wallet(faucetKey, provider);
    console.log(`[WalletSweep:GasFund] ${chain} top-up ${ethers.formatEther(topUpWei)} → ${address.slice(0, 10)}… (target ${targetAmount})`);

    const tx = await faucetWallet.sendTransaction({ to: address, value: topUpWei });
    const receipt = await tx.wait();

    if (receipt?.status !== 1) {
      console.error(`[WalletSweep:GasFund] ❌ ${chain} tx failed for ${address.slice(0, 10)}…`);
      await env.KV?.delete(lockKey);
      return false;
    }

    console.log(`[WalletSweep:GasFund] ✅ ${chain} gas funded txHash=${tx.hash}`);
    // 锁 TTL 120s 自然过期，防止 tx 确认期间重复打款
    return true;
  } catch (err: any) {
    console.error(`[WalletSweep:GasFund] ❌ ${chain} fund failed for ${address.slice(0, 10)}…: ${err.message}`, err);
    await env.KV?.delete(lockKey);
    return false;
  }
}

/** ABI encode: balanceOf(address) → selector 0x70a08231 */
function encodeBalanceOf(walletAddress: string): string {
  const padded = walletAddress.replace('0x', '').toLowerCase().padStart(64, '0');
  return `0x70a08231${padded}`;
}

/** ABI encode: transfer(address,uint256) → selector 0xa9059cbb */
function encodeErc20Transfer(toAddress: string, amount: bigint): string {
  const paddedTo  = toAddress.replace('0x', '').toLowerCase().padStart(64, '0');
  const paddedAmt = amount.toString(16).padStart(64, '0');
  return `0xa9059cbb${paddedTo}${paddedAmt}`;
}

async function getErc20Balance(rpcUrl: string, tokenAddress: string, walletAddress: string): Promise<bigint> {
  const result = await rpcPost(rpcUrl, 'eth_call', [{ to: tokenAddress, data: encodeBalanceOf(walletAddress) }, 'latest']);
  return result && result !== '0x' ? BigInt(result) : 0n;
}

// Multicall3（ETH/BSC 同地址）批量读 ERC20 余额：把过去「每钱包每币种一次 eth_call」合并成
// 「每币种每 chunk 一次 eth_call」，Ankr 账单最大头（eth_call ~94k/天）由此降到接近零。
// 用 viem 做 aggregate3 的 ABI 编解码（手写嵌套动态编码风险太高，且这是资金归集路径）。
const MULTICALL3_ADDRESS = '0xcA11bde05977b3631167028862bE2a173976CA11';
const MULTICALL3_BAL_CHUNK = 400; // 单次 aggregate3 打包的钱包数上限，避免 eth_call 请求/响应过大
const AGGREGATE3_ABI = [{
  type: 'function', name: 'aggregate3', stateMutability: 'view',
  inputs: [{ name: 'calls', type: 'tuple[]', components: [
    { name: 'target', type: 'address' },
    { name: 'allowFailure', type: 'bool' },
    { name: 'callData', type: 'bytes' },
  ] }],
  outputs: [{ name: 'returnData', type: 'tuple[]', components: [
    { name: 'success', type: 'bool' },
    { name: 'returnData', type: 'bytes' },
  ] }],
}] as const;
const ERC20_BALANCEOF_ABI = [{
  type: 'function', name: 'balanceOf', stateMutability: 'view',
  inputs: [{ name: 'account', type: 'address' }],
  outputs: [{ name: '', type: 'uint256' }],
}] as const;

/**
 * 批量查一个 ERC20 合约下多个钱包的余额，返回 address(小写)→balance。
 * multicall 整体失败（节点拒绝/合约异常）时，自动回退到逐钱包 getErc20Balance——
 * 保证绝不因为批量优化而漏扫任何有余额的钱包（资金归集正确性优先于省钱）。
 */
export async function getErc20BalancesBatch(rpcUrl: string, tokenAddress: string, wallets: string[]): Promise<Map<string, bigint>> {
  const { encodeFunctionData, decodeFunctionResult } = await import('viem');
  const out = new Map<string, bigint>();
  for (let i = 0; i < wallets.length; i += MULTICALL3_BAL_CHUNK) {
    const chunk = wallets.slice(i, i + MULTICALL3_BAL_CHUNK);
    const calls = chunk.map((w) => ({
      target: tokenAddress as `0x${string}`,
      allowFailure: true,
      callData: encodeFunctionData({ abi: ERC20_BALANCEOF_ABI, functionName: 'balanceOf', args: [w as `0x${string}`] }),
    }));
    try {
      const data = encodeFunctionData({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', args: [calls] });
      const resultHex = await rpcPost(rpcUrl, 'eth_call', [{ to: MULTICALL3_ADDRESS, data }, 'latest']);
      const decoded = decodeFunctionResult({ abi: AGGREGATE3_ABI, functionName: 'aggregate3', data: resultHex as `0x${string}` }) as readonly { success: boolean; returnData: `0x${string}` }[];
      chunk.forEach((w, idx) => {
        const r = decoded[idx];
        let bal = 0n;
        if (r && r.success && r.returnData && r.returnData !== '0x') {
          try { bal = BigInt(r.returnData); } catch { bal = 0n; }
        }
        out.set(w.toLowerCase(), bal);
      });
    } catch (e: any) {
      console.warn(`[WalletSweep:EVM-TOKEN] multicall 批量查余额失败，回退逐钱包 (${chunk.length} 个): ${e.message}`);
      for (const w of chunk) {
        try { out.set(w.toLowerCase(), await getErc20Balance(rpcUrl, tokenAddress, w)); }
        catch { out.set(w.toLowerCase(), 0n); }
      }
    }
  }
  return out;
}

interface EvmToken { address: string; symbol: string; decimals: number; minUnits: bigint; }

const ETH_TOKENS: EvmToken[] = [
  { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', symbol: 'USDT', decimals: 6,  minUnits: BigInt(1_000_000) },
  { address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', symbol: 'USDC', decimals: 6,  minUnits: BigInt(1_000_000) },
];
const BSC_TOKENS: EvmToken[] = [
  { address: '0x55d398326f99059fF775485246999027B3197955', symbol: 'USDT', decimals: 18, minUnits: BigInt('1000000000000000000') },
  { address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', symbol: 'USDC', decimals: 18, minUnits: BigInt('1000000000000000000') },
];

export async function sweepEvmTokens(env: Env, opts?: SweepOpts): Promise<{ swept: number; skipped: number; failed: number }> {
  const privy = getPrivyClient(env);
  const auth  = getAuthContext(env);
  const db    = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  if (!db) return { swept: 0, skipped: 0, failed: 0 };

  const lbAddress = (env as any).LB_LD_EVM_ADDRESS as string | undefined;
  if (!lbAddress) {
    console.warn('[WalletSweep:EVM-TOKEN] LB_LD_EVM_ADDRESS not configured, skipping');
    return { swept: 0, skipped: 0, failed: 0 };
  }

  const chainTokenMap = [
    { chainId: 'ETH', caip2: 'eip155:1',  evmId: 1,  rpcUrlFn: (e: Env) => `https://rpc.ankr.com/eth/${e.ANKR_API_KEY}`, tokens: ETH_TOKENS },
    { chainId: 'BSC_BNB', caip2: 'eip155:56', evmId: 56, rpcUrlFn: (e: Env) => `https://rpc.ankr.com/bsc/${e.ANKR_API_KEY}`, tokens: BSC_TOKENS },
  ];

  let swept = 0, skipped = 0, failed = 0;
  const addrSet = opts?.addresses?.length ? new Set(opts.addresses) : null;

  for (const chain of chainTokenMap) {
    // 全量扫描：取所有活跃地址（不再用 maxWallets 砍扫描集），与 SOL sweep 模型对齐
    const allWallets = await fetchAllActiveWallets(db, chain.chainId);
    let wallets = addrSet ? allWallets.filter(w => addrSet.has(w.address)) : allWallets;
    if (opts?.excludeAddresses?.size) wallets = wallets.filter((w) => !opts.excludeAddresses!.has(w.address));

    const rpcUrl = chain.rpcUrlFn(env);
    const chainName = chain.evmId === 1 ? 'ethereum' : 'bsc';
    // 策略驱动：仅归集指定币种
    const tokens = opts?.token ? chain.tokens.filter(t => t.symbol === opts.token) : chain.tokens;

    // 批量查余额（Multicall3）：按币种一次性打包全部钱包 balanceOf，取代过去 wallet×token 各一次 eth_call。
    // 只保留有余额（≥阈值）的 (地址,币种) 对。
    type FundedEvm = { walletId: string; address: string; userId: string | null; token: EvmToken; balance: bigint };
    const scanWallets = wallets.filter(w => w.address.toLowerCase() !== lbAddress.toLowerCase());
    const pairsCount = scanWallets.length * tokens.length; // 仅用于 skipped 记账/日志
    const funded: FundedEvm[] = [];
    for (const token of tokens) {
      const minUnits = opts?.minAmountMicro != null && token.decimals === 6 ? opts.minAmountMicro : token.minUnits;
      const balByAddr = await getErc20BalancesBatch(rpcUrl, token.address, scanWallets.map(w => w.address));
      for (const w of scanWallets) {
        const balance = balByAddr.get(w.address.toLowerCase()) ?? 0n;
        if (balance >= minUnits) funded.push({ walletId: w.walletId, address: w.address, userId: w.userId, token, balance });
      }
    }

    // maxWallets 只限「有余额」对的处理数（按面值降序，先归集大额），不再砍扫描集
    let toProcess: FundedEvm[] = funded;
    if (opts?.maxWallets != null && funded.length > opts.maxWallets) {
      toProcess = [...funded]
        .sort((a, b) => (Number(b.balance) / 10 ** b.token.decimals) - (Number(a.balance) / 10 ** a.token.decimals))
        .slice(0, opts.maxWallets);
    }
    skipped += pairsCount - toProcess.length;
    console.log(`[WalletSweep:EVM-TOKEN] scan-all ${chain.chainId}: wallets=${scanWallets.length} pairs=${pairsCount} funded=${funded.length} toProcess=${toProcess.length}`);

    for (const f of toProcess) {
      const w = { walletId: f.walletId, address: f.address, userId: f.userId };
      const token = f.token;
      const balance = f.balance;
      {
        try {
          // ⚠️ 竞态修复：先入账再归集，防止 sweep 抢先把币扫走导致 deposit-monitor 检测不到
          // 与 SOL sweep 同逻辑：checkWalletDeposits → 发 MUSD → 再做链上 ERC20 转账
          if (w.userId && w.userId !== 'unknown') {
            try {
              const detected = await checkWalletDeposits(env, chainName, w.address, w.userId);
              if (detected.length > 0) {
                console.log(`[WalletSweep:EVM-TOKEN] 🪙 ${chain.chainId} ${w.address.slice(0,10)}… deposit detected & MUSD issued before sweep, count=${detected.length}`);
              }
            } catch (depositErr: any) {
              console.warn(`[WalletSweep:EVM-TOKEN] ⚠️ ${chain.chainId} ${w.address.slice(0,10)}… deposit check failed (will still sweep): ${depositErr.message}`, depositErr);
            }
          }

          // 检查 native 余额是否足够 gas；不足则从 faucet 自动补充（参考 auto-bridge autoSponsorWallet）
          const nativeBal = await getEvmBalanceWei(rpcUrl, w.address).catch(() => 0n);
          const gasPrice  = await getEvmGasPriceWei(rpcUrl).catch(() => BigInt(chain.evmId === 1 ? ETH_MIN_GAS : BSC_MIN_GAS));
          const gasCost   = BigInt(ERC20_GAS_LIMIT) * gasPrice;
          if (nativeBal < gasCost) {
            console.log(`[WalletSweep:EVM-TOKEN] ${chain.chainId} ${w.address.slice(0,10)}… insufficient native for gas, attempting auto-fund…`);
            const gasFunded = await fundEvmGas(chainName, w.address, rpcUrl, env);
            if (!gasFunded) {
              console.warn(`[WalletSweep:EVM-TOKEN] ${chain.chainId} ${w.address.slice(0,10)}… auto-fund failed, skip ${token.symbol}`);
              skipped++;
              continue;
            }
          }

          const result = await privy.wallets().ethereum().sendTransaction(w.walletId, {
            caip2: chain.caip2,
            params: {
              transaction: {
                to:       token.address,
                value:    '0x0',
                data:     encodeErc20Transfer(lbAddress, balance),
                chain_id: chain.evmId,
              },
            },
            authorization_context: auth,
          });

          // 按链上回执落账（防 reverted 假成功）
          const receiptStatus = await waitEvmStyleReceiptStatus(rpcUrl, result.hash);
          console.log(`[WalletSweep:EVM-TOKEN] ${receiptStatus === 'confirmed' ? '✅' : '❌ reverted'} ${chain.chainId} ${w.address.slice(0,10)}… ${Number(balance) / 10 ** token.decimals} ${token.symbol} → LB tx=${result.hash}`);
          opts?.sink?.({
            chainId: chain.chainId, token: token.symbol, userId: w.userId ?? undefined,
            fromAddress: w.address, toWallet: lbAddress,
            // 统一折算成 6 位微单位记账（token.decimals 可能为 18，按地板除）
            amountMicro: String(token.decimals >= 6 ? balance / 10n ** BigInt(token.decimals - 6) : balance * 10n ** BigInt(6 - token.decimals)),
            txHash: result.hash ?? null, gasFee: null,
            status: receiptStatus,
          });
          if (receiptStatus === 'confirmed') swept++; else failed++;
        } catch (e: any) {
          console.error(`[WalletSweep:EVM-TOKEN] ❌ ${chain.chainId} ${w.address.slice(0,10)}… ${token.symbol} err=${e.message}`, e);
          opts?.sink?.({
            chainId: chain.chainId, token: token.symbol, userId: w.userId ?? undefined,
            fromAddress: w.address, toWallet: lbAddress,
            amountMicro: '0', txHash: null, gasFee: null,
            status: 'confirmation_failed',
          });
          failed++;
        }
        await new Promise(r => setTimeout(r, 1000));
      }
    }
  }

  return { swept, skipped, failed };
}

// ── TRON TRC-20 USDT 归集 ────────────────────────────────────────────────────

const TRON_USDT_CONTRACT  = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const TRON_ENERGY_FEE_SUN = 15_000_000; // 15 TRX energy 上限

/** TRON Base58Check → 20-byte EVM 兼容 hex（用于 ABI 参数编码）*/
function tronBase58ToHex20(addr: string): string {
  const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const c of addr) {
    const i = ALPHA.indexOf(c);
    if (i < 0) throw new Error(`Invalid TRON base58 char: ${c}`);
    n = n * 58n + BigInt(i);
  }
  // 25 bytes = 50 hex: [41=1B version][20B address][4B checksum]
  return n.toString(16).padStart(50, '0').slice(2, 42);
}

/** 通过 triggerconstantcontract 查询 TRC-20 余额 */
async function getTrc20Balance(ankrKey: string, walletAddress: string, contractAddress: string): Promise<bigint> {
  const ownerHex  = tronBase58ToHex20(walletAddress);
  const parameter = `000000000000000000000000${ownerHex}`;
  const resp = await fetch(`https://rpc.ankr.com/premium-http/tron/${ankrKey}/wallet/triggerconstantcontract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      owner_address: walletAddress,
      contract_address: contractAddress,
      function_selector: 'balanceOf(address)',
      parameter,
      visible: true,
    }),
  });
  const data = await resp.json() as any;
  const resultHex = data?.constant_result?.[0];
  return resultHex ? BigInt('0x' + resultHex) : 0n;
}

export async function sweepTronUsdt(env: Env, opts?: SweepOpts): Promise<{ swept: number; skipped: number; failed: number }> {
  // 策略驱动：TRON sweep 仅支持 USDT；若指定了非 USDT 币种则跳过
  if (opts?.token && opts.token !== 'USDT') return { swept: 0, skipped: 0, failed: 0 };
  const lbTronAddress = (env as any).LB_LD_TRON_ADDRESS as string | undefined;
  if (!lbTronAddress) {
    console.warn('[WalletSweep:TRON-USDT] LB_LD_TRON_ADDRESS not configured, skipping');
    return { swept: 0, skipped: 0, failed: 0 };
  }
  if (!TRON_ALLOWED_DESTINATIONS.has(lbTronAddress)) {
    console.error(`[WalletSweep:TRON-USDT] Destination ${lbTronAddress} is NOT in whitelist, aborting`);
    return { swept: 0, skipped: 0, failed: 0 };
  }

  const lbHex    = tronBase58ToHex20(lbTronAddress);
  const ankrKey  = env.ANKR_API_KEY || '';
  const privy    = getPrivyClient(env);
  const auth     = getAuthContext(env);
  const db       = env.D1_SAFEHERON_DATABASE ? drizzle(env.D1_SAFEHERON_DATABASE) : null;
  if (!db) return { swept: 0, skipped: 0, failed: 0 };

  // 全量扫描：取所有活跃 TRON 地址（不再用 maxWallets 砍扫描集），与 SOL sweep 模型对齐
  const allWallets = await fetchAllActiveWallets(db, 'TRON');
  const addrSet = opts?.addresses?.length ? new Set(opts.addresses) : null;
  let scanWallets = addrSet ? allWallets.filter(w => addrSet.has(w.address)) : allWallets;
  if (opts?.excludeAddresses?.size) scanWallets = scanWallets.filter((w) => !opts.excludeAddresses!.has(w.address));

  const minTrc20 = opts?.minAmountMicro ?? MIN_TRC20_USDT;
  let swept = 0, failed = 0;

  // 并发分块查 TRC-20 余额（300+ 地址串行会超 Worker 时限），只保留有余额（≥阈值）的地址
  const BAL_CONCURRENCY = 10;
  type FundedTron = { walletId: string; address: string; userId: string | null; balance: bigint };
  const funded: FundedTron[] = [];
  for (let i = 0; i < scanWallets.length; i += BAL_CONCURRENCY) {
    const results = await Promise.all(scanWallets.slice(i, i + BAL_CONCURRENCY).map(async (w) => {
      if (w.address === lbTronAddress) return null;
      try {
        const balance = await getTrc20Balance(ankrKey, w.address, TRON_USDT_CONTRACT);
        return balance >= minTrc20 ? { walletId: w.walletId, address: w.address, userId: w.userId, balance } : null;
      } catch (e: any) {
        console.warn(`[WalletSweep:TRON-USDT] 余额查询失败 ${w.address.slice(0,12)}…: ${e.message}`, e);
        return null;
      }
    }));
    for (const r of results) if (r) funded.push(r);
  }

  // maxWallets 只限「有余额」地址的处理数（按余额降序，先归集大额），不再砍扫描集
  let toProcess = funded;
  if (opts?.maxWallets != null && funded.length > opts.maxWallets) {
    toProcess = [...funded]
      .sort((a, b) => (a.balance < b.balance ? 1 : a.balance > b.balance ? -1 : 0))
      .slice(0, opts.maxWallets);
  }
  let skipped = scanWallets.length - toProcess.length;
  console.log(`[WalletSweep:TRON-USDT] scan-all: wallets=${scanWallets.length} funded=${funded.length} toProcess=${toProcess.length}`);

  for (const w of toProcess) {
    const balance = w.balance;
    try {
      // ⚠️ 竞态修复：先入账再归集，防止 sweep 抢先扫走导致 deposit-monitor 检测不到
      if (w.userId && w.userId !== 'unknown') {
        try {
          const detected = await checkWalletDeposits(env, 'tron', w.address, w.userId);
          if (detected.length > 0) {
            console.log(`[WalletSweep:TRON-USDT] 🪙 ${w.address.slice(0,12)}… deposit detected & MUSD issued before sweep, count=${detected.length}`);
          }
        } catch (depositErr: any) {
          console.warn(`[WalletSweep:TRON-USDT] ⚠️ ${w.address.slice(0,12)}… deposit check failed (will still sweep): ${depositErr.message}`, depositErr);
        }
      }

      // 检查 TRX 余额，不足则先激活账户 + 租 Energy
      let trxBal = await getTrxBalanceSun(ankrKey, w.address).catch(() => 0);
      let energyReady = false;
      if (trxBal < TRON_ENERGY_FEE_SUN) {
        try {
          const { ensureEnergyForCollection, ensureBandwidthTrx } = await import('../services/tron-energy.service');

          // 1) 先激活账户：TronSave 对未激活地址拒租（TSAS:466），且 TRC-20 需带宽。
          //    必须在租能量「之前」给未激活账户发小额 TRX 激活（已激活则零开销返回）。
          const bw = await ensureBandwidthTrx(w.address, env);
          if (bw.sent) {
            await new Promise(r => setTimeout(r, 15_000)); // 等激活上链（Tron ~3s/块，留余量）
            trxBal = await getTrxBalanceSun(ankrKey, w.address).catch(() => 0);
          }

          // 2) 账户已激活 → 租 Energy（成功则只需极少 TRX 覆盖带宽；失败兜底发 30 TRX 自烧）
          const er = await ensureEnergyForCollection(w.address, env);
          energyReady = er.action === 'rented';
          console.log(`[WalletSweep:TRON-USDT] ⚡ energy: ${er.action} for ${w.address.slice(0,12)}… bw_sent=${bw.sent} txHash=${er.txHash ?? 'none'}`);
          // TRX 转账需要等待确认；TronSave 租赁即时生效
          if (er.action === 'trx_sent') await new Promise(r => setTimeout(r, 10_000));
        } catch (e: any) {
          console.warn(`[WalletSweep:TRON-USDT] ⚡ energy ensure failed for ${w.address.slice(0,12)}…: ${e.message}`, e);
        }
        // 重新查余额：租到 Energy 只需极少 TRX 覆盖带宽；否则需要完整 fee_limit
        trxBal = await getTrxBalanceSun(ankrKey, w.address).catch(() => 0);
        const minTrx = energyReady ? 1_000_000 : TRON_ENERGY_FEE_SUN; // 租到能量只需 1 TRX 覆盖带宽
        if (trxBal < minTrx) {
          console.warn(`[WalletSweep:TRON-USDT] ${w.address.slice(0,12)}… TRX=${trxBal/1e6} still insufficient after energy ensure, skipping`);
          skipped++;
          continue;
        }
      }

      // 构建 TRC-20 transfer 未签名交易
      const parameter = `000000000000000000000000${lbHex}${balance.toString(16).padStart(64, '0')}`;
      const triggerResp = await fetch(`https://rpc.ankr.com/premium-http/tron/${ankrKey}/wallet/triggersmartcontract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          owner_address:     w.address,
          contract_address:  TRON_USDT_CONTRACT,
          function_selector: 'transfer(address,uint256)',
          parameter,
          fee_limit:         TRON_ENERGY_FEE_SUN,
          call_value:        0,
          visible:           true,
        }),
      });
      const triggerData = await triggerResp.json() as any;
      const unsignedTx  = triggerData?.transaction;
      if (!unsignedTx?.txID) throw new Error(`triggersmartcontract failed: ${JSON.stringify(triggerData)}`);

      // Privy raw_sign
      const txIdHex  = unsignedTx.txID.startsWith('0x') ? unsignedTx.txID : `0x${unsignedTx.txID}`;
      const signResp = await privy.wallets().rawSign(w.walletId, {
        authorization_context: auth,
        params: { hash: txIdHex },
      });
      const sigHex = signResp.signature.startsWith('0x') ? signResp.signature.slice(2) : signResp.signature;

      // 广播（1b / 1c 恢复）
      let txid: string | null = null;
      for (const recovery of ['1b', '1c']) {
        const bcastResp = await fetch(`https://rpc.ankr.com/premium-http/tron/${ankrKey}/wallet/broadcasttransaction`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...unsignedTx, signature: [sigHex + recovery] }),
        });
        const bcastData = await bcastResp.json() as any;
        if (bcastData.result) { txid = bcastData.txid; break; }
        if (bcastData.code !== 'SIGERROR') throw new Error(`TRON broadcast: ${bcastData.code} ${bcastData.message}`);
      }
      if (!txid) throw new Error('TRON USDT broadcast failed for both 1b and 1c');

      // 按链上回执落账（tron_jsonrpc 支持 EVM 风格回执；防 REVERT/OUT_OF_ENERGY 假成功）
      const tronReceiptStatus = await waitEvmStyleReceiptStatus(
        `https://rpc.ankr.com/tron_jsonrpc/${ankrKey}`, `0x${txid}`, 8, 4000);
      console.log(`[WalletSweep:TRON-USDT] ${tronReceiptStatus === 'confirmed' ? '✅' : '❌ reverted'} ${w.address.slice(0,12)}… ${Number(balance) / 1e6} USDT → LB txid=${txid}`);
      opts?.sink?.({
        chainId: 'TRON', token: 'USDT', userId: w.userId ?? undefined,
        fromAddress: w.address, toWallet: lbTronAddress,
        amountMicro: balance.toString(), txHash: txid, gasFee: null,
        status: tronReceiptStatus,
      });
      if (tronReceiptStatus === 'confirmed') swept++; else failed++;
    } catch (e: any) {
      console.error(`[WalletSweep:TRON-USDT] ❌ ${w.address.slice(0,12)}… err=${e.message}`, e);
      opts?.sink?.({
        chainId: 'TRON', token: 'USDT', userId: w.userId ?? undefined,
        fromAddress: w.address, toWallet: lbTronAddress ?? '',
        amountMicro: '0', txHash: null, gasFee: null,
        status: 'confirmation_failed',
      });
      failed++;
    }
    await new Promise(r => setTimeout(r, 1200));
  }

  return { swept, skipped, failed };
}

// ── 主入口 ────────────────────────────────────────────────────────────────────

export async function runWalletSweep(env: Env, ctx: ExecutionContext): Promise<void> {
  console.log('[WalletSweep] Starting scheduled wallet sweep...');

  const [sol, evm, tron] = await Promise.all([
    sweepSolanaUsdc(env).catch(e => { console.error('[WalletSweep] sweepSolanaUsdc failed:', e); return { swept: 0, skipped: 0, failed: 0 }; }),
    sweepEvmTokens(env).catch(e => { console.error('[WalletSweep] sweepEvmTokens failed:', e);  return { swept: 0, skipped: 0, failed: 0 }; }),
    sweepTronUsdt(env).catch(e => { console.error('[WalletSweep] sweepTronUsdt failed:', e);   return { swept: 0, skipped: 0, failed: 0 }; }),
  ]);

  console.log(
    `[WalletSweep] Done` +
    ` | SOL USDC/USDT: swept=${sol.swept} skip=${sol.skipped} fail=${sol.failed}` +
    ` | EVM tokens: swept=${evm.swept} skip=${evm.skipped} fail=${evm.failed}` +
    ` | TRON USDT: swept=${tron.swept} skip=${tron.skipped} fail=${tron.failed}`
  );
}
