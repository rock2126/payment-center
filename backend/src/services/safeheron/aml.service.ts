/**
 * Safeheron AML / Tools Service
 *
 * 提现前必须先调用此服务检查目标地址风险等级。
 * 高风险地址（riskLevel: High / Severe）应拒绝提现。
 *
 * API 路径：
 *   POST /v1/tools/aml-checker/creates    — 提交地址风险评估
 *   POST /v1/tools/aml-checker/retrieves  — 查询评估结果
 *   POST /v1/gas/status                   — 查询 Gas Service 余额
 *
 * 支持网络（network 字段）：Bitcoin | Ethereum | Tron
 */

import { createSafeheronClient } from './client';
import type { Env } from '../../index';
import { GasServiceLookupError, mapGasServiceLookupError } from './errors';

export type AmlRiskLevel = 'Low' | 'Moderate' | 'High' | 'Severe' | 'UNKNOWN';

export interface AmlCheckResult {
  requestId: string;
  address: string;
  network: string;
  isMaliciousAddress: boolean;
  riskLevel: AmlRiskLevel;
  riskScore: string;
  status: 'EVALUATING' | 'SUCCESS';
  detailList?: string[];
}

export interface GasBalance {
  symbol: string;
  amount: string;
}

export interface GasConfiguration {
  network: string;
  enabled: boolean;
}

export interface GasStatus {
  gasBalance: GasBalance[];
  configuration: GasConfiguration[];
}

export interface GasTransactionDetail {
  gasServiceTxKey: string;
  symbol: string;
  amount: string;
  balance: string;
  status: 'SUCCESS' | 'FAILURE_GAS_REFUNDED' | 'FAILURE_GAS_CONSUMED' | string;
  resourceType?: string;
  timestamp: string;
}

export interface GasTransactionsByTxKey {
  txKey: string;
  symbol: string;
  totalAmount: string;
  detailList: GasTransactionDetail[];
}

const NETWORK_MAP: Record<string, string> = {
  ETH: 'Ethereum',
  ETHEREUM: 'Ethereum',
  TRON: 'Tron',
  TRX: 'Tron',
  BTC: 'Bitcoin',
  BITCOIN: 'Bitcoin',
};

function toSafeheronNetwork(chainType: string): string {
  return NETWORK_MAP[chainType.toUpperCase()] ?? chainType;
}

export class SafeheronAmlService {
  constructor(private readonly env: Env) {}

  private get client() {
    return createSafeheronClient(this.env);
  }

  /**
   * 提交地址 AML 评估（异步，返回 requestId 用于轮询）
   */
  async submitAmlCheck(params: { address: string; chainType: string }): Promise<string> {
    const data = await this.client.post<{ requestId: string }>('/v1/tools/aml-checker/creates', {
      network: toSafeheronNetwork(params.chainType),
      address: params.address,
    });
    return data.requestId;
  }

  /**
   * 查询 AML 评估结果
   */
  async getAmlResult(requestId: string): Promise<AmlCheckResult> {
    const data = await this.client.post<{
      requestId: string;
      network: string;
      address: string;
      isMaliciousAddress: boolean;
      mistTrack?: {
        status: string;
        score: string;
        riskLevel: string;
        detailList?: string[];
      };
    }>('/v1/tools/aml-checker/retrieves', { requestId });

    return {
      requestId: data.requestId,
      address: data.address,
      network: data.network,
      isMaliciousAddress: data.isMaliciousAddress ?? false,
      riskLevel: (data.mistTrack?.riskLevel ?? 'UNKNOWN') as AmlRiskLevel,
      riskScore: data.mistTrack?.score ?? '0',
      status: (data.mistTrack?.status ?? 'EVALUATING') as 'EVALUATING' | 'SUCCESS',
      detailList: data.mistTrack?.detailList,
    };
  }

  /**
   * 提交并轮询 AML 结果（最多等待 30s）
   * 返回风险等级；超时时返回 null（调用方决定是否放行）
   */
  async checkAddress(params: {
    address: string;
    chainType: string;
    timeoutMs?: number;
  }): Promise<AmlCheckResult | null> {
    const requestId = await this.submitAmlCheck(params);
    const deadline = Date.now() + (params.timeoutMs ?? 30_000);

    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 2_000));
      const result = await this.getAmlResult(requestId);
      if (result.status === 'SUCCESS') return result;
    }
    return null;  // 超时，调用方自行决定
  }

  /**
   * 便捷方法：检查地址是否安全（true = 可以转账，false = 高风险拒绝）
   * High / Severe / malicious → false
   */
  async isAddressSafe(params: { address: string; chainType: string }): Promise<boolean> {
    const result = await this.checkAddress(params);
    if (!result) return true;  // 超时时放行（避免阻塞业务，failOnAml=true 会兜底）
    if (result.isMaliciousAddress) return false;
    return result.riskLevel !== 'High' && result.riskLevel !== 'Severe';
  }

    /**
    * 查询 Gas Service 余额和各网络自动补 Gas 配置。
    */
  async getGasStatus(signal?: AbortSignal): Promise<GasStatus> {
    const params = { networkMode: 'MAINNET' };
    const data = signal
      ? await this.client.post<GasStatus>('/v1/gas/status', params, { signal })
      : await this.client.post<GasStatus>('/v1/gas/status', params);
    return {
      gasBalance: data.gasBalance ?? [],
      configuration: data.configuration ?? [],
    };
  }

  async getGasBalance(): Promise<GasBalance[]> {
    return (await this.getGasStatus()).gasBalance;
  }

  /** 查询 V3 交易关联的 Safeheron Gas Service 逐笔扣费记录。 */
  async getGasTransactionsByTxKey(txKey: string): Promise<GasTransactionsByTxKey> {
    const normalized = txKey.trim();
    if (!normalized) throw new GasServiceLookupError('INVALID_TX_KEY', 400, 'txKey is required', false);
    try {
      const data = await this.client.post<GasTransactionsByTxKey>('/v1/gas/transactions/getByTxKey', {
        txKey: normalized,
      });
      return {
        txKey: data.txKey ?? normalized,
        symbol: data.symbol ?? '',
        totalAmount: data.totalAmount ?? '0',
        detailList: data.detailList ?? [],
      };
    } catch (error) {
      throw mapGasServiceLookupError(error);
    }
  }
}

export function createAmlService(env: Env): SafeheronAmlService {
  return new SafeheronAmlService(env);
}
