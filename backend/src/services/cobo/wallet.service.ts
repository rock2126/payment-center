import { CoboHttpClient } from "./http-client";
import type { D1Database } from "@cloudflare/workers-types";
import { eq, and } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../../database/privy-schema";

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
    // 1. 查询是否已存在（必须匹配 walletId）
    const existing = await this.db
      .select()
      .from(schema.userDepositAddresses)
      .where(
        and(
          eq(schema.userDepositAddresses.userId, userId),
          eq(schema.userDepositAddresses.chainId, chainId),
          eq(schema.userDepositAddresses.walletId, walletId)
        )
      )
      .limit(1);

    if (existing.length > 0) {
      return {
        address: existing[0]!.address,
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
    if (!newAddress) {
      throw new Error(`[WalletService] Cobo createAddress returned empty addresses array for wallet ${walletId}/${chainId}`);
    }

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

    return result.length > 0 ? result[0]!.userId : null;
  }

  /**
   * 创建新地址（调用 Cobo API）
   */
  private async createAddress(
    params: CreateAddressParams
  ): Promise<CreateAddressResponse> {
    try {
      console.log("Creating address with params:", params);
      
      const requestBody: { chain_id: string; count: number; encoding?: string } = {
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
      ARBITRUM_ETH: "ENCODING_EIP55",      // Arbitrum 使用 EIP55
      BASE_ETH: "ENCODING_EIP55",          // Base 使用 EIP55
      MATIC: "ENCODING_EIP55",             // Polygon 使用 EIP55
      BSC_BNB: "ENCODING_EIP55",           // BNB Smart Chain 使用 EIP55
      HYPE: "ENCODING_EIP55",              // HyperEVM 使用 EIP55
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
    // Drizzle 的 .where() 只能调用一次（第二次调用在类型上就不存在），
    // 之前这里对已 .where() 过的 query 再调一次 .where()，chainId 有值时会在运行时抛
    // "query.where is not a function"——目前没有调用方传 chainId，是个还没被触发的死代码 bug。
    return this.db
      .select()
      .from(schema.coboAddresses)
      .where(
        chainId
          ? and(eq(schema.coboAddresses.walletId, walletId), eq(schema.coboAddresses.chainId, chainId))
          : eq(schema.coboAddresses.walletId, walletId)
      );
  }

  /**
   * 创建 MPC 组织控制钱包
   */
  async createMpcWallet(params: {
    name: string;
    vaultId: string;
    enableAutoSweep?: boolean;
  }): Promise<any> {
    try {
      const requestBody = {
        name: params.name,
        wallet_type: "MPC",
        wallet_subtype: "Org-Controlled",
        vault_id: params.vaultId,
        enable_auto_sweep: params.enableAutoSweep || false,
      };

      const response = await this.httpClient.post<any>("/wallets", requestBody);

      // 保存钱包信息到数据库
      if (response.wallet_id) {
        await this.db.insert(schema.coboWallets).values({
          walletId: response.wallet_id,
          vaultId: params.vaultId,
          walletName: params.name,
          walletType: "MPC",
          walletSubtype: "Org-Controlled",
          status: "active",
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }

      return response;
    } catch (error) {
      console.error("Failed to create MPC wallet:", error);
      throw error;
    }
  }

  /**
   * 查询钱包详情
   */
  async getWalletById(walletId: string): Promise<any> {
    try {
      const response = await this.httpClient.get<any>(`/wallets/${walletId}`);
      return response;
    } catch (error) {
      console.error("Failed to get wallet:", error);
      throw error;
    }
  }

  /**
   * 列出所有钱包
   */
  async listWallets(params?: {
    walletType?: string;
    walletSubtype?: string;
    limit?: number;
    before?: string;
    after?: string;
  }): Promise<any> {
    try {
      const queryParams = new URLSearchParams();
      
      if (params?.walletType) queryParams.append("wallet_type", params.walletType);
      if (params?.walletSubtype) queryParams.append("wallet_subtype", params.walletSubtype);
      if (params?.limit) queryParams.append("limit", params.limit.toString());
      if (params?.before) queryParams.append("before", params.before);
      if (params?.after) queryParams.append("after", params.after);

      const url = `/wallets${queryParams.toString() ? `?${queryParams.toString()}` : ""}`;
      const response = await this.httpClient.get<any>(url);
      
      return response;
    } catch (error) {
      console.error("Failed to list wallets:", error);
      throw error;
    }
  }

  /**
   * 为钱包创建地址（通用接口）
   */
  async createWalletAddresses(params: {
    walletId: string;
    chainId: string;
    count?: number;
  }): Promise<{ addresses: string[] }> {
    try {
      const response = await this.createAddress({
        walletId: params.walletId,
        chainId: params.chainId,
        count: params.count || 1,
      });

      // 保存地址到 cobo_addresses 表
      for (const address of response.addresses) {
        await this.db.insert(schema.coboAddresses).values({
          walletId: params.walletId,
          chainId: params.chainId,
          address,
          addressType: "deposit",
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }

      return { addresses: response.addresses };
    } catch (error) {
      console.error("Failed to create wallet addresses:", error);
      throw error;
    }
  }

  /**
   * 获取交易列表
   * @param params 查询参数
   * @returns 交易列表和分页信息
   */
  async listTransactions(params?: {
    walletIds?: string[];        // 钱包 ID 列表
    chainIds?: string[];         // 链 ID 列表
    tokenIds?: string[];         // 代币 ID 列表
    types?: string[];            // 交易类型：Deposit, Withdraw
    statuses?: string[];         // 状态：Confirming, Completed, Failed
    addresses?: string[];        // 地址列表
    transactionHashes?: string[]; // 交易哈希
    limit?: number;              // 限制数量
    before?: string;             // 分页游标
    after?: string;              // 分页游标
  }): Promise<any> {
    try {
      const apiParams: Record<string, string> = {};

      // 数组参数需要逗号分隔
      if (params?.walletIds?.length) {
        apiParams.wallet_ids = params.walletIds.join(',');
      }
      if (params?.chainIds?.length) {
        apiParams.chain_ids = params.chainIds.join(',');
      }
      if (params?.tokenIds?.length) {
        apiParams.token_ids = params.tokenIds.join(',');
      }
      if (params?.types?.length) {
        apiParams.types = params.types.join(',');
      }
      if (params?.statuses?.length) {
        apiParams.statuses = params.statuses.join(',');
      }
      if (params?.addresses?.length) {
        apiParams.addresses = params.addresses.join(',');
      }
      if (params?.transactionHashes?.length) {
        apiParams.transaction_hashes = params.transactionHashes.join(',');
      }
      if (params?.limit) {
        apiParams.limit = params.limit.toString();
      }
      if (params?.before) {
        apiParams.before = params.before;
      }
      if (params?.after) {
        apiParams.after = params.after;
      }

      const response = await this.httpClient.get<any>("/transactions", apiParams);
      return response;
    } catch (error) {
      console.error("Failed to list transactions:", error);
      throw error;
    }
  }

  /**
   * 获取单个交易详情
   * @param transactionId 交易 ID
   * @returns 交易详情
   */
  async getTransactionById(transactionId: string): Promise<any> {
    try {
      const response = await this.httpClient.get<any>(`/transactions/${transactionId}`);
      return response;
    } catch (error) {
      console.error(`Failed to get transaction ${transactionId}:`, error);
      throw error;
    }
  }
}
