import { describe, expect, it } from 'vitest';
import { resolveDepositPresentation } from '../src/routes/fund-flow';

describe('fund-flow deposit presentation', () => {
  it('keeps Ethereum USDT source fields separate from direct-mode settlement fields', () => {
    const txHash = '0xbc863630689a6bf6f96efc5e2ce3747dbbbc165c6b52f861c3601d4ed6c2b024';
    const result = resolveDepositPresentation({
      ledgerChain: 'SOL',
      ledgerToken: 'SOL_USDC',
      detected: {
        chain: 'ETH',
        token: 'USDT',
        metadata: JSON.stringify({ address: '0xc35518db2cce5ca02704e7932ce424bad9928f20' }),
      },
      deposit: {
        chainId: 'SOL',
        tokenId: 'SOL_USDC',
        toAddress: '36c9ApEjAZpX8VmQgM9edKGuV17213zMmqkFiUW15NZz',
        transactionId: txHash,
        sourceChainNetwork: 'Ethereum',
        sourceContractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      },
    });

    expect(result).toEqual({
      chain: 'ethereum',
      token: 'USDT',
      depositToAddress: '0xc35518db2cce5ca02704e7932ce424bad9928f20',
      depositExplorerUrl: `https://etherscan.io/tx/${txHash}`,
      depositSourceChain: 'ethereum',
      depositSourceToken: 'USDT',
      depositSourceContractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      settlementChain: 'solana',
      settlementToken: 'USDC',
      settlementToAddress: '36c9ApEjAZpX8VmQgM9edKGuV17213zMmqkFiUW15NZz',
    });
  });

  it('falls back to source-chain metadata stored on the deposit row', () => {
    const result = resolveDepositPresentation({
      ledgerChain: 'SOL',
      ledgerToken: 'USDT',
      deposit: {
        chainId: 'SOL',
        tokenId: 'SOL_USDT',
        toAddress: 'solana-address',
        transactionId: 'solana-signature',
        sourceChainNetwork: 'Solana',
        sourceContractAddress: null,
      },
    });

    expect(result.chain).toBe('solana');
    expect(result.token).toBe('USDT');
    expect(result.depositToAddress).toBe('solana-address');
    expect(result.depositExplorerUrl).toBe('https://solscan.io/tx/solana-signature');
  });
});