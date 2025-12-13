import { CoboHttpClient } from "./http-client";
import type { D1Database } from "@cloudflare/workers-types";
import { eq, and } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../../database/cobo-schema";

export interface CreateAddressParams {
  walletId: string;
  chainId: string;
  count?: number;
  encoding?: string;
}

export interface CreateAddressResponse {
  addresses: string[];
  start_index: number;
}

/**
 * Cobo 钱包服务
 * 负责地址创建、查询等钱包相关操作
 */
export class WalletService {
  private httpClient: CoboHttpClient;
  private db: ReturnType<typeof drizzle>;

  constructor(httpClient: CoboHttpClient, d1: D1Database) {
    this.httpClient = httpClient;
    this.db = drizzle(d1, { schema });
  }

  /**
   * 为用户创建或获取充值地址
   */
  async getOrCreateDepositAddress(
    userId: string,
    chainId: string,
    walletId: string
  ): Promise<{ address: string; isNew: boolean }> {
    // 1. 查询是否已存在
    const existing = await this.db
      .select()
      .from(schema.userDepositAddresses)
      .where(
        and(
          eq(schema.userDepositAddresses.userId, userId),
          eq(schema.userDepositAddresses.chainId, chainId)
        )
      )
      .limit(1);

    if (existing.length > 0) {
      return {
        address: existing[0].address,
        isNew: false,
      };
    }

    // 2. 通过 Cobo API 创建新地址
    const response = await this.createAddress({
      walletId,
      chainId,
      count: 1,
    });

    const newAddress = response.addresses[0];

    // 3. 保存地址映射
    await this.db.insert(schema.userDepositAddresses).values({
      userId,
      chainId,
      address: newAddress,
      walletId,
      addressIndex: response.start_index,
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    // 4. 同时保存到 cobo_addresses 表
    await this.db.insert(schema.coboAddresses).values({
      walletId,
      chainId,
      address: newAddress,
      addressType: "deposit",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    return {
      address: newAddress,
      isNew: true,
    };
  }

  /**
   * 通过地址反查用户ID
   */
  async getUserByDepositAddress(address: string): Promise<string | null> {
    const result = await this.db
      .select()
      .from(schema.userDepositAddresses)
      .where(eq(schema.userDepositAddresses.address, address))
      .limit(1);

    return result.length > 0 ? result[0].userId : null;
  }

  /**
   * 创建新地址（调用 Cobo API）
   */
  private async createAddress(
    params: CreateAddressParams
  ): Promise<CreateAddressResponse> {
    try {
      console.log("Creating address with params:", params);
      
      const requestBody = {
        chain_id: params.chainId,
        count: params.count || 1,
      };
      
      // 只有比特币类链需要 encoding
      if (params.encoding) {
        requestBody.encoding = params.encoding;
      }

      // 直接调用 Cobo REST API
      // 响应是数组：[{address, chain_id, memo, path, ...}]
      const response = await this.httpClient.post<Array<{
        address: string;
        chain_id: string;
        [key: string]: any;
      }>>(
        `/wallets/${params.walletId}/addresses`,
        requestBody
      );

      console.log("Cobo API success:", response);
      
      // 提取地址列表
      const addresses = response.map(item => item.address);
      
      return {
        addresses,
        start_index: 0,
      };
    } catch (error) {
      console.error("❌ Failed to create address from Cobo API:", error);
      // 重新抛出错误，不使用模拟数据
      throw error;
    }
  }

  /**
   * 获取链的地址编码格式
   */
  private getAddressEncoding(chainId: string): string {
    const encodingMap: Record<string, string> = {
      ETH: "ENCODING_EIP55",
      SOL: "ENCODING_BASE58",
      TRON: "ENCODING_BASE58",
    };

    return encodingMap[chainId] || "ENCODING_EIP55";
  }

  /**
   * 查询钱包余额
   */
  async getWalletBalance(walletId: string, tokenId: string): Promise<string> {
    try {
      // TODO: 使用正确的 SDK API
      console.log("Getting wallet balance:", { walletId, tokenId });
      return "0";
    } catch (error) {
      console.error("Failed to get wallet balance:", error);
      return "0";
    }
  }

  /**
   * 列出钱包地址
   */
  async listAddresses(
    walletId: string,
    chainId?: string
  ): Promise<schema.CoboAddress[]> {
    const query = this.db
      .select()
      .from(schema.coboAddresses)
      .where(eq(schema.coboAddresses.walletId, walletId));

    if (chainId) {
      return query.where(eq(schema.coboAddresses.chainId, chainId));
    }

    return query;
  }
}
