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
    console.error(`[TronEnergy] checkEnergy failed for ${address}: ${res.status}`);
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
  const apiKey = env.TRONGRID_API_KEY ?? '';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(apiKey ? { 'TRON-PRO-API-KEY': apiKey } : {}),
  };

  // 构建 DelegateResource 交易
  const res = await fetch(`${TRONGRID_BASE}/wallet/delegateresource`, {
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
  const apiKey = env.TRONGRID_API_KEY ?? '';
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(apiKey ? { 'TRON-PRO-API-KEY': apiKey } : {}),
  };

  const res = await fetch(`${TRONGRID_BASE}/wallet/undelegateresource`, {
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
 * 补带宽 TRX：给「未激活 / 无可用带宽」的子地址发一笔小额 TRX。
 *
 * 根治背景：ensureEnergyForCollection 只解决 Energy。但 TRC-20 转账还需 ~268 带宽，
 * 而未激活账户（freeNetLimit=0、0 TRX）没有任何免费带宽，且账户本身未激活根本发不出交易。
 * 租到 Energy ≠ 给 TRX —— 此时 sweep 仍因「TRX 不足」每轮 skip，资金永久卡死。
 * 故能量就绪后须独立保证「激活 + 带宽」所需的小额 TRX。
 *
 * 仅当账户当前可用带宽 < 一次 TRC-20 转账所需时才发（已激活且有免费/质押带宽则零开销）。
 * 发送方（sponsor）承担账户激活费；到账后该账户即被激活并获得每日免费带宽。
 */
export async function ensureBandwidthTrx(
  userAddress: string,
  env: Env,
  trxSun: number = 2_000_000, // 2 TRX：覆盖账户激活(~1 TRX) + 一次 TRC-20 带宽(~0.35 TRX) + 余量
): Promise<{ sent: boolean; txHash?: string }> {
  // 已有足够带宽（已激活且免费/质押带宽够）→ 不发，避免无谓 TRX 支出
  const status = await checkEnergy(userAddress, env);
  if (status.hasEnoughBandwidth && status.bandwidth >= TRC20_TRANSFER_BANDWIDTH) {
    return { sent: false };
  }

  const sponsorKey = env.TRON_SPONSOR_PRIVATE_KEY;
  if (!sponsorKey) {
    console.error('[TronEnergy] TRON_SPONSOR_PRIVATE_KEY 未配置，无法补带宽 TRX');
    return { sent: false };
  }

  try {
    const { TronWeb } = await import('tronweb');
    const fullHost = env.ANKR_API_KEY
      ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`
      : 'https://api.trongrid.io';
    const tronWeb = new TronWeb({ fullHost, privateKey: sponsorKey });
    const tx = await tronWeb.trx.sendTransaction(userAddress, trxSun);
    const txHash = (tx as any)?.txid || (tx as any)?.transaction?.txID || '';
    console.log(`[TronEnergy] 补带宽 TRX：sent ${trxSun / 1e6} TRX (激活+带宽) to ${userAddress}, tx=${txHash}`);
    return { sent: true, txHash };
  } catch (e) {
    console.error('[TronEnergy] bandwidth TRX top-up failed:', e);
    return { sent: false };
  }
}
