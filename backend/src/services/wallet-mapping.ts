/**
 * Wallet Mapping Service
 * 替代 KV 存储的钱包映射逻辑
 * 使用 privy_wallets 和 privy_addresses 表
 */

import { eq, and, sql } from 'drizzle-orm';
import * as schema from '../database/privy-schema';

export class WalletMappingService {
  constructor(private privyDb: any) {
    console.log('[WalletMappingService] Initialized with privy database');
  }

  /**
   * Get wallet ID by trade account ID and chain
   */
  async getWalletByTradeAccount(tradeAccountId: string, chain: 'tron' | 'solana'): Promise<{
    walletId: string;
    address: string;
    publicKey?: string;
  } | null> {
    const result = await this.privyDb
      .select()
      .from(schema.privyWallets)
      .where(
        and(
          eq(schema.privyWallets.userId, tradeAccountId),
          eq(schema.privyWallets.chainType, chain)
        )
      )
      .limit(1);

    if (!result[0]) return null;

    const wallet = result[0];
    const address = await this.privyDb
      .select()
      .from(schema.privyAddresses)
      .where(eq(schema.privyAddresses.walletId, String(wallet.id)))
      .limit(1);

    return {
      walletId: wallet.privyWalletId || wallet.walletId,
      address: address[0]?.address || '',
      publicKey: wallet.publicKey || undefined,
    };
  }

  /**
   * Get wallet info by wallet ID
   */
  async getWalletById(walletId: string): Promise<{
    address: string;
    publicKey?: string;
    owner: string;
  } | null> {
    const wallet = await this.privyDb
      .select()
      .from(schema.privyWallets)
      .where(eq(schema.privyWallets.privyWalletId, walletId))
      .limit(1);

    if (!wallet[0]) return null;

    const address = await this.privyDb
      .select()
      .from(schema.privyAddresses)
      .where(eq(schema.privyAddresses.walletId, String(wallet[0].id)))
      .limit(1);

    return {
      address: address[0]?.address || '',
      publicKey: wallet[0].publicKey || undefined,
      owner: wallet[0].userId,
    };
  }

  /**
   * Save new wallet mapping
   */
  async saveWallet(params: {
    tradeAccountId: string;
    walletId: string;
    address: string;
    publicKey?: string;
    chain: 'tron' | 'solana';
  }): Promise<void> {
    // Insert into privy_wallets
    const [wallet] = await this.privyDb
      .insert(schema.privyWallets)
      .values({
        walletId: params.walletId, // Required: use walletId from params
        privyWalletId: params.walletId,
        userId: params.tradeAccountId,
        vaultId: 'privy', // Default vault for privy wallets
        walletName: `${params.chain}-wallet-${params.tradeAccountId}`,
        chainType: params.chain,
        walletType: 'privy',
        publicKey: params.publicKey || null,
      })
      .returning();

    // Insert into privy_addresses
    await this.privyDb.insert(schema.privyAddresses).values({
      walletId: String(wallet.id),
      address: params.address,
      chainId: params.chain,
      addressType: 'wallet_address',
      isDefault: true,
    });
  }

  /**
   * Get trade account ID by wallet address
   */
  async getTradeAccountByAddress(address: string): Promise<string | null> {
    const result = await this.privyDb
      .select({
        userId: schema.privyWallets.userId,
      })
      .from(schema.privyAddresses)
      .innerJoin(
        schema.privyWallets,
        eq(schema.privyAddresses.walletId, schema.privyWallets.id)
      )
      .where(eq(schema.privyAddresses.address, address))
      .limit(1);

    return result[0]?.userId || null;
  }

  /**
   * Get all wallets by chain type
   * Used by deposit monitor to scan all monitored wallets
   */
  async getAllWalletsByChain(chain: 'tron' | 'solana' | 'evm'): Promise<Array<{
    walletId: string;
    address: string;
    userId: string;
    publicKey?: string;
  }>> {
    try {
      console.log(`[WalletMappingService] Querying wallets for chain ${chain}`);
      
      // Get all wallets using select()
      const wallets = await this.privyDb
        .select({
          id: schema.privyWallets.id,
          privyWalletId: schema.privyWallets.privyWalletId,
          userId: schema.privyWallets.userId,
          publicKey: schema.privyWallets.publicKey,
        })
        .from(schema.privyWallets)
        .where(eq(schema.privyWallets.chainType, chain));

      console.log(`[WalletMappingService] Query executed, found ${wallets.length} wallets`);

      if (wallets.length === 0) {
        return [];
      }

      // Get addresses for each wallet
      const results: Array<{
        walletId: string;
        address: string;
        userId: string;
        publicKey?: string;
      }> = [];

      for (const wallet of wallets) {
        const addr = await this.privyDb
          .select({
            address: schema.privyAddresses.address,
          })
          .from(schema.privyAddresses)
          .where(eq(schema.privyAddresses.walletId, String(wallet.id)))
          .limit(1);

        if (addr.length > 0) {
          results.push({
            walletId: wallet.privyWalletId || '',
            address: addr[0].address,
            userId: wallet.userId || '',
            publicKey: wallet.publicKey || undefined,
          });
        }
      }

      console.log(`[WalletMappingService] Loaded ${results.length} wallet addresses for chain ${chain}`);
      return results;
    } catch (error) {
      console.error(`[WalletMappingService] Error querying wallets for chain ${chain}:`, error);
      return [];
    }
  }
}
