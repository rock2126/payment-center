/**
 * Tron Energy Service
 *
 * 管理 Tron 链上的 Energy 和带宽：
 *   - checkEnergy       — 查询地址 Energy / 带宽状态
 *   - delegateEnergy    — 从平台钱包质押 TRX，代理 Energy 给用户地址
 *   - undelegateEnergy  — 归集完成后收回代理
 *   - ensureEnergy      — 归集前自动补充 Energy（优先代理，不足则租赁）
 *
 * TRC-20 Transfer 每笔约消耗 65,000 Energy + 268 bytes 带宽
 */

import type { Env } from '../index';
import { recordTronGridError } from '../utils/api-usage-tracker';

const TRONGRID_BASE = 'https://api.trongrid.io';
const TRC20_TRANSFER_ENERGY = 65_000;
const TRC20_TRANSFER_BANDWIDTH = 268;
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

  const res = await fetch(`${TRONGRID_BASE}/v1/accounts/${address}/resources`, {
    headers,
  });

  if (!res.ok) {
    // 404 是未激活地址的正常响应（从未上链过的新地址），不算 TronGrid 故障，不计入错误监控。
    if (res.status !== 404) {
      console.error(`[TronEnergy] checkEnergy failed for ${address}: ${res.status}`);
      if (env.D1_SAFEHERON_DATABASE) recordTronGridError(env.D1_SAFEHERON_DATABASE).catch(() => {});
    }
    return {
      address,
      energy: 0,
      bandwidth: FREE_BANDWIDTH_PER_DAY,
      energyRequired: TRC20_TRANSFER_ENERGY,
      bandwidthRequired: TRC20_TRANSFER_BANDWIDTH,
      hasEnoughEnergy: false,
      hasEnoughBandwidth: true,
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
 *   1. 余额 >= 租赁最低门槛 → 调用 rentEnergy()
 *   2. 余额极小（< $1）→ 直接充 TRX（Gas Station 转账）
 *   3. 已有足够 Energy → 不处理
 */
export async function ensureEnergyForCollection(
  userAddress: string,
  env: Env,
  energyAmount: number = TRC20_TRANSFER_ENERGY,
): Promise<{ action: 'none' | 'rented' | 'trx_sent'; txHash?: string }> {
  const status = await checkEnergy(userAddress, env);

  // 已有足够能量（覆盖目标额度）→ 不处理
  if (status.energy >= energyAmount) {
    return { action: 'none' };
  }

  // 只租缺口部分，避免对已有能量重复付费
  const need = energyAmount - status.energy;

  // 动态 import 避免循环依赖
  const { rentEnergy } = await import('./tron-energy-rental');

  try {
    // 向第三方（TronSave）租赁 Energy，租期 1 小时足够覆盖一次 approve + 桥接/归集
    const result = await rentEnergy({
      toAddress: userAddress,
      energyAmount: need,
      durationHours: 1,
      env,
    });
    console.log(`[TronEnergy] Rented ${need} energy for ${userAddress} via ${result.provider}, orderId=${result.orderId}`);
    return { action: 'rented', txHash: result.orderId };
  } catch (e) {
    console.error('[TronEnergy] Rental failed, falling back to TRX transfer:', e);
  }

  // 降级：第三方租赁失败 → 用平台 sponsor 钱包直接发 TRX 给该地址，
  // 让其自行烧 TRX 完成 TRC-20 归集/桥接（比租赁贵，仅作兜底）。
  const sponsorKey = env.TRON_SPONSOR_PRIVATE_KEY;
  if (!sponsorKey) {
    console.error('[TronEnergy] TRON_SPONSOR_PRIVATE_KEY 未配置，无法降级发 TRX');
    return { action: 'none' };
  }
  try {
    const { TronWeb } = await import('tronweb');
    const fallbackTrx = parseFloat((env as any).TRON_ENERGY_FALLBACK_TRX ?? '') || 30;
    const fullHost = env.ANKR_API_KEY
      ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`
      : 'https://api.trongrid.io';
    const tronWeb = new TronWeb({ fullHost, privateKey: sponsorKey });
    const tx = await tronWeb.trx.sendTransaction(userAddress, Math.round(fallbackTrx * 1_000_000));
    const txHash = (tx as any)?.txid || (tx as any)?.transaction?.txID || '';
    console.log(`[TronEnergy] Fallback: sent ${fallbackTrx} TRX to ${userAddress}, tx=${txHash}`);
    return { action: 'trx_sent', txHash };
  } catch (e) {
    console.error('[TronEnergy] Fallback TRX transfer failed:', e);
    return { action: 'none' };
  }
}

/**
 * 激活 + 补带宽 TRX：给「未激活」的子地址发一笔小额 TRX。
 *
 * 根治背景：
 *  1. TronSave 对「未激活地址」直接拒租能量（TSAS:466 RECEIVER_ADDRESS_NOT_ACTIVE），
 *     所以必须先激活账户、再租能量 —— 本函数须在 ensureEnergyForCollection 之前调用。
 *  2. 未激活账户没有任何免费带宽，TRC-20 转账既缺能量又缺带宽，根本发不出。
 *  发送方（sponsor）转入 TRX 即可激活账户；激活后账户获得每日免费带宽（600，>一次 TRC-20 的 268）。
 *
 * 判定用 getaccount 的「账户是否存在」直接判激活（不依赖 checkEnergy —— 它在 404 时会乐观地
 * 返回 hasEnoughBandwidth=true，导致未激活账户被误判为「无需补」而漏发）。
 * 已激活账户零开销返回。
 */
export async function ensureBandwidthTrx(
  userAddress: string,
  env: Env,
  trxSun: number = 2_000_000, // 2 TRX：账户激活(~1 TRX) + 一次 TRC-20 带宽(~0.35 TRX) + 余量
): Promise<{ sent: boolean; txHash?: string }> {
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

  let sponsorKey = env.TRON_SPONSOR_PRIVATE_KEY;
  if (!sponsorKey) {
    console.error('[TronEnergy] TRON_SPONSOR_PRIVATE_KEY 未配置，无法激活账户');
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
    console.log(`[TronEnergy] 激活账户：sent ${trxSun / 1e6} TRX to ${userAddress}, tx=${txHash}`);
    return { sent: true, txHash };
  } catch (e: any) {
    console.error('[TronEnergy] account activation TRX transfer failed:', e?.message ?? e);
    return { sent: false };
  }
}
