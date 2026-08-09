import { describe, expect, it, vi } from 'vitest';
import { chainDeposits, ledgerEvents, userBalances } from '../src/database/privy-schema';
import { completeDeposit, recordLedgerEvent } from '../src/services/ledger';

describe('recordLedgerEvent idempotency', () => {
  it('uses a stable event ID for replayed deposit detection', async () => {
    const insertedEventIds = new Set<string>();
    const db = {
      insert: vi.fn((table: unknown) => ({
        values: (values: Record<string, unknown>) => ({
          onConflictDoNothing: async () => {
            expect(table).toBe(ledgerEvents);
            insertedEventIds.add(String(values.eventId));
          },
        }),
      })),
    };
    const params = {
      userId: 'did:privy:user',
      eventType: 'deposit_detected' as const,
      idempotencyKey: 'deposit_detected_DEP-shared',
      depositId: 'DEP-shared',
      db: db as any,
    };

    await recordLedgerEvent(params);
    await recordLedgerEvent(params);

    expect(insertedEventIds).toEqual(new Set(['evt_deposit_detected_DEP-shared']));
  });
});

describe('completeDeposit idempotency', () => {
  it('credits one chain transaction only once across competing detection paths', async () => {
    let depositStatus = 'pending';
    let balance: string | null = null;
    let balanceWrites = 0;

    const db = {
      update: vi.fn((table: unknown) => ({
        set: (values: Record<string, unknown>) => ({
          where: () => {
            if (table === chainDeposits) {
              return {
                returning: async () => {
                  if (depositStatus !== 'pending') return [];
                  depositStatus = String(values.status);
                  return [{ depositId: 'DEP-shared' }];
                },
              };
            }
            if (table === userBalances) {
              balance = String(values.balance);
              balanceWrites++;
            }
            return Promise.resolve();
          },
        }),
      })),
      select: vi.fn(() => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: async () => table === userBalances && balance !== null
              ? [{ balance, frozenBalance: '0' }]
              : [],
          }),
        }),
      })),
      insert: vi.fn((table: unknown) => ({
        values: async (values: Record<string, unknown>) => {
          if (table === userBalances) {
            balance = String(values.balance);
            balanceWrites++;
          } else {
            expect(table).toBe(ledgerEvents);
          }
        },
      })),
    };

    const params = {
      userId: 'did:privy:user',
      depositId: 'DEP-shared',
      tokenId: 'MUSD',
      chainId: 'SOL',
      amount: '6000000',
      txHash: 'same-chain-transaction',
      db: db as any,
    };

    await completeDeposit(params);
    await completeDeposit(params);

    expect(depositStatus).toBe('completed');
    expect(balance).toBe('6000000');
    expect(balanceWrites).toBe(1);
  });

  it('credits every stablecoin deposit to the canonical MUSD balance token', async () => {
    let creditedTokenId: string | null = null;
    const db = {
      update: vi.fn((table: unknown) => ({
        set: () => ({
          where: () => table === chainDeposits
            ? { returning: async () => [{ depositId: 'DEP-usdt' }] }
            : Promise.resolve(),
        }),
      })),
      select: vi.fn(() => ({
        from: () => ({ where: () => ({ limit: async () => [] }) }),
      })),
      insert: vi.fn((table: unknown) => ({
        values: async (values: Record<string, unknown>) => {
          if (table === userBalances) creditedTokenId = String(values.tokenId);
        },
      })),
    };

    await completeDeposit({
      userId: 'did:privy:user',
      depositId: 'DEP-usdt',
      tokenId: 'SOL_USDT',
      chainId: 'SOL',
      amount: '4990000',
      txHash: 'solana-usdt-transaction',
      db: db as any,
    });

    expect(creditedTokenId).toBe('MUSD');
  });
});
