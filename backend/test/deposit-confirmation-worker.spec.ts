import { beforeEach, describe, expect, it, vi } from 'vitest';

const { checkWalletDepositsMock } = vi.hoisted(() => ({
  checkWalletDepositsMock: vi.fn(),
}));

vi.mock('../src/routes/deposit-monitor', () => ({
  checkWalletDeposits: checkWalletDepositsMock,
  TOKEN_CONFIG: {
    ethereum: {
      USDT: { address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
    },
    tron: {
      USDT: { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6 },
    },
    solana: {
      USDC: { address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
    },
  },
}));

import {
  calculateBlockConfirmations,
  processPendingDepositConfirmations,
} from '../src/cron/deposit-confirmation-worker';

function createKv() {
  const values = new Map<string, string>();
  return {
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => { values.set(key, value); }),
    delete: vi.fn(async (key: string) => { values.delete(key); }),
  };
}

function createD1(row: Record<string, unknown>, completedStatus = 'confirming') {
  const updates: unknown[][] = [];
  const prepare = vi.fn((sql: string) => {
    const bindings: unknown[] = [];
    const statement = {
      bind: vi.fn((...args: unknown[]) => {
        bindings.push(...args);
        return statement;
      }),
      all: vi.fn(async () => ({ results: [row] })),
      first: vi.fn(async () => {
        if (sql.includes('INSERT INTO deposit_confirmation_leases')) return { token: bindings[0] };
        if (sql.includes('SELECT status FROM chain_deposits')) return { status: completedStatus };
        return null;
      }),
      run: vi.fn(async () => {
        if (sql.includes('UPDATE chain_deposits')) updates.push([...bindings]);
        return { success: true };
      }),
    };
    return statement;
  });
  return { prepare, updates };
}

describe('pending deposit confirmation worker', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    checkWalletDepositsMock.mockReset();
  });

  it('calculates conservative block confirmations', () => {
    expect(calculateBlockConfirmations(131, 100, 32)).toBe(32);
    expect(calculateBlockConfirmations(109, 100, 32)).toBe(10);
    expect(calculateBlockConfirmations(99, 100, 32)).toBe(0);
  });

  it('advances Ethereum below 32 confirmations without completing the deposit', async () => {
    const d1 = createD1({
      depositId: 'DEP-ETH-1',
      txHash: '0xabc',
      userId: '137619966',
      fromAddress: '0xsender',
      sourceToAddress: '0xrecipient',
      sourceChainNetwork: 'Ethereum',
      sourceContractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      amount: '5100000',
      confirmations: 1,
      requiredConfirmations: 32,
    });
    const broadcasts: Request[] = [];
    const env = {
      D1_SAFEHERON_DATABASE: d1,
      KV: createKv(),
      ETHEREUM_RPC_URL: 'https://ethereum.test',
      WEBSOCKET_DO: {
        idFromName: (name: string) => name,
        get: () => ({ fetch: vi.fn(async (request: Request) => {
          broadcasts.push(request);
          return new Response('{}');
        }) }),
      },
    } as any;
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      const result = request.method === 'eth_blockNumber'
        ? '0x6d'
        : { blockNumber: '0x64', status: '0x1' };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    }));

    const result = await processPendingDepositConfirmations(env);

    expect(result).toEqual({ scanned: 1, updated: 1, finalized: 0, completed: 0, errors: 0 });
    expect(d1.updates[0]?.[0]).toBe(10);
    expect(checkWalletDepositsMock).not.toHaveBeenCalled();
    expect(broadcasts).toHaveLength(10);
    const payload = await broadcasts[0]!.json() as any;
    expect(payload.message.data).toMatchObject({
      status: 'confirming',
      confirmations: 10,
      requiredConfirmations: 32,
      txHash: '0xabc',
    });
  });

  it('routes a finalized Solana deposit through the existing completion pipeline', async () => {
    const d1 = createD1({
      depositId: 'DEP-SOL-1',
      txHash: 'sol-signature',
      userId: '137619966',
      fromAddress: 'sender',
      sourceToAddress: 'recipient',
      sourceChainNetwork: 'Solana',
      sourceContractAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      amount: '5100000',
      confirmations: 1,
      requiredConfirmations: 32,
    }, 'completed');
    const env = {
      D1_SAFEHERON_DATABASE: d1,
      KV: createKv(),
      ANKR_API_KEY: 'test-key',
    } as any;
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { value: [{ confirmationStatus: 'finalized', confirmations: null, err: null }] },
    }))));
    checkWalletDepositsMock.mockResolvedValue([{ txHash: 'sol-signature' }]);

    const result = await processPendingDepositConfirmations(env);

    expect(result).toEqual({ scanned: 1, updated: 1, finalized: 1, completed: 1, errors: 0 });
    expect(checkWalletDepositsMock).toHaveBeenCalledWith(env, 'solana', 'recipient', '137619966', {
      assetAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      rawAmount: '5100000',
      txHash: 'sol-signature',
      fromAddress: 'sender',
      confirmations: 32,
    });
  });

  it('marks a deposit failed when the chain reorgs confirmations below half', async () => {
    const d1 = createD1({
      depositId: 'DEP-ETH-REORG',
      txHash: '0xreorg',
      userId: '137619966',
      fromAddress: '0xsender',
      sourceToAddress: '0xrecipient',
      sourceChainNetwork: 'Ethereum',
      sourceContractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      amount: '5100000',
      confirmations: 20,
      requiredConfirmations: 32,
    });
    const env = {
      D1_SAFEHERON_DATABASE: d1,
      KV: createKv(),
      ETHEREUM_RPC_URL: 'https://ethereum.test',
    } as any;
    // 链上回滚：receipt 找不到 → getEvmConfirmations 返回 0，远低于当前 20
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: null,
    }))));

    const result = await processPendingDepositConfirmations(env);

    expect(result).toEqual({ scanned: 1, updated: 1, finalized: 0, completed: 0, errors: 0 });
    // 回滚 UPDATE 的 bindings 是 [updated_at, depositId]，status 置为 failed
    expect(d1.updates[0]?.[1]).toBe('DEP-ETH-REORG');
    expect(checkWalletDepositsMock).not.toHaveBeenCalled();
  });

  it('does not mark failed when confirmations dip only slightly (RPC lag, not reorg)', async () => {
    const d1 = createD1({
      depositId: 'DEP-ETH-LAG',
      txHash: '0xlag',
      userId: '137619966',
      fromAddress: '0xsender',
      sourceToAddress: '0xrecipient',
      sourceChainNetwork: 'Ethereum',
      sourceContractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      amount: '5100000',
      confirmations: 20,
      requiredConfirmations: 32,
    });
    const env = {
      D1_SAFEHERON_DATABASE: d1,
      KV: createKv(),
      ETHEREUM_RPC_URL: 'https://ethereum.test',
    } as any;
    // 链上确认数 15，仅轻微下降（20 → 15，未低于一半），不应标记 failed
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body));
      const result = request.method === 'eth_blockNumber'
        ? '0x6d'
        : { blockNumber: '0x64', status: '0x1' };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }));
    }));

    const result = await processPendingDepositConfirmations(env);

    // 20 → 15 未触发回滚（result.updated 保持 0）；nextConfirmations = max(20, 15) = 20，
    // 无推进、无完成。停滞分支会更新 updated_at，但不改变 status。
    expect(result).toEqual({ scanned: 1, updated: 0, finalized: 0, completed: 0, errors: 0 });
    expect(checkWalletDepositsMock).not.toHaveBeenCalled();
  });
});