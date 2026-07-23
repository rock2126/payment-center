import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isSolanaSignatureConfirmed,
  SafeheronTransactionService,
} from '../src/services/safeheron/transaction.service';
import type { Env } from '../src/index';

const clientPost = vi.hoisted(() => vi.fn());

vi.mock('../src/services/safeheron/client', () => ({
  createSafeheronClient: () => ({ post: clientPost }),
}));

const env = { ANKR_API_KEY: 'test-key' } as Env;

function rpcResponse(value: unknown): Response {
  return new Response(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    result: { value: [value] },
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('isSolanaSignatureConfirmed', () => {
  it.each(['confirmed', 'finalized'])('accepts a successful %s signature', async (confirmationStatus) => {
    const fetchMock = vi.fn(async () => rpcResponse({ err: null, confirmationStatus }));

    await expect(isSolanaSignatureConfirmed(env, 'signature', fetchMock)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://rpc.ankr.com/solana/test-key',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getSignatureStatuses',
          params: [['signature'], { searchTransactionHistory: true }],
        }),
      }),
    );
  });

  it('rejects a signature with an on-chain error', async () => {
    const fetchMock = vi.fn(async () => rpcResponse({
      err: { InstructionError: [0, 'Custom'] },
      confirmationStatus: 'confirmed',
    }));

    await expect(isSolanaSignatureConfirmed(env, 'failed-signature', fetchMock)).resolves.toBe(false);
  });

  it('does not accept an unconfirmed signature', async () => {
    const fetchMock = vi.fn(async () => rpcResponse({ err: null, confirmationStatus: 'processed' }));

    await expect(isSolanaSignatureConfirmed(env, 'processing-signature', fetchMock)).resolves.toBe(false);
  });

  it('falls back safely when the RPC request fails', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('RPC unavailable'); });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(isSolanaSignatureConfirmed(env, 'signature', fetchMock)).resolves.toBe(false);
    expect(warnSpy).toHaveBeenCalledOnce();
    warnSpy.mockRestore();
  });
});

describe('SafeheronTransactionService MUSD status acceleration', () => {
  beforeEach(() => {
    clientPost.mockReset();
    vi.unstubAllGlobals();
  });

  it('promotes a broadcasting MUSD issuance after Solana confirms it', async () => {
    clientPost.mockResolvedValue({
      txKey: 'safeheron-id',
      txHash: 'signature',
      transactionStatus: 'BROADCASTING',
    });
    vi.stubGlobal('fetch', vi.fn(async () => rpcResponse({ err: null, confirmationStatus: 'confirmed' })));

    const result = await new SafeheronTransactionService(env).getTransactionStatus('musdissue_deposit-1');

    expect(result?.status).toBe('success');
    expect(result?.txHash).toBe('signature');
  });

  it('keeps a broadcasting MUSD issuance non-terminal while Solana has not confirmed it', async () => {
    clientPost.mockResolvedValue({
      txKey: 'safeheron-id',
      txHash: 'signature',
      transactionStatus: 'BROADCASTING',
    });
    vi.stubGlobal('fetch', vi.fn(async () => rpcResponse({ err: null, confirmationStatus: 'processed' })));

    const result = await new SafeheronTransactionService(env).getTransactionStatus('musdissue_deposit-2');

    expect(result?.status).toBe('broadcasting');
  });

  it('does not query Solana for unrelated Safeheron transactions', async () => {
    clientPost.mockResolvedValue({
      txKey: 'safeheron-id',
      txHash: 'signature',
      transactionStatus: 'BROADCASTING',
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await new SafeheronTransactionService(env).getTransactionStatus('settlement_1');

    expect(result?.status).toBe('broadcasting');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
