/// <reference types="better-sqlite3" />

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';
import { ledgerEvents } from '../src/database/privy-schema';
import { resolveDepositPresentation } from '../src/routes/fund-flow';
import { getLedgerHistory } from '../src/services/ledger';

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

describe('fund-flow source asset filtering', () => {
  it('includes the full matched deposit lifecycle without leaking settlement-asset deposits', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE ledger_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        deposit_id TEXT,
        withdrawal_id TEXT,
        bridge_order_id TEXT,
        swap_order_id TEXT,
        chain TEXT,
        token TEXT,
        amount TEXT,
        balance_before TEXT,
        balance_after TEXT,
        tx_hash TEXT,
        metadata TEXT,
        created_at INTEGER NOT NULL
      )
    `);
    const db = drizzle(sqlite);
    await db.insert(ledgerEvents).values([
      {
        eventId: 'eth-detected', userId: 'account', eventType: 'deposit_detected',
        depositId: 'DEP-ETH', chain: 'ETH', token: 'USDT', amount: '5000000',
        createdAt: new Date(1),
      },
      {
        eventId: 'eth-completed', userId: 'account', eventType: 'deposit_completed',
        depositId: 'DEP-ETH', chain: 'SOL', token: 'SOL_USDC', amount: '5000000',
        createdAt: new Date(2),
      },
      {
        eventId: 'sol-completed', userId: 'account', eventType: 'deposit_completed',
        depositId: 'DEP-SOL', chain: 'SOL', token: 'SOL_USDC', amount: '3000000',
        createdAt: new Date(3),
      },
      {
        eventId: 'withdrawal', userId: 'account', eventType: 'withdrawal_completed',
        withdrawalId: 'W-SOL', chain: 'SOL', token: 'SOL_USDC', amount: '1000000',
        createdAt: new Date(4),
      },
    ]);

    const ethereum = await getLedgerHistory({
      userId: 'account', chain: 'ETH', token: 'USDT', depositSourceIds: ['DEP-ETH'], db: db as any,
    });
    expect(ethereum.records.map(row => row.eventId)).toEqual(['eth-completed', 'eth-detected']);

    const solana = await getLedgerHistory({
      userId: 'account', chain: 'SOL', token: 'SOL_USDC', depositSourceIds: ['DEP-SOL'], db: db as any,
    });
    expect(solana.records.map(row => row.eventId)).toEqual(['withdrawal', 'sol-completed']);
    sqlite.close();
  });
});