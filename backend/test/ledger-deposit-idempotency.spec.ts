import { describe, expect, it, vi } from 'vitest';
import { chainDeposits, ledgerEvents, userBalances } from '../src/database/privy-schema';
import { completeDeposit } from '../src/services/ledger';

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
      tokenId: 'SOL_USDC',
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
});
