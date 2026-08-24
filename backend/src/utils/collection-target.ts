import type { Env } from '../index';
import { CHAIN_DISPLAY_NAME } from './chain-gas-display';

export interface CollectionTarget {
  name: string;
  address: string | null;
  mutable: false;
  source: 'platform_wallets' | 'environment';
}

function normalizeTargetChain(value: unknown): string {
  const chain = String(value ?? '').trim().toUpperCase();
  if (chain === 'BSC_BNB' || chain === 'BNB') return 'BSC';
  if (chain === 'SOLANA') return 'SOL';
  if (chain === 'ETHEREUM') return 'ETH';
  return chain;
}

/**
 * 返回归集执行器实际使用的可信目标。调用方传入的地址永不参与解析：
 * SOL 优先平台钱包表、再回退环境配置；EVM/TRON 使用执行器同名环境配置。
 */
export function resolveCollectionTarget(
  env: Env,
  chainId: unknown,
  solPlatformAddress?: string | null,
): CollectionTarget {
  const chain = normalizeTargetChain(chainId);
  if (chain === 'SOL' && solPlatformAddress?.trim()) {
    return {
      name: 'Safeheron 归集钱包（Solana）',
      address: solPlatformAddress.trim(),
      mutable: false,
      source: 'platform_wallets',
    };
  }
  const address = chain === 'SOL' ? env.LB_LD_SOL_ADDRESS
    : chain === 'TRON' ? env.LB_LD_TRON_ADDRESS
      : chain === 'ETH' || chain === 'BSC' ? env.LB_LD_EVM_ADDRESS
        : undefined;
  return {
    name: `Safeheron 归集钱包（${CHAIN_DISPLAY_NAME[chain] ?? chain}）`,
    address: address?.trim() || null,
    mutable: false,
    source: 'environment',
  };
}
