/**
 * Platform Payout Service — 平台钱包 MUSD 发放 / 用户 MUSD 扣收（§4.4 / §4.6 / §4.7 / §2.3）
 *
 * 两个核心原语，复用于交易结算、代理返佣、活动奖励：
 *   - payoutMusdFromPlatform  : 平台钱包(Safeheron 签名) → 用户 Solana 子地址（发放）
 *   - chargeMusdToPlatform     : 用户 Solana 子地址(Privy 签名) → 平台钱包（扣收）
 *
 * 签名权责（§2.3 红线，代码层强制）：
 *   - 平台钱包转出 → Safeheron（payoutMusdFromPlatform 内 assertPlatformWalletSigner）
 *   - 用户子地址转出 → Privy（chargeMusdToPlatform 内 assertUserAddressSigner）
 */

import type { Env } from '../index';
import {
  PlatformWalletType,
  getPlatformWallet,
  assertPlatformWalletSigner,
  assertUserAddressSigner,
} from './platform-wallet';
import { transferMusd, getUserMusdWallet } from './musd';
import { createTransactionService } from './safeheron/transaction.service';
import { createMpcSignEd25519, pollMpcSignSig, isMpcSignNotEnabled } from './safeheron/mpcsign.service';
import { recordMusdTx } from './musd-tx-log';

/** MUSD 监控页「交易记录」type 分类，跟 classifyMusdTxTypes 里按平台钱包地址分类的规则对齐 */
function payoutTypeForWallet(walletType: PlatformWalletType): 'issue' | 'agent_rebate' | 'activity' {
  if (walletType === PlatformWalletType.MUSD_AGENT) return 'agent_rebate';
  if (walletType === PlatformWalletType.MUSD_ACTIVITY) return 'activity';
  return 'issue'; // musd_manager / musd_ld
}

/** 微单位(6 位精度) bigint → Safeheron 人类可读金额字符串 */
function toHumanAmount(baseUnits: bigint): string {
  return (Number(baseUnits) / 1_000_000).toFixed(6);
}

function normalizeToBaseUnits(amount: bigint | string): bigint {
  if (typeof amount === 'bigint') return amount;
  // 字符串：支持「微单位整数」或「人类可读小数」两种；含小数点按人类可读解析
  if (amount.includes('.')) return BigInt(Math.round(parseFloat(amount) * 1_000_000));
  return BigInt(amount);
}

export interface PayoutResult { txHash: string; walletType: PlatformWalletType; toAddress: string; }
export interface ChargeResult { txHash: string; walletType: PlatformWalletType; fromUser: string; }

/** 广播时 blockhash 已过期（MPC 审批/轮询耗时超过 ~60-90s 窗口）——外层换新 blockhash 重签一次 */
class BlockhashExpiredError extends Error {}

const MUSD_MINT_ADDR = 'MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd';
const MEMO_PROGRAM_ID_ADDR = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr';

/**
 * 平台金库发放 MUSD（自拼交易 + 链上 memo + Safeheron MPC Sign Ed25519 签名）。
 *
 * 与托管转账路径的区别：交易由我们自己拼（SPL transfer + Memo Program），
 * Safeheron 只负责对序列化 message 做 Ed25519 托管签名，广播走 Ankr。
 * faucet 本地签作 fee payer + ATA 租金，金库地址只作 token authority。
 *
 * 幂等设计（无 KV/D1，靠两层确定性）：
 *   1. customerRefId 由 txKey 确定派生 → 崩溃重试撞 9001 时从 Safeheron 取回
 *      原 message + 原签名（pollMpcSignSig 返回记录里的 dataHex），不产生第二份签名；
 *   2. Ed25519 签名确定性（同 key 同 message 同 sig）→ 重试重建出的交易签名（txHash）
 *      与上次完全一致，广播前先查 getSignatureStatuses，已落地直接返回；
 *      即使重复广播，Solana 也按签名去重。
 * 仅当 blockhash 过期需换新 message 重签时才启用新 customerRefId（_rN 后缀）。
 *
 * 9001 复用取回的旧 message 若 blockhash
 * 已过期，广播必败——若所有 customerRefId 槽位都被过期签名占满，同 txKey 的每轮
 * 重试都秒败、永不自愈。因此复用签名在广播前先 isBlockhashValid 校验，过期直接
 * 推进 attempt 换新槽位重签（过期 message 永不可能落链，弃之无双发风险；弃前仍
 * 先查 getSignatureStatuses 兜底），MAX_ATTEMPTS=4 保证总能轮到一次新鲜 create。
 */
export async function payoutMusdWithMemoMpcSign(
  env: Env,
  params: {
    txKey: string;             // 幂等根：customerRefId 从它派生
    sourceAccountKey: string;  // Safeheron vault accountKey（= 平台钱包 safeheronWalletId）
    vaultAddress: string;      // 金库 Solana 地址（token authority）
    toAddress: string;         // 用户 MUSD 子地址
    baseUnits: bigint;         // MUSD 微单位
    memo: string;              // 上链的业务明细（Memo Program，≤566 字节）
  },
): Promise<string> {
  const MAX_ATTEMPTS = 4;
  for (let attempt = 1; ; attempt++) {
    try {
      return await mpcSignPayoutAttempt(env, params, attempt);
    } catch (err) {
      if (err instanceof BlockhashExpiredError && attempt < MAX_ATTEMPTS) {
        console.warn(`[MpcPayout] ${params.txKey} attempt ${attempt} blockhash 过期，换新 blockhash 重签 (attempt ${attempt + 1})`);
        continue;
      }
      throw err;
    }
  }
}

async function mpcSignPayoutAttempt(
  env: Env,
  p: { txKey: string; sourceAccountKey: string; vaultAddress: string; toAddress: string; baseUnits: bigint; memo: string },
  attempt: number,
): Promise<string> {
  const {
    PublicKey, VersionedTransaction, VersionedMessage, TransactionMessage, TransactionInstruction, Keypair,
  } = await import('@solana/web3.js');
  const {
    getAssociatedTokenAddressSync, createTransferInstruction,
    createAssociatedTokenAccountIdempotentInstruction, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  } = await import('@solana/spl-token');
  const bs58 = (await import('bs58')).default;

  if (!env.SOLANA_FAUCET_PRIVATE_KEY) throw new Error('SOLANA_FAUCET_PRIVATE_KEY not configured – required as fee payer for MPC Sign payout');
  if (!env.ANKR_API_KEY) throw new Error('ANKR_API_KEY not configured – required for MPC Sign payout broadcast');
  const faucet = Keypair.fromSecretKey(bs58.decode(env.SOLANA_FAUCET_PRIVATE_KEY));
  const rpcUrl = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;
  const rpc = async (method: string, rpcParams: unknown[]): Promise<any> => {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: rpcParams }),
    });
    return res.json();
  };

  const vaultPubkey = new PublicKey(p.vaultAddress);
  const destPubkey = new PublicKey(p.toAddress);
  const mintPubkey = new PublicKey(MUSD_MINT_ADDR);
  const sourceATA = getAssociatedTokenAddressSync(mintPubkey, vaultPubkey);
  const destATA = getAssociatedTokenAddressSync(mintPubkey, destPubkey);

  // 与 handlePrivyTransfer 同款：ATA 无条件幂等预置（消 TOCTOU 竞态），faucet 承担租金
  const instructions: InstanceType<typeof TransactionInstruction>[] = [
    createAssociatedTokenAccountIdempotentInstruction(faucet.publicKey, sourceATA, vaultPubkey, mintPubkey, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID),
    createAssociatedTokenAccountIdempotentInstruction(faucet.publicKey, destATA, destPubkey, mintPubkey, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID),
    createTransferInstruction(sourceATA, destATA, vaultPubkey, p.baseUnits),
  ];
  const memoBytes = Buffer.from(p.memo, 'utf-8');
  if (memoBytes.length > 0) {
    instructions.push(new TransactionInstruction({
      keys: [{ pubkey: vaultPubkey, isSigner: true, isWritable: false }],
      programId: new PublicKey(MEMO_PROGRAM_ID_ADDR),
      data: memoBytes.length > 566 ? memoBytes.subarray(0, 566) : memoBytes,
    }));
  }

  const blockhashData = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  const recentBlockhash = blockhashData.result?.value?.blockhash;
  if (!recentBlockhash) throw new Error(`Failed to fetch blockhash: ${JSON.stringify(blockhashData)}`);

  const message = new TransactionMessage({ payerKey: faucet.publicKey, instructions, recentBlockhash }).compileToV0Message();
  const dataHex = Buffer.from(message.serialize()).toString('hex');

  // customerRefId 确定派生：同 txKey 重试命中 9001 → 复用 Safeheron 已存的原 message+签名
  const customerRefId = attempt === 1 ? `mpc_${p.txKey}` : `mpc_${p.txKey}_r${attempt}`;
  const { txKey: shTxKey, reused } = await createMpcSignEd25519(env, {
    customerRefId,
    sourceAccountKey: p.sourceAccountKey,
    dataHex,
    note: p.memo,
  });
  console.log(`[MpcPayout] ${p.txKey} mpcsign ${reused ? 'reused(9001)' : 'created'} shTxKey=${shTxKey} attempt=${attempt}`);

  const { sigHex, dataHex: signedDataHex } = await pollMpcSignSig(env, shTxKey);

  // 一律以 Safeheron 记录里的被签数据重建交易：9001 复用时它是「上次的」message
  // （含上次的 blockhash），与签名严格一致；非复用时与本次 dataHex 相同。
  const signedMessage = VersionedMessage.deserialize(Buffer.from(signedDataHex, 'hex'));
  const tx = new VersionedTransaction(signedMessage);
  tx.addSignature(vaultPubkey, Buffer.from(sigHex, 'hex'));
  tx.sign([faucet]);

  // 交易签名 = fee payer(faucet) 的签名；Ed25519 确定性 ⇒ 跨重试稳定，可用于查重
  const txHash = bs58.encode(tx.signatures[0]!);
  const statusResp = await rpc('getSignatureStatuses', [[txHash], { searchTransactionHistory: true }]);
  const prior = statusResp.result?.value?.[0];
  if (prior && !prior.err) {
    console.log(`[MpcPayout] ${p.txKey} tx ${txHash} already landed (${prior.confirmationStatus}), idempotent return`);
    return txHash;
  }
  

  // 9001 复用的旧 message 可能带已过期的 blockhash（上轮广播失败遗留），广播必败；
  // 未落链（上面已查）+ blockhash 失效 ⇒ 这份签名永不可能落链，安全弃掉换槽位重签。
  // 校验仅对复用签名做：新鲜 create 的 blockhash 刚取的，查询节点滞后反而会误杀。
  if (reused) {
    const bhResp = await rpc('isBlockhashValid', [signedMessage.recentBlockhash, { commitment: 'processed' }]);
    if (bhResp.result?.value === false) {
      throw new BlockhashExpiredError(`reused message blockhash ${signedMessage.recentBlockhash} no longer valid`);
    }
  }

  const broadcast = await rpc('sendTransaction', [
    Buffer.from(tx.serialize()).toString('base64'),
    { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' },
  ]);
  if (broadcast.error) {
    const msg: string = broadcast.error.message || JSON.stringify(broadcast.error);
    if (/[Bb]lockhash not found/.test(msg)) throw new BlockhashExpiredError(msg);
    if (/already been processed/i.test(msg)) return txHash;
    throw new Error(`[MpcPayout] broadcast failed: ${msg}`);
  }
  console.log(`[MpcPayout] ✅ ${p.txKey} broadcast tx=${broadcast.result} memoLen=${memoBytes.length}`);
  return broadcast.result as string;
}

/**
 * 平台钱包发放 MUSD 给用户（Safeheron 签名）。
 * 用于：交易盈利(musd_ld)、代理返佣(musd_agent)、活动奖励(musd_activity)。
 *
 * @param walletType  发放来源平台钱包（musd_ld | musd_agent | musd_activity）
 * @param amount      MUSD 微单位或人类可读金额
 * @param note        交易备注（审计）
 */
export async function payoutMusdFromPlatform(
  env: Env,
  walletType: PlatformWalletType,
  tradeAccountId: string,
  amount: bigint | string,
  note?: string,
  txKey?: string,   // 幂等键：同 txKey 重复调用直接返回已有交易（防 Java 重试双发）
): Promise<PayoutResult> {
  const baseUnits = normalizeToBaseUnits(amount);
  if (baseUnits <= 0n) throw new Error('payout amount must be > 0');

  // §2.3 红线：平台钱包转出必须 Safeheron 签名
  assertPlatformWalletSigner(walletType, 'safeheron');

  const wallet = await getPlatformWallet(env, walletType);
  // 平台钱包必须已 provision 独立 Safeheron 托管（safeheronWalletId + address）。
  const walletId = wallet?.safeheronWalletId;
  const fromAddress = wallet?.address;
  if (!walletId || !fromAddress) {
    throw new Error(`平台钱包 ${walletType} 未配置 Safeheron 托管(safeheronWalletId/address)，请先 provision 并落库`);
  }

  const user = await getUserMusdWallet(env, tradeAccountId);
  if (!user) throw new Error(`No Privy Solana wallet found for tradeAccountId=${tradeAccountId}`);

  // ── 优先走 MPC Sign 路径（自拼交易，Java 传的 memo/明细上链）──
  // 开关：MPC_SIGN_PAYOUT_ENABLED=true。Safeheron 未开通 policy（9028）时自动回落
  // 托管转账（链上无 memo）；一旦签名请求已创建成功则不再回落（避免双发），直接抛错
  // 交由上游以同 txKey 重试 —— customerRefId 幂等会恢复同一笔。
  //
  // 串道防双发：同 txKey 若已在托管路径建过单（如上次 9028 回落后 Java 超时重试，
  // 期间 policy 恰好开通/flag 翻转），必须继续走托管路径的 D1 幂等续单，
  // 不能让 MPC 路径对同一笔业务再发第二笔。
  let custodialRowExists = false;
  if (txKey && env.D1_SAFEHERON_DATABASE) {
    const { drizzle } = await import('drizzle-orm/d1');
    const { eq } = await import('drizzle-orm');
    const schema = await import('../database/safeheron-schema');
    const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
    const existing = await db
      .select({ txKey: schema.safeheronTransactions.txKey })
      .from(schema.safeheronTransactions)
      .where(eq(schema.safeheronTransactions.txKey, txKey))
      .limit(1);
    custodialRowExists = existing.length > 0;
    if (custodialRowExists) {
      console.log(`[Payout] txKey=${txKey} 已有托管路径记录，跳过 MPC Sign 走托管幂等续单`);
    }
  }
  if (env.MPC_SIGN_PAYOUT_ENABLED === 'true' && !custodialRowExists) {
    const memoText = note ?? `Payout from ${walletType} to ${tradeAccountId}`;
    const mpcTxKey = txKey ?? crypto.randomUUID().replace(/-/g, '');
    try {
      const txHash = await payoutMusdWithMemoMpcSign(env, {
        txKey: mpcTxKey,
        sourceAccountKey: walletId,
        vaultAddress: fromAddress,
        toAddress: user.address,
        baseUnits,
        memo: memoText,
      });
      console.log(`[Payout] ${walletType}(MPC Sign) → user=${user.address} amount=${baseUnits} tx=${txHash} memo 已上链`);
      // ⚠️ 这条 MPC Sign 直发路径广播成功后从不落 musd_transactions（既不写 safeheron_transactions
      // ——见 payoutMusdWithMemoMpcSign 顶部注释，也没有调用方在拿到 txHash 后补记）：MUSD 监控页
      // 「累计发放/持有列表」会永久少算这笔，账实不符（2026-07-10 实测：一笔卡壳重签后成功广播的
      // 结算发放，链上/Java 两边都确认成功，musd_transactions 里却完全查不到）。此处补上，状态先记
      // on_chain_confirming，交给 confirmPendingMusdTxs 按签名查链上终态 + 回填 gasFee，跟其他广播
      // 路径（musd.ts 各铸造/销毁函数）记账口径一致。record 失败只打日志，不影响已经成功的资金操作。
      await recordMusdTx(env, {
        signature: txHash,
        fromAddress,
        toAddress: user.address,
        amountMicro: baseUnits,
        type: payoutTypeForWallet(walletType),
      }).catch((e: any) => console.error(`[Payout] recordMusdTx failed tx=${txHash}: ${e.message}`, e));
      return { txHash, walletType, toAddress: user.address };
    } catch (err) {
      if (isMpcSignNotEnabled(err)) {
        console.warn(`[Payout] MPC Sign policy 未开通(9028)，回落 Safeheron 托管转账（链上无 memo）txKey=${mpcTxKey}`);
      } else {
        throw err;
      }
    }
  }

  const txService = createTransactionService(env);
  const tx = await txService.createTransaction({
    ...(txKey ? { txKey } : {}),
    walletId,
    fromAddress,
    toAddress: user.address,
    amount: toHumanAmount(baseUnits),
    coin: 'MUSD_SPLTOKEN_SOLANA_MAINNET',
    chainType: 'SOL',
    note: note ?? `Payout from ${walletType} to ${tradeAccountId}`,
  });

  console.log(`[Payout] ${walletType}(Safeheron) → user=${user.address} amount=${baseUnits} txKey=${tx.txKey}`);
  return { txHash: tx.txHash ?? tx.txKey, walletType, toAddress: user.address };
}

/**
 * 用户扣收 MUSD 至平台钱包（Privy 签名）。
 * 用于：交易亏损/手续费/库存费 → musd_ld。
 *
 * @param walletType     扣收目标平台钱包（musd_ld）
 * @param amount         MUSD 微单位或人类可读金额
 * @param relatedOrderId 关联结算单号（落回收任务供管理后台展示）
 */
export async function chargeMusdToPlatform(
  env: Env,
  walletType: PlatformWalletType,
  tradeAccountId: string,
  amount: bigint | string,
  relatedOrderId?: string | null,
): Promise<ChargeResult> {
  const baseUnits = normalizeToBaseUnits(amount);
  if (baseUnits <= 0n) throw new Error('charge amount must be > 0');

  // §2.3 红线：用户子地址转出必须 Privy 签名
  assertUserAddressSigner('privy', `用户扣收至 ${walletType}`);

  const wallet = await getPlatformWallet(env, walletType);
  const destAddress = wallet?.address;
  if (!destAddress) {
    throw new Error(`平台钱包 ${walletType} 未配置地址，请先初始化 /admin/platform-wallets/init`);
  }

  const txHash = await transferMusd(env, baseUnits, tradeAccountId, destAddress, relatedOrderId);
  console.log(`[Charge] user=${tradeAccountId}(Privy) → ${walletType}(${destAddress}) amount=${baseUnits} txHash=${txHash}`);
  return { txHash, walletType, fromUser: tradeAccountId };
}
