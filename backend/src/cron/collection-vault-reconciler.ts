/**
 * Collection Vault Reconciler — 归集"钱到了、账没记"事后对账巡检
 *
 * 本 session 连续挖出 3 类"sweep 广播成功、collection_transactions 却零记录"
 * （检测游标冻结导致误扫/兜底路径裸调 sweep 无 sink/manualCollect 缺 waitUntil），
 * 每次都是先有人发现金库多了钱、账本却查无此单，再靠人工逐笔翻链上记录反查代码路径。
 * 这个模式必然还会有第 N 次——不管以后哪条新入口又漏接了 sink()。
 *
 * 于是反过来独立扫描：归集金库地址在链上收到的每一笔真实转入，逐笔核对
 * collection_transactions 有没有对应 tx_hash。有真实转账、查无记录，就是"钱动了账
 * 没记"——自动补一条记录（tx_id 打 ct_vaultrecon_ 前缀留痕，与人工补录的
 * ct_backfill_ 前缀区分）+ Lark 告警，不必等账本自己说"我错了"才能被看见。
 *
 * 覆盖范围：EVM(ETH/BSC) ERC20、TRON USDT/USDC、SOL USDC/USDT 三条 token sweep
 * 路径——本 session 3 起事故全部发生在这里。原生币归集（ETH/BNB/TRX 自身）不在本轮
 * 范围：那是内部 gas 浮动调配非用户资金，且原生转账没有 Transfer 事件日志可查。
 *
 * 判定为"成功转入"直接看 Transfer 事件日志本身就足够——日志只在转账真正执行成功时
 * 才会被链上 emit，不像 sweep 广播那一刻"不知道结果"，所以这里发现的记录可以直接
 * 标 confirmed，不必再走 on_chain_confirming → 回执确认那一轮。
 *
 * 调度：只在原生 5 分钟 cron（source='cron'）跑，不跟 trade-solana 的 ~10s HTTP tick
 * 挂钩——eth_getLogs/TronGrid 扫描比回执查询贵得多，5 分钟粒度足够把"晚几分钟自愈"
 * 的目标打到，没必要跟着 10s 节奏烧 Ankr 调用量。
 */

import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import type { Env } from '../index';
import { collectionTasks, collectionTransactions, gasTransactions, userDepositAddresses } from '../database/privy-schema';
import { sendLarkAlert } from '../services/hot-wallet-monitor';
import { toGasDisplay } from '../utils/chain-gas-display';
import { genTaskId } from './collection-executor';
import { checkEvm, checkSol, checkTron } from './collection-receipt-reconciler';
import { TOKEN_CONFIG, getNewTronTokenTransfersMulti, getNewSolanaTokenTransfers } from '../routes/deposit-monitor';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
// 首轮（无游标）回看窗口：ETH ~12s/块给 14400 块≈48h，BSC ~3s/块给 28800 块≈24h。
// 之后每轮从上次游标继续，不再受此上限约束——只有第一次跑或游标丢失时才吃这个窗口。
const EVM_LOOKBACK_BLOCKS: Record<string, number> = { ETH: 14400, BSC: 28800 };
const DUST_FLOOR_MICRO = 10_000n; // 0.01（6 位精度）以下大概率是测试噪音，跳过不告警

interface Inflow {
  txHash: string;
  fromAddress: string | null;
  amountMicro: bigint; // 统一折算成 6 位精度微单位，与 collection_transactions.amount 的存储口径一致
}

interface CursorUpdate {
  key: string;
  value: string;
}

async function rpcPost(url: string, method: string, params: any[]): Promise<any> {
  const resp = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const data = await resp.json() as any;
  if (data.error) throw new Error(`RPC ${method}: ${JSON.stringify(data.error)}`);
  return data.result;
}

function normalizeToMicro6(raw: bigint, decimals: number): bigint {
  return decimals >= 6 ? raw / 10n ** BigInt(decimals - 6) : raw * 10n ** BigInt(6 - decimals);
}

async function resolveSolVaultAddress(env: Env): Promise<string | null> {
  try {
    const { getPlatformWallet, PlatformWalletType } = await import('../services/platform-wallet');
    const cold = await getPlatformWallet(env, PlatformWalletType.SOL_COLLECT);
    if (cold?.address) return cold.address;
  } catch { /* 解析失败回落 LB_LD，与 sweepSolanaTokens 的解析顺序保持一致 */ }
  return env.LB_LD_SOL_ADDRESS ?? null;
}

/**
 * 独立扫描 EVM 链上转入金库地址的 Transfer 日志。
 * 这里要的是"金库收到的每一笔"，独立实现避免耦合到检测逻辑变更的风险（那是本 session
 * 出过好几次事故的高风险代码，不动它）。
 *
 * USDC/USDT 合并成一次 eth_getLogs（address 传数组）——省一半调用次数，与
 * getNewEvmTokenTransfersMulti 的合并思路一致。窗口过大时折半重试（实测 Ankr 对
 * 首轮 14400/28800 块的全量回看直接拒绝 "Block range is too large"，与
 * getNewTronTokenTransfersMulti 早就踩过的坑同款，这里补上同样的折半退避）。
 */
async function scanEvmVaultInflows(
  env: Env, chainId: 'ETH' | 'BSC', vaultAddress: string, tokens: Record<string, { address: string; decimals: number }>,
): Promise<{ inflows: Record<string, Inflow[]>; cursorUpdates: CursorUpdate[] }> {
  const rpcUrl = chainId === 'ETH' ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}` : `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY}`;
  const entries = Object.entries(tokens);
  const addrToSymbol = new Map(entries.map(([symbol, cfg]) => [cfg.address.toLowerCase(), symbol]));
  const cursorKeyOf = (symbol: string) => `reconcile:vault:evm:${chainId}:${tokens[symbol]!.address.toLowerCase()}`;

  const out: Record<string, Inflow[]> = {};
  for (const [symbol] of entries) out[symbol] = [];

  const cursors: Record<string, number | null> = {};
  for (const [symbol] of entries) {
    const raw = await env.stateStore?.get(cursorKeyOf(symbol));
    cursors[symbol] = raw ? parseInt(raw, 10) : null;
  }

  const latestBlock = parseInt(await rpcPost(rpcUrl, 'eth_blockNumber', []), 16);
  if (!latestBlock) return { inflows: out, cursorUpdates: [] };

  const earliestAllowed = latestBlock - (EVM_LOOKBACK_BLOCKS[chainId] ?? 14400);
  const perSymbolFrom = entries.map(([symbol]) => {
    const c = cursors[symbol];
    return c != null ? Math.max(c + 1, earliestAllowed) : earliestAllowed;
  });
  const combinedFrom = Math.min(...perSymbolFrom);
  if (combinedFrom > latestBlock) return { inflows: out, cursorUpdates: [] };

  const toTopic = '0x' + vaultAddress.replace(/^0x/, '').toLowerCase().padStart(64, '0');
  const addressList = entries.map(([, cfg]) => cfg.address);

  let windowSize = latestBlock - combinedFrom + 1;
  let logs: any[] | null = null;
  let scannedToBlock = latestBlock;
  for (let attempt = 0; attempt < 8; attempt++) {
    const toBlockNum = Math.min(latestBlock, combinedFrom + windowSize - 1);
    try {
      const result = await rpcPost(rpcUrl, 'eth_getLogs', [{
        fromBlock: '0x' + Math.max(0, combinedFrom).toString(16),
        toBlock: '0x' + toBlockNum.toString(16),
        address: addressList,
        topics: [TRANSFER_TOPIC, null, toTopic],
      }]);
      logs = result ?? [];
      scannedToBlock = toBlockNum;
      break;
    } catch (e: any) {
      const msg = e?.message || '';
      if (/range/i.test(msg) && windowSize > 1) {
        windowSize = Math.max(1, Math.floor(windowSize / 2));
        continue;
      }
      throw e;
    }
  }
  if (logs == null) throw new Error(`eth_getLogs 窗口折半多次仍失败 (${chainId})`);

  for (const log of logs) {
    const symbol = addrToSymbol.get(String(log.address ?? '').toLowerCase());
    if (!symbol) continue;
    const blockNum = parseInt(log.blockNumber, 16);
    const ownCursor = cursors[symbol];
    if (ownCursor != null && blockNum <= ownCursor) continue; // 早于自己游标，防止合并区间导致重复处理
    const rawAmount = BigInt(log.data ?? '0x0');
    if (rawAmount <= 0n) continue;
    const fromTopic = log.topics?.[1] as string | undefined;
    const fromAddress = fromTopic ? '0x' + fromTopic.slice(-40) : null;
    out[symbol]!.push({ txHash: log.transactionHash, fromAddress, amountMicro: normalizeToMicro6(rawAmount, tokens[symbol]!.decimals) });
  }

  return {
    inflows: out,
    cursorUpdates: entries.map(([symbol]) => ({ key: cursorKeyOf(symbol), value: String(scannedToBlock) })),
  };
}

async function scanTronVaultInflows(
  env: Env,
  vaultAddress: string,
): Promise<{ inflows: Record<string, Inflow[]>; cursorUpdates: CursorUpdate[] }> {
  if (!env.ANKR_API_KEY && !env.TRONGRID_API_KEY) return { inflows: {}, cursorUpdates: [] };
  const tokens = TOKEN_CONFIG.tron;
  const symbols = Object.keys(tokens);
  const cursors: Record<string, number | null> = {};
  for (const s of symbols) {
    const raw = await env.stateStore?.get(`reconcile:vault:tron:${s}`);
    cursors[s] = raw ? parseInt(raw, 10) : null;
  }
  const result = await getNewTronTokenTransfersMulti(vaultAddress, tokens, env.ANKR_API_KEY ?? '', cursors, null, env.TRONGRID_API_KEY);
  const inflows: Record<string, Inflow[]> = {};
  const cursorUpdates: CursorUpdate[] = [];
  for (const [symbol, r] of Object.entries(result)) {
    // TOKEN_CONFIG.tron 全是 6 位精度，getNewTronTokenTransfersMulti 返回的 amount 已是原生单位，无需折算
    inflows[symbol] = r.transfers.map((t) => ({ txHash: t.signature, fromAddress: null, amountMicro: t.amount }));
    if (r.newestBlock != null && r.newestBlock !== cursors[symbol]) {
      cursorUpdates.push({ key: `reconcile:vault:tron:${symbol}`, value: String(r.newestBlock) });
    }
  }
  return { inflows, cursorUpdates };
}

export async function scanSolVaultInflows(
  env: Env,
  vaultAddress: string,
): Promise<{ inflows: Record<string, Inflow[]>; cursorUpdates: CursorUpdate[] }> {
  if (!env.ANKR_API_KEY) return { inflows: {}, cursorUpdates: [] };
  const rpcUrl = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;
  const inflows: Record<string, Inflow[]> = {};
  const cursorUpdates: CursorUpdate[] = [];
  for (const [symbol, cfg] of Object.entries(TOKEN_CONFIG.solana)) {
    const cursorKey = `reconcile:vault:sol:${symbol}:${vaultAddress}`;
    const sinceSig = (await env.stateStore?.get(cursorKey)) ?? null;
    const { transfers, newestSignature } = await getNewSolanaTokenTransfers(rpcUrl, vaultAddress, cfg.address, sinceSig);
    inflows[symbol] = transfers.map((t) => ({ txHash: t.signature, fromAddress: t.fromAddress ?? null, amountMicro: t.amount }));
    if (newestSignature && newestSignature !== sinceSig) cursorUpdates.push({ key: cursorKey, value: newestSignature });
  }
  return { inflows, cursorUpdates };
}

// ── TRON hex(41+20字节) → base58check 地址，仅用于给漏账记录补 fromAddress（审计可读性），
//    不影响漏账判定本身（判定只看 tx_hash 是否已入账，与能否解出地址无关）。────────────
const B58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function bytesToBase58(bytes: Uint8Array): string {
  let num = 0n;
  for (const b of bytes) num = num * 256n + BigInt(b);
  let out = '';
  while (num > 0n) {
    out = B58_ALPHABET[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of bytes) { if (b === 0) out = '1' + out; else break; }
  return out || '1';
}
async function tronHexToBase58(hex20: string): Promise<string> {
  const clean = hex20.replace(/^0x/, '').padStart(40, '0').slice(-40);
  const addrBytes = new Uint8Array(21);
  addrBytes[0] = 0x41;
  for (let i = 0; i < 20; i++) addrBytes[i + 1] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  const hash1 = new Uint8Array(await crypto.subtle.digest('SHA-256', addrBytes));
  const hash2 = new Uint8Array(await crypto.subtle.digest('SHA-256', hash1));
  const full = new Uint8Array(25);
  full.set(addrBytes, 0);
  full.set(hash2.slice(0, 4), 21);
  return bytesToBase58(full);
}

/** 仅对"确认漏账"的那一笔做详情回查（发送方地址），不在批量扫描阶段做——避免给每笔都加一次额外 RPC。 */
async function resolveFromAddress(
  env: Env, chainId: string, token: string, txHash: string, vaultAddress: string,
): Promise<string | null> {
  try {
    if (chainId === 'TRON') {
      const hexHash = txHash.startsWith('0x') ? txHash : `0x${txHash}`;
      const receipt = await rpcPost(`https://rpc.ankr.com/tron_jsonrpc/${env.ANKR_API_KEY}`, 'eth_getTransactionReceipt', [hexHash]);
      const log = (receipt?.logs ?? []).find((l: any) => (l.topics?.[0] || '').toLowerCase() === TRANSFER_TOPIC);
      const fromTopic = log?.topics?.[1] as string | undefined;
      return fromTopic ? await tronHexToBase58(fromTopic) : null;
    }
    if (chainId === 'SOL') {
      const mint = TOKEN_CONFIG.solana[token as keyof typeof TOKEN_CONFIG.solana]?.address;
      if (!mint) return null;
      const tx = await rpcPost(`https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`, 'getTransaction', [txHash, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 }]);
      const pre: any[] = tx?.meta?.preTokenBalances ?? [];
      const post: any[] = tx?.meta?.postTokenBalances ?? [];
      for (const p of pre) {
        if (p.mint !== mint || p.owner === vaultAddress) continue;
        const after = post.find((x) => x.accountIndex === p.accountIndex);
        const preAmt = BigInt(p.uiTokenAmount?.amount || '0');
        const postAmt = BigInt(after?.uiTokenAmount?.amount || '0');
        if (preAmt > postAmt) return p.owner as string;
      }
      return null;
    }
    return null; // EVM 在批量扫描阶段已从 topics[1] 直接解出，不需要这里再查
  } catch (e: any) {
    console.warn(`[VaultReconcile] fromAddress 解析失败 ${chainId}/${token} tx=${txHash}: ${e.message}`);
    return null;
  }
}

/** BSC 与 ETH 共用同一份地址簿（同一把私钥/同一个 EVM 地址），user_deposit_addresses 里只记 chainId='ETH'。 */
function toUserAddressChainId(collectionChainId: string): string {
  return collectionChainId === 'BSC' ? 'ETH' : collectionChainId;
}

export async function backfillMissingCollection(
  env: Env, db: ReturnType<typeof drizzle>,
  c: { chainId: string; token: string; txHash: string; fromAddress: string | null; amountMicro: bigint; toWallet: string },
): Promise<void> {
  const now = Date.now();
  const taskId = genTaskId();
  const amountStr = c.amountMicro.toString();

  const fromAddress = c.fromAddress ?? await resolveFromAddress(env, c.chainId, c.token, c.txHash, c.toWallet);

  let tradeAccountId: string | null = null;
  if (fromAddress) {
    try {
      const rows = await db.select({ userId: userDepositAddresses.userId }).from(userDepositAddresses)
        .where(eq(userDepositAddresses.address, fromAddress)).limit(1).all();
      tradeAccountId = rows[0]?.userId ?? null;
    } catch { /* 查不到不阻塞补账 */ }
  }

  // 日志本身已证明转账成功执行（失败/revert 不会 emit Transfer 事件），直接查一次真实回执把
  // 手续费和真实成交时间也带上——比留空更完整，成本只在"确认漏账"这一笔上出现，不影响
  // 批量扫描的开销。时间必须用链上真实时间，不能用"发现漏账的这一刻"：漏账可能是几天前
  // 发生的，用 now 会让任务列表显示成"刚刚归集"，误导管理员以为是新发生的异常。
  let gasFee: string | null = null;
  let eventTimeMs = now;
  try {
    const verdict = c.chainId === 'SOL' ? await checkSol(env, c.txHash)
      : c.chainId === 'TRON' ? await checkTron(env, c.txHash)
      : await checkEvm(env, c.chainId, c.txHash);
    if (verdict?.gasFee != null) gasFee = verdict.gasFee;
    if (verdict?.blockTimeMs != null) eventTimeMs = verdict.blockTimeMs;
  } catch (e: any) {
    console.warn(`[VaultReconcile] 回执/时间回查失败（gas 留空、时间退化为发现时刻，不阻塞补账）: ${e.message}`);
  }

  const insertTask = db.insert(collectionTasks).values({
    taskId, chainId: c.chainId, token: c.token, source: 'vaultrecon',
    totalWallets: 1, totalAmount: amountStr, successCount: 1, failCount: 0,
    status: 'completed', createdAt: eventTimeMs, updatedAt: eventTimeMs,
  }).onConflictDoNothing();

  const txId = `ct_vaultrecon_${c.txHash.replace(/^0x/, '').slice(0, 10)}`;
  const insertCollectionTransaction = db.insert(collectionTransactions).values({
    txId,
    taskId, tradeAccountId, txHash: c.txHash, fromAddress, toWallet: c.toWallet,
    amount: amountStr, gasFee, status: 'confirmed',
    collectedAt: eventTimeMs, createdAt: eventTimeMs, updatedAt: eventTimeMs,
  }).onConflictDoNothing();

  const disp = toGasDisplay(c.chainId, gasFee);
  const insertGasTransaction = db.insert(gasTransactions).values({
    txId, txHash: c.txHash, chainId: c.chainId, txType: 'collection', token: c.token,
    provider: 'unknown',
    gasCurrency: disp.currency, gasAmount: disp.amount,
    fromAddress, toWallet: c.toWallet, status: 'confirmed',
    tradedAt: eventTimeMs, createdAt: eventTimeMs, updatedAt: eventTimeMs,
  }).onConflictDoNothing();

  // 三张账表必须同成同败。若 collection transaction 已写入而 gas transaction 失败，
  // 下一轮会因 tx_hash 已存在而跳过，形成无法自愈的半条账；D1 batch 提供事务语义。
  await db.batch([insertTask, insertCollectionTransaction, insertGasTransaction]);

  const amountDisplay = (Number(c.amountMicro) / 1e6).toFixed(6);
  const lagMin = Math.round((now - eventTimeMs) / 60000);
  await sendLarkAlert(env,
    `🛡️ 归集对账巡检：发现漏账，已自动补账\n` +
    `链: ${c.chainId}  币种: ${c.token}\n金额: ${amountDisplay}\ntx: ${c.txHash}\n` +
    `from: ${fromAddress ?? '未知（链上解析失败，需人工核对）'}\n` +
    `实际归集时间: ${new Date(eventTimeMs).toISOString()}（发现时已滞后 ${lagMin} 分钟）\n` +
    `任务ID: ${taskId}（对账巡检自动补账，非正常归集流程产生，请人工复核原因）`,
  ).catch(() => {});
}

export async function reconcileCollectionVaultInflows(env: Env): Promise<{ scanned: number; missing: number; backfilled: number }> {
  const out = { scanned: 0, missing: 0, backfilled: 0 };
  if (!env.D1_SAFEHERON_DATABASE || !env.ANKR_API_KEY) return out;
  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const deferredCursorUpdates: CursorUpdate[] = [];
  let safeToAdvanceCursors = true;

  type Candidate = { chainId: string; token: string; txHash: string; fromAddress: string | null; amountMicro: bigint; toWallet: string };
  const candidates: Candidate[] = [];

  const evmVault = env.LB_LD_EVM_ADDRESS;
  if (evmVault) {
    // 🚫 BSC 暂停对账扫描（业务未开 BSC，30 分钟一轮的 eth_getLogs 白烧 Ankr credits），
    // 重开 BSC 时补回 ['bsc', 'BSC'] 即可。
    const chains: Array<['ethereum' | 'bsc', 'ETH' | 'BSC']> = [['ethereum', 'ETH']];
    for (const [cfgKey, chainId] of chains) {
      try {
        const scan = await scanEvmVaultInflows(env, chainId, evmVault, TOKEN_CONFIG[cfgKey]);
        deferredCursorUpdates.push(...scan.cursorUpdates);
        for (const [symbol, list] of Object.entries(scan.inflows)) {
          for (const inf of list) candidates.push({ chainId, token: symbol, txHash: inf.txHash, fromAddress: inf.fromAddress, amountMicro: inf.amountMicro, toWallet: evmVault });
        }
      } catch (e: any) {
        console.error(`[VaultReconcile] EVM ${chainId} scan failed: ${e.message}`, e);
      }
    }
  }

  const tronVault = env.LB_LD_TRON_ADDRESS;
  if (tronVault) {
    try {
      const scan = await scanTronVaultInflows(env, tronVault);
      deferredCursorUpdates.push(...scan.cursorUpdates);
      for (const [symbol, list] of Object.entries(scan.inflows)) {
        for (const inf of list) candidates.push({ chainId: 'TRON', token: symbol, txHash: inf.txHash, fromAddress: inf.fromAddress, amountMicro: inf.amountMicro, toWallet: tronVault });
      }
    } catch (e: any) {
      console.error(`[VaultReconcile] TRON scan failed: ${e.message}`, e);
    }
  }

  const solVault = await resolveSolVaultAddress(env);
  if (solVault) {
    try {
      const scan = await scanSolVaultInflows(env, solVault);
      deferredCursorUpdates.push(...scan.cursorUpdates);
      for (const [symbol, list] of Object.entries(scan.inflows)) {
        for (const inf of list) candidates.push({ chainId: 'SOL', token: symbol, txHash: inf.txHash, fromAddress: inf.fromAddress, amountMicro: inf.amountMicro, toWallet: solVault });
      }
    } catch (e: any) {
      console.error(`[VaultReconcile] SOL scan failed: ${e.message}`, e);
    }
  }

  out.scanned = candidates.length;

  for (const c of candidates) {
    if (c.amountMicro < DUST_FLOOR_MICRO) continue;

    let existing: Array<{ txId: string }>;
    try {
      existing = await db.select({ txId: collectionTransactions.txId }).from(collectionTransactions)
        .where(eq(collectionTransactions.txHash, c.txHash)).limit(1).all();
    } catch (e: any) {
      console.error(`[VaultReconcile] 查重失败 tx=${c.txHash}: ${e.message}`, e);
      safeToAdvanceCursors = false;
      continue; // 查重本身失败时不敢补账（宁可漏检下轮重试，也不能对着不确定的状态重复插入）
    }
    if (existing.length > 0) continue; // 账本已有对应记录，健康

    out.missing++;
    console.warn(`[VaultReconcile] ⚠️ 发现漏账：${c.chainId}/${c.token} tx=${c.txHash} amountMicro=${c.amountMicro}`);
    try {
      await backfillMissingCollection(env, db, c);
      out.backfilled++;
    } catch (e: any) {
      console.error(`[VaultReconcile] 补账失败 ${c.chainId}/${c.token} tx=${c.txHash}: ${e.message}`, e);
      safeToAdvanceCursors = false;
    }
  }

  // 游标是本轮对账的“提交点”，必须晚于 D1 核对/补账。过去扫描阶段先写游标，Worker 若在
  // 链上交易已读到、D1 明细尚未写入之间被终止，下一轮会从新游标之后继续，漏账永久消失。
  // 任一查重或补账失败时整批不推进，下一轮重复扫描；tx_hash 唯一查重保证重试不会重复记账。
  if (safeToAdvanceCursors) {
    for (const update of deferredCursorUpdates) await env.stateStore?.put(update.key, update.value);
  } else if (deferredCursorUpdates.length) {
    console.warn(`[VaultReconcile] 本轮存在未完成核对，保留 ${deferredCursorUpdates.length} 个链上游标供下轮重试`);
  }

  return out;
}
