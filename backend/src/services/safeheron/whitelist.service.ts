/**
 * Safeheron Whitelist Service
 *
 * 白名单管理：提现目标地址必须先加入白名单才能使用 WHITELISTING_ACCOUNT 模式转账。
 *
 * API 路径：
 *   POST /v1/whitelist/create         — 创建白名单条目
 *   POST /v1/whitelist/one            — 查询单个条目
 *   POST /v1/whitelist/list           — 查询列表
 *   POST /v1/whitelist/edit           — 编辑条目
 *   POST /v1/whitelist/delete         — 删除条目
 *
 * chainType 对应关系：
 *   EVM    → Ethereum / BNB / Polygon / Arbitrum 等所有 EVM 链
 *   TRON   → Tron 主网
 *   Solana → Solana 主网
 *   Bitcoin → Bitcoin 主网
 */

import { createSafeheronClient } from './client';
import type { Env } from '../../index';

export interface WhitelistEntry {
  whitelistKey: string;
  whitelistName: string;
  chainType: string;
  address: string;
  memo?: string;
  whitelistStatus?: string;  // WAITING_APPROVAL | APPROVED | REJECTED
}

export class SafeheronWhitelistService {
  constructor(private readonly env: Env) {}

  private get client() {
    return createSafeheronClient(this.env);
  }

  /**
   * 创建白名单条目
   * 创建后需要管理员在 Safeheron App 审批后才生效（whitelistStatus: WAITING_APPROVAL）
   */
  async createWhitelist(params: {
    name: string;
    chainType: string;  // EVM | TRON | Solana | Bitcoin | ...
    address: string;
    memo?: string;
    hiddenOnUI?: boolean;
  }): Promise<WhitelistEntry> {
    const data = await this.client.post<{ whitelistKey: string }>('/v1/whitelist/create', {
      whitelistName: params.name.substring(0, 20),  // max 20 chars
      chainType: params.chainType,
      address: params.address,
      ...(params.memo ? { memo: params.memo } : {}),
      hiddenOnUI: params.hiddenOnUI ?? false,
    });
    return {
      whitelistKey: data.whitelistKey,
      whitelistName: params.name,
      chainType: params.chainType,
      address: params.address,
      memo: params.memo,
      whitelistStatus: 'WAITING_APPROVAL',
    };
  }

  /**
   * 查询单个白名单条目
   */
  async getWhitelist(whitelistKey: string): Promise<WhitelistEntry | null> {
    const data = await this.client.post<WhitelistEntry | null>('/v1/whitelist/one', {
      whitelistKey,
      address: '',
    });
    return data ?? null;
  }

  /**
   * 查询白名单列表
   */
  async listWhitelists(params?: { limit?: number; namePrefix?: string }): Promise<WhitelistEntry[]> {
    const data = await this.client.post<WhitelistEntry[]>('/v1/whitelist/list', {
      limit: params?.limit ?? 50,
      ...(params?.namePrefix ? { namePrefix: params.namePrefix } : {}),
    });
    return data ?? [];
  }

  /**
   * 删除白名单条目
   */
  async deleteWhitelist(whitelistKey: string): Promise<void> {
    await this.client.post('/v1/whitelist/delete', { whitelistKey });
  }

  /**
   * 根据地址查找白名单 key（用于提现时确认地址已加白名单）
   */
  async findByAddress(address: string): Promise<WhitelistEntry | null> {
    const list = await this.listWhitelists();
    return list.find(e => e.address?.toLowerCase() === address.toLowerCase()) ?? null;
  }
}

export function createWhitelistService(env: Env): SafeheronWhitelistService {
  return new SafeheronWhitelistService(env);
}
