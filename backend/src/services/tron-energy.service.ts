/**
 * Tron Energy Service
 *
 * 管理 Tron 链上的 Energy 和带宽：
 *   - checkEnergy       — 查询地址 Energy / 带宽状态
 *   - delegateEnergy    — 从平台钱包质押 TRX，代理 Energy 给用户地址
 *   - undelegateEnergy  — 归集完成后收回代理
 *   - ensureEnergy      — 归集前自动补充 Energy（优先代理，不足则租赁，见 ./energy-rental.ts：
 *                         CatFee 主用 / TronSave 备用）
 *
 * TRC-20 Transfer 每笔约消耗 65,000 Energy + 268 bytes 带宽
 */

import type { Env } from '../index';
import { recordTronGridError } from '../utils/api-usage-tracker';

const TRONGRID_BASE = 'https://api.trongrid.io';
export const TRC20_TRANSFER_ENERGY = 65_000;
// 收款方从未持有过该 TRC-20（token 账户不存在）时，首笔转入要给对方创建存储，
// 能量消耗翻倍（USDT triggerconstantcontract 实测 130,285，其中动态惩罚占 100,635——
// 惩罚随 USDT 合约热度浮动，不能按实测值顶格租）。按 65k 租会在 6.5 万处 Out of Energy：
// 交易 FAILED 且烧掉 fee_limit 内的 TRX（2026-07-19 新 TRON 归集金库两笔实败）。
export const TRC20_TRANSFER_ENERGY_NEW_RECIPIENT = 131_000;
// TriggerSmartContract 实测消耗 ~338 bytes（2026-07-19 失败归集回执），268 偏乐观会误判"够用"
const TRC20_TRANSFER_BANDWIDTH = 350;
const FREE_BANDWIDTH_PER_DAY = 600;

export interface EnergyStatus {
  address: string;
  energy: number;
  bandwidth: number;
  energyRequired: number;
  bandwidthRequired: number;
  hasEnoughEnergy: boolean;
  hasEnoughBandwidth: boolean;
  hasEnough: boolean;
}

interface TronGridAccountResource {
  EnergyLimit?: number;
  EnergyUsed?: number;
  NetLimit?: number;
  NetUsed?: number;
  freeNetLimit?: number;
  freeNetUsed?: number;
}

/**
 * 查询地址 Energy / 带宽状态
 */
export async function checkEnergy(address: string, env: Env): Promise<EnergyStatus> {
  const apiKey = env.TRONGRID_API_KEY ?? '';
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (apiKey) headers['TRON-PRO-API-KEY'] = apiKey;

  // 资源查询走节点原生 POST /wallet/getaccountresource。
  // ⚠️ 此前用的 GET /v1/accounts/{addr}/resources 在 TronGrid 上并不存在（任何地址都 404），
  // 叠加 404 分支乐观返回 hasEnoughBandwidth=true，带宽检查形同虚设——带宽/TRX 双空的地址
  // 照样广播，被节点拒 BANDWITH_ERROR（2026-07-19 归集实败）。
  const base = env.ANKR_API_KEY ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}` : TRONGRID_BASE;
  const res = await fetch(`${base}/wallet/getaccountresource`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ address, visible: true }),
  });

  if (!res.ok) {
    console.error(`[TronEnergy] checkEnergy failed for ${address}: ${res.status}`);
    if (env.D1_SAFEHERON_DATABASE) recordTronGridError(env.D1_SAFEHERON_DATABASE).catch(() => {});
    // 查询失败按「资源不足」保守处理：调用方会走赞助补 TRX 兜底，宁可多花 2 TRX
    // 也不要广播一笔注定被节点拒的交易（失败还会烧掉发送方资源）。
    return {
      address,
      energy: 0,
      bandwidth: 0,
      energyRequired: TRC20_TRANSFER_ENERGY,
      bandwidthRequired: TRC20_TRANSFER_BANDWIDTH,
      hasEnoughEnergy: false,
      hasEnoughBandwidth: false,
      hasEnough: false,
    };
  }

  const data = await res.json() as TronGridAccountResource;
  const energyLimit = data.EnergyLimit ?? 0;
  const energyUsed = data.EnergyUsed ?? 0;
  const availableEnergy = Math.max(0, energyLimit - energyUsed);

  const netLimit = data.NetLimit ?? 0;
  const netUsed = data.NetUsed ?? 0;
  const freeNet = Math.max(0, (data.freeNetLimit ?? FREE_BANDWIDTH_PER_DAY) - (data.freeNetUsed ?? 0));
  const availableBandwidth = Math.max(0, netLimit - netUsed) + freeNet;

  const hasEnoughEnergy = availableEnergy >= TRC20_TRANSFER_ENERGY;
  const hasEnoughBandwidth = availableBandwidth >= TRC20_TRANSFER_BANDWIDTH;

  return {
    address,
    energy: availableEnergy,
    bandwidth: availableBandwidth,
    energyRequired: TRC20_TRANSFER_ENERGY,
    bandwidthRequired: TRC20_TRANSFER_BANDWIDTH,
    hasEnoughEnergy,
    hasEnoughBandwidth,
    hasEnough: hasEnoughEnergy && hasEnoughBandwidth,
  };
}

/**
 * 代理 Energy：平台归集钱包质押 TRX → 代理给用户地址
 *
 * 需要平台 TRON 私钥签名（TRON_SPONSOR_PRIVATE_KEY）
 */
export async function delegateEnergy(
  fromAddress: string,
  toAddress: string,
  trxAmount: number,
  env: Env,
): Promise<string> {
  const base = env.ANKR_API_KEY ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}` : TRONGRID_BASE;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  // 构建 DelegateResource 交易
  const res = await fetch(`${base}/wallet/delegateresource`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      owner_address: fromAddress,
      receiver_address: toAddress,
      balance: trxAmount * 1_000_000,  // TRX → SUN
      resource: 'ENERGY',
      lock: false,
      visible: true,
    }),
  });

  if (!res.ok) {
    throw new Error(`[TronEnergy] delegateEnergy failed: ${res.status}`);
  }

  const tx = await res.json() as { txID?: string; Error?: string };
  if (tx.Error) throw new Error(`[TronEnergy] ${tx.Error}`);

  // 实际签名广播需要私钥（此处返回 txID，签名由调用方处理）
  return tx.txID ?? '';
}

/**
 * 收回代理的 Energy
 */
export async function undelegateEnergy(
  fromAddress: string,
  toAddress: string,
  env: Env,
): Promise<string> {
  const base = env.ANKR_API_KEY ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}` : TRONGRID_BASE;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };

  const res = await fetch(`${base}/wallet/undelegateresource`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      owner_address: fromAddress,
      receiver_address: toAddress,
      balance: 0,   // 收回全部
      resource: 'ENERGY',
      visible: true,
    }),
  });

  if (!res.ok) {
    throw new Error(`[TronEnergy] undelegateEnergy failed: ${res.status}`);
  }

  const tx = await res.json() as { txID?: string; Error?: string };
  if (tx.Error) throw new Error(`[TronEnergy] ${tx.Error}`);
  return tx.txID ?? '';
}

/**
 * 归集前自动补充 Energy
 *
 * 策略：
 *   1. 余额 >= 租赁最低门槛 → 调用 rentEnergyWithFallback()（CatFee 主用，TronSave 备用）
 *   2. 余额极小（< $1）→ 直接充 TRX（Gas Station 转账）
 *   3. 已有足够 Energy → 不处理
 */
export async function ensureEnergyForCollection(
  userAddress: string,
  env: Env,
  energyAmount: number = TRC20_TRANSFER_ENERGY,
): Promise<{ action: 'none' | 'rented' | 'trx_sent'; energyReady: boolean; txHash?: string; costTrxSun?: string; provider?: 'catfee' | 'tronsave' }> {
  const status = await checkEnergy(userAddress, env);

  // 已有足够能量（覆盖目标额度）→ 不处理
  if (status.energy >= energyAmount) {
    return { action: 'none', energyReady: true };
  }

  // 只租缺口部分，避免对已有能量重复付费
  const need = energyAmount - status.energy;

  // 动态 import 避免循环依赖
  const { rentEnergyWithFallback } = await import('./energy-rental');

  try {
    // 主用 CatFee，下单失败/被拒/未配置 Key 时自动降级 TronSave；租期 1 小时足够
    // 覆盖一次 approve + 桥接/归集
    const result = await rentEnergyWithFallback({
      toAddress: userAddress,
      energyAmount: need,
      durationHours: 1,
      env,
    });
    console.log(`[TronEnergy] Rented ${need} energy for ${userAddress} via ${result.provider}, orderId=${result.orderId}, costTRX=${result.costTRX}`);
    const costTrxSun = result.costTRX != null ? String(Math.round(parseFloat(result.costTRX) * 1_000_000)) : undefined;

    // 供应商“下单成功”不代表资源已同步到链上。过早广播会在实际 Energy 尚未到账时
    // 直接 OUT_OF_ENERGY 并烧掉地址上的 TRX；以链上 getaccountresource 为最终准绳。
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 3_000));
      const delivered = await checkEnergy(userAddress, env).catch(() => null);
      if ((delivered?.energy ?? 0) >= energyAmount) {
        return { action: 'rented', energyReady: true, txHash: result.orderId, costTrxSun, provider: result.provider };
      }
    }

    console.warn(`[TronEnergy] Rental order accepted but energy not delivered yet for ${userAddress}: target=${energyAmount}`);
    return { action: 'rented', energyReady: false, txHash: result.orderId, costTrxSun, provider: result.provider };
  } catch (e) {
    // 两家供应商均租赁失败不降级发 TRX 自烧：自烧 ~15 TRX/笔，比租赁贵 3 倍，
    // 且余额不足时兜底会连带掏空 Gas 水龙头。本轮跳过该地址即可——币留在
    // 用户子地址（平台托管，无风险），供应商余额恢复后下一轮巡检自动重试。
    console.error('[TronEnergy] Rental failed (CatFee + TronSave), skip this round:', e);
    return { action: 'none', energyReady: false };
  }
}

/**
 * 激活 + 补带宽 TRX：给「未激活」的子地址发一笔小额 TRX。
 *
 *  1. TronSave 对「未激活地址」直接拒租能量（TSAS:466 RECEIVER_ADDRESS_NOT_ACTIVE），
 *     所以必须先激活账户、再租能量 —— 本函数须在 ensureEnergyForCollection 之前调用。
 *  2. 未激活账户没有任何免费带宽，TRC-20 转账既缺能量又缺带宽，根本发不出。
 *  发送方（sponsor）转入 TRX 即可激活账户；激活后账户获得每日免费带宽（600，>一次 TRC-20 的 268）。
 *
 * 判定用 getaccount 的「账户是否存在」直接判激活（不依赖 checkEnergy —— 它在 404 时会乐观地
 * 返回 hasEnoughBandwidth=true，导致未激活账户被误判为「无需补」而漏发）。
 * 已激活账户零开销返回。
 */
export interface SponsorTransferResult {
  sent: boolean;
  txHash?: string;
  provider?: string;
  accountKey?: string;
  accountName?: string;
  fromAddress?: string;
  status?: 'packing_success' | 'on_chain_confirming';
}

export async function ensureBandwidthTrx(
  userAddress: string,
  env: Env,
  trxSun: number = 100_000, // 0.1 TRX：账户激活（有 TRX 余额即激活，不消耗；激活费 1.1 TRX 由发送方 sponsor 支付）
): Promise<SponsorTransferResult> {
  // 直接查账户是否已激活：未激活账户 getaccount 返回空对象 {}。
  const base = env.ANKR_API_KEY ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}` : TRONGRID_BASE;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  try {
    const res = await fetch(`${base}/wallet/getaccount`, {
      method: 'POST', headers, body: JSON.stringify({ address: userAddress, visible: true }),
    });
    const acc = await res.json() as any;
    if (acc && Object.keys(acc).length > 0) {
      // 已激活 → 有每日免费带宽，TRC-20 转账无需额外补 TRX
      return { sent: false };
    }
  } catch (e: any) {
    console.warn(`[TronEnergy] ensureBandwidthTrx 激活检查失败 ${userAddress}（按未激活处理，尝试补 TRX）: ${e.message}`, e);
  }

  return sendSponsorTrx(userAddress, trxSun, env, '激活账户');
}

/** TRON Base58Check → 41 前缀 21-byte hex（Privy tron_sendTransaction 要求的地址格式） */
function tronBase58ToHex41(addr: string): string {
  return `41${tronBase58ToHex20(addr)}`;
}

/** TRON Base58Check → 20-byte EVM 兼容 hex（用于 ABI 参数编码） */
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

/**
 * 赞助钱包 → 用户地址转 TRX（激活 / 补带宽共用底座）。
 * result 标志才是广播被接受的真值——被节点拒绝时仍会返回带 txID 的对象，不能只取 txid。
 *
 * 签名方式（2026-08-14 方案二起）：
 *   1. 优先走 Safeheron 钱包 B（SAFEHERON_TRON_ACTIVATE_WALLET_ID/ADDRESS，激活专用，
 *      无白名单以金额限额约束，独立 API Co-Signer 凭证）经 /v3/transactions/create 转出 TRX。
 *   2. 未配置钱包 B 时回退 Privy server sign —— Privy-Tron Gas Wallet（PRIVY_TRON_GAS_WALLET_ID，兼容旧方案一）。
 *   3. 都未配置时回退 web3 私钥（TRON_SPONSOR_PRIVATE_KEY）经 TronWeb 直发。
 */
async function sendSponsorTrx(
  userAddress: string,
  trxSun: number,
  env: Env,
  purpose: string,
): Promise<SponsorTransferResult> {
  const sfActivateWalletId = (env as any).SAFEHERON_TRON_ACTIVATE_WALLET_ID as string | undefined;
  const sfActivateWalletAddr = (env as any).SAFEHERON_TRON_ACTIVATE_WALLET_ADDRESS as string | undefined;

  // ── 优先：Safeheron 钱包 B（激活专用，方案二）────────────────────────────
  if (sfActivateWalletId && sfActivateWalletAddr) {
    try {
      // 凭证选择：prod 用主交易凭证（createTransactionService，钱包 B 属主工作空间/主账户）；
      // test/dev 用隔离的 Gas 专用凭证（createGasTransactionService）。
      //   test 的 SAFEHERON_GAS_* 与 SAFEHERON_TRON_ACTIVATE 同属测试账户组（可与主账户隔离控制）；
      //   prod 的钱包 B（Mullet TRX Activate）与主账户共享主凭证，走 createTransactionService。
      const { createTransactionService, createGasTransactionService } = await import('./safeheron/transaction.service');
      const isProd = (env as any).NODE_ENV === 'production';
      const txService = isProd ? createTransactionService(env) : createGasTransactionService(env);
      const amount = (trxSun / 1_000_000).toFixed(6);
      const sfResult = await txService.createTransaction({
        walletId: sfActivateWalletId,
        fromAddress: sfActivateWalletAddr,
        toAddress: userAddress,
        amount,
        coin: 'TRX',
        chainType: 'TRON',
        note: `Gas sponsor activate ${userAddress}`,
        // 地址激活是一次性动作；固定 customerRefId 可在“Safeheron 已受理但响应丢失”时
        // 安全恢复原交易，不能用 Date.now() 让重试变成第二笔转账。
        txKey: `tron_activate_${userAddress}`.slice(0, 60),
      });
      console.log(`[TronEnergy] ${purpose}（Safeheron 钱包 B ${sfActivateWalletAddr.slice(0, 8)}…）：sent ${trxSun / 1e6} TRX to ${userAddress}, txKey=${sfResult.txKey}`);
      return {
        sent: true,
        txHash: sfResult.txKey,
        provider: 'safeheron-gas-service',
        accountKey: 'safeheron-activation-gas-wallet',
        accountName: 'Safeheron Activation Gas Wallet',
        fromAddress: sfActivateWalletAddr,
        status: 'packing_success',
      };
    } catch (e: any) {
      console.error(`[TronEnergy] ${purpose}（Safeheron 钱包 B）TRX transfer failed:`, e?.message ?? e);
      // 失败不阻断，回退到 web3 私钥
    }
  }

  // ── 兼容旧方案一：Privy server sign（Privy-Tron Gas Wallet）──────────────
  // ⚠️ 2026-08-14 方案二（MULLET-DEC-GAS-001）已废弃：TRX 全部存放于 Safeheron，
  //    激活 sponsor 统一走 Safeheron 钱包 B。Privy-Tron Gas Wallet 不再参与激活，
  //    此分支注释保留（如需回滚方案一可恢复）。
  // const privyWalletId = (env as any).PRIVY_TRON_GAS_WALLET_ID as string | undefined;
  // const privyWalletAddr = (env as any).PRIVY_TRON_GAS_WALLET_ADDRESS as string | undefined;
  // if (privyWalletId && privyWalletAddr) {
  //   try {
  //     const { PrivyClient } = await import('@privy-io/node');
  //     const privy = new PrivyClient({
  //       appId: env.PRIVY_APP_ID || '',
  //       appSecret: env.PRIVY_APP_SECRET || '',
  //     });
  //     const rawAuthKey = env.SESSION_SIGNER_PRIVATE_KEY || '';
  //     if (!rawAuthKey) {
  //       console.error(`[TronEnergy] SESSION_SIGNER_PRIVATE_KEY 未配置，无法${purpose}（Privy Gas Wallet 签名需要）`);
  //       return { sent: false };
  //     }
  //     const auth = {
  //       authorization_private_keys: [
  //         rawAuthKey.startsWith('wallet-auth:') ? rawAuthKey.substring('wallet-auth:'.length) : rawAuthKey,
  //       ],
  //     };
  //     const resp = await privy.wallets().tron().sendTransaction(privyWalletId, {
  //       caip2: 'tron:mainnet',
  //       params: {
  //         raw_data: {
  //           contract: [{
  //             type: 'TransferContract',
  //             owner_address: tronBase58ToHex41(privyWalletAddr),
  //             to_address:    tronBase58ToHex41(userAddress),
  //             amount:        trxSun,
  //           }],
  //         },
  //       },
  //       authorization_context: auth,
  //     });
  //     const txHash = (resp as any)?.hash || '';
  //     if (!txHash) {
  //       console.error(`[TronEnergy] ${purpose}（Privy）未返回 txid: ${JSON.stringify(resp)}`);
  //       return { sent: false };
  //     }
  //     console.log(`[TronEnergy] ${purpose}（Privy Gas Wallet ${privyWalletAddr.slice(0, 8)}…）：sent ${trxSun / 1e6} TRX to ${userAddress}, tx=${txHash}`);
  //     return { sent: true, txHash };
  //   } catch (e: any) {
  //     console.error(`[TronEnergy] ${purpose}（Privy）TRX transfer failed:`, e?.message ?? e);
  //     return { sent: false };
  //   }
  // }

  // ── 回退：web3 私钥（TRON_SPONSOR_PRIVATE_KEY）经 TronWeb 直发 ──────────────
  let sponsorKey = env.TRON_SPONSOR_PRIVATE_KEY;
  if (!sponsorKey) {
    console.error(`[TronEnergy] TRON_SPONSOR_PRIVATE_KEY 未配置，无法${purpose}`);
    return { sent: false };
  }
  // TronWeb 要求 64 位裸 hex 私钥：容错去掉可能的 0x 前缀（错误格式会抛 "Invalid private key provided"）
  if (sponsorKey.startsWith('0x') || sponsorKey.startsWith('0X')) sponsorKey = sponsorKey.slice(2);

  try {
    const { TronWeb } = await import('tronweb');
    const fullHost = env.ANKR_API_KEY
      ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`
      : 'https://api.trongrid.io';
    const tronWeb = new TronWeb({ fullHost, privateKey: sponsorKey });
    const tx = await tronWeb.trx.sendTransaction(userAddress, trxSun);
    const txHash = (tx as any)?.txid || (tx as any)?.transaction?.txID || '';
    if ((tx as any)?.result !== true) {
      const code = (tx as any)?.code || '';
      const msg  = (tx as any)?.message ? Buffer.from((tx as any).message, 'hex').toString() : '';
      console.error(`[TronEnergy] ${purpose}转账被节点拒绝 ${userAddress}: ${code} ${msg}`);
      return { sent: false };
    }
    console.log(`[TronEnergy] ${purpose}：sent ${trxSun / 1e6} TRX to ${userAddress}, tx=${txHash}`);
    return {
      sent: true,
      txHash,
      provider: 'self-hosted',
      accountKey: 'tron-sponsor-wallet',
      accountName: 'TRON Sponsor Wallet',
      fromAddress: tronWeb.defaultAddress.base58 as string,
      status: 'on_chain_confirming',
    };
  } catch (e: any) {
    console.error(`[TronEnergy] ${purpose} TRX transfer failed:`, e?.message ?? e);
    return { sent: false };
  }
}

/** 账户是否已在 TRON 链上激活（未激活账户 getaccount 返回空对象）。查询失败时抛错，由调用方决定按哪边处理。 */
export async function isTronAccountActivated(address: string, env: Env): Promise<boolean> {
  const base = env.ANKR_API_KEY ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}` : TRONGRID_BASE;
  const res = await fetch(`${base}/wallet/getaccount`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ address, visible: true }),
  });
  const acc = await res.json() as any;
  return !!acc && Object.keys(acc).length > 0;
}

/**
 * 赞助钱包状态：地址 + TRX 余额。
 * 供手动归集前置检查：未激活地址要靠它发 TRX 激活，余额不足时应同步报错而不是建任务后静默失败。
 *
 * 2026-08-14 方案二（MULLET-DEC-GAS-001）：激活 sponsor 统一用 Safeheron 钱包 B
 * （SAFEHERON_TRON_ACTIVATE_WALLET_ADDRESS，激活专用）；未配置时回退 web3 私钥
 * （TRON_SPONSOR_PRIVATE_KEY）推导的地址。Privy-Tron Gas Wallet 已废弃不再参与。
 */
export async function getTronSponsorStatus(env: Env): Promise<{ configured: boolean; address?: string; balanceTrx?: number }> {
  const sfActivateAddr = (env as any).SAFEHERON_TRON_ACTIVATE_WALLET_ADDRESS as string | undefined;
  const sponsorAddr = sfActivateAddr;
  if (sponsorAddr) {
    const base = env.ANKR_API_KEY ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}` : TRONGRID_BASE;
    const res = await fetch(`${base}/wallet/getaccount`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ address: sponsorAddr, visible: true }),
    }).catch(() => null);
    const acc = res ? await res.json().catch(() => null) : null;
    const balanceSun = (acc as any)?.balance ?? 0;
    return { configured: true, address: sponsorAddr, balanceTrx: balanceSun / 1e6 };
  }

  let sponsorKey = env.TRON_SPONSOR_PRIVATE_KEY;
  if (!sponsorKey) return { configured: false };
  if (sponsorKey.startsWith('0x') || sponsorKey.startsWith('0X')) sponsorKey = sponsorKey.slice(2);
  const { TronWeb } = await import('tronweb');
  const fullHost = env.ANKR_API_KEY
    ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`
    : 'https://api.trongrid.io';
  const tronWeb = new TronWeb({ fullHost, privateKey: sponsorKey });
  const address = tronWeb.defaultAddress.base58 as string;
  const balanceSun = await tronWeb.trx.getBalance(address).catch(() => 0);
  return { configured: true, address, balanceTrx: balanceSun / 1e6 };
}
