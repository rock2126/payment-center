/**
 * Wallet Mapping Service
 * 替代 KV 存储的钱包映射逻辑
 * 使用 privy_wallets 和 privy_addresses 表
 */

import { eq, and, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../database/privy-schema';

export class WalletMappingService {
  constructor(private db: NodePgDatabase<typeof schema>) {}

  /**
   * Get wallet ID by trade account ID and chain
   */
  async getWalletByTradeAccount(tradeAccountId: string, chain: 'tron' | 'solana'): Promise<{
    walletId: string;
    address: string;
    publicKey?: string;
  } | null> {
    const result = await this.db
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
    const address = await this.db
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
    const wallet = await this.db
      .select()
      .from(schema.privyWallets)
      .where(eq(schema.privyWallets.privyWalletId, walletId))
      .limit(1);

    if (!wallet[0]) return null;

    const address = await this.db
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
    const [wallet] = await this.db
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
    await this.db.insert(schema.privyAddresses).values({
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
    const result = await this.db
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
    const wallets = await this.db
      .select({
        walletId: schema.privyWallets.privyWalletId,
        userId: schema.privyWallets.userId,
        publicKey: schema.privyWallets.publicKey,
        address: schema.privyAddresses.address,
      })
      .from(schema.privyWallets)
      .innerJoin(
        schema.privyAddresses,
        // privy_addresses.wallet_id stores the privy_wallets.id (numeric)
        // We need to cast or use the numeric id
        sql`${schema.privyAddresses.walletId} = CAST(${schema.privyWallets.id} AS TEXT)`
      )
      .where(eq(schema.privyWallets.chainType, chain));

    return wallets.map(w => ({
      walletId: w.walletId,
      address: w.address,
      userId: w.userId,
      publicKey: w.publicKey || undefined,
    }));
  }
}
