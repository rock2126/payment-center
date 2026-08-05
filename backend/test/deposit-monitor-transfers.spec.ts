import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Keypair } from '@solana/web3.js';
import {
  getNewTronTokenTransfersMulti,
  getNewSolanaTokenTransfers,
  deduplicateDeposits,
  normalizeDepositTxHash,
} from '../src/routes/deposit-monitor';

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const WALLET = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const USDT = { address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', decimals: 6 };
const USDC = { address: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8', decimals: 6 };

function jsonRpcResponse(result: any) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
}

function abortError() {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
}

describe('normalizeDepositTxHash', () => {
  it('maps prefixed and unprefixed TRON hashes to one canonical key', () => {
    const hash = 'A7'.repeat(32);
    expect(normalizeDepositTxHash('tron', hash)).toBe(`0x${hash.toLowerCase()}`);
    expect(normalizeDepositTxHash('tron', `0x${hash}`)).toBe(`0x${hash.toLowerCase()}`);
  });

  it('does not alter Solana signatures', () => {
    expect(normalizeDepositTxHash('solana', '5ARUTgPg')).toBe('5ARUTgPg');
  });

  it('deduplicates historical TRON events across both hash forms', () => {
    const hash = 'a7'.repeat(32);
    const base = {
      chain: 'tron', token: 'USDT', address: WALLET, amount: '5.000000', rawAmount: '5000000',
      fromAddress: WALLET, previousBalance: '0', newBalance: '0', timestamp: new Date().toISOString(),
    };
    const deposits = deduplicateDeposits([
      { ...base, txHash: hash },
      { ...base, txHash: `0x${hash}`, newBalance: '5000000' },
    ]);
    expect(deposits).toHaveLength(1);
    expect(deposits[0]?.txHash).toBe(`0x${hash}`);
    expect(deposits[0]?.newBalance).toBe('5000000');
  });
});

describe('getNewTronTokenTransfersMulti', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses TronGrid as primary and never calls Ankr when TronGrid succeeds', async () => {
    fetchMock.mockImplementation(async (url: string, init: any) => {
      expect(String(url)).toContain('trongrid.io');
      const body = JSON.parse(init.body);
      if (body.method === 'eth_blockNumber') return jsonRpcResponse('0x64'); // 100
      if (body.method === 'eth_getLogs') {
        expect(body.params[0].toBlock).toBe('0x64'); // scan head for visible x/N progress
        return jsonRpcResponse([]);
      }
      throw new Error(`unexpected method ${body.method}`);
    });

    const out = await getNewTronTokenTransfersMulti(
      WALLET,
      { USDT, USDC },
      '', // no Ankr key configured
      { USDT: null, USDC: null },
      undefined,
      'trongrid-key',
    );

    expect(fetchMock).toHaveBeenCalled();
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).toContain('trongrid.io');
    }
    expect(out.USDT!.newestBlock).toBe(82);
    expect(out.USDC!.newestBlock).toBe(82);
    expect(out.USDT!.transfers).toEqual([]);
  });

  it('falls back to Ankr when TronGrid times out (AbortError)', async () => {
    fetchMock.mockImplementation(async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      if (String(url).includes('trongrid.io')) {
        throw abortError();
      }
      // Ankr fallback
      expect(String(url)).toContain('rpc.ankr.com/tron_jsonrpc/ankr-key');
      if (body.method === 'eth_blockNumber') return jsonRpcResponse('0x64');
      if (body.method === 'eth_getLogs') return jsonRpcResponse([]);
      throw new Error(`unexpected method ${body.method}`);
    });

    const out = await getNewTronTokenTransfersMulti(
      WALLET,
      { USDT, USDC },
      'ankr-key',
      { USDT: null, USDC: null },
      undefined,
      'trongrid-key',
    );

    const ankrCalls = fetchMock.mock.calls.filter((c: any[]) => String(c[0]).includes('rpc.ankr.com'));
    expect(ankrCalls.length).toBeGreaterThan(0);
    expect(out.USDT!.newestBlock).toBe(82);
  });

  it('parses eth_getLogs results into the correct per-symbol bucket', async () => {
    // to-topic for our wallet + address hex for USDT contract, computed the same way the
    // implementation does (base58 -> 20-byte hex), so the log matches on both filters.
    const toTopic = (await import('../src/routes/deposit-monitor')) as any; // just to force module load ordering
    fetchMock.mockImplementation(async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      if (body.method === 'eth_blockNumber') return jsonRpcResponse('0xc8'); // 200
      if (body.method === 'eth_getLogs') {
        const params = body.params[0];
        const usdtAddr = params.address[0]; // first token passed = USDT (object insertion order)
        return jsonRpcResponse([
          {
            address: usdtAddr,
            blockNumber: '0x96', // 150
            transactionHash: '0x' + 'aa'.repeat(32),
            data: '0x' + (1000000).toString(16).padStart(64, '0'),
          },
        ]);
      }
      throw new Error(`unexpected method ${body.method}`);
    });

    const out = await getNewTronTokenTransfersMulti(
      WALLET,
      { USDT, USDC },
      '',
      { USDT: null, USDC: null },
      undefined,
      'trongrid-key',
    );

    expect(out.USDT!.transfers).toHaveLength(1);
    expect(out.USDT!.transfers[0]!.amount).toBe(1000000n);
    expect(out.USDT!.transfers[0]!.confirmations).toBe(51);
    expect(out.USDC!.transfers).toHaveLength(0);
  });

  it('returns cursor-preserving fallback when no RPC provider is configured', async () => {
    const out = await getNewTronTokenTransfersMulti(
      WALLET,
      { USDT, USDC },
      '',
      { USDT: 42, USDC: null },
      undefined,
      undefined,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(out.USDT!.newestBlock).toBe(42);
    expect(out.USDC!.newestBlock).toBeNull();
  });
});

describe('getNewSolanaTokenTransfers', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const RPC_URL = 'https://rpc.ankr.com/solana/test-key';
  // Real keypair so PublicKey/getAssociatedTokenAddressSync accept it (valid base58, 32 bytes).
  const OWNER = new Keypair().publicKey.toBase58();
  const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('collects transfers from concurrently-fetched transactions and orders newestSignature first', async () => {
    const sigs = [
      { signature: 'sigNewest', err: null },
      { signature: 'sigMiddle', err: null },
      { signature: 'sigOldest', err: null },
    ];

    fetchMock.mockImplementation(async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      if (body.method === 'getSignaturesForAddress') {
        expect(body.params[1].commitment).toBe('finalized');
        return jsonRpcResponse(sigs);
      }
      if (body.method === 'getTransaction') {
        expect(body.params[1].commitment).toBe('finalized');
        const sig = body.params[0];
        // Only "sigMiddle" represents a real incoming transfer to OWNER.
        if (sig === 'sigMiddle') {
          return jsonRpcResponse({
            meta: {
              err: null,
              preTokenBalances: [{ accountIndex: 0, uiTokenAmount: { amount: '1000' } }],
              postTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '5000' } }],
            },
          });
        }
        return jsonRpcResponse({
          meta: { err: null, preTokenBalances: [], postTokenBalances: [] },
        });
      }
      throw new Error(`unexpected method ${body.method}`);
    });

    const { transfers, newestSignature } = await getNewSolanaTokenTransfers(RPC_URL, OWNER, MINT, null);

    expect(newestSignature).toBe('sigNewest');
    expect(transfers).toEqual([{ signature: 'sigMiddle', amount: 4000n }]);
  });

  it('skips a single aborted getTransaction call without losing the other transfers', async () => {
    const sigs = [
      { signature: 'sigA', err: null },
      { signature: 'sigB', err: null },
    ];

    fetchMock.mockImplementation(async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      if (body.method === 'getSignaturesForAddress') return jsonRpcResponse(sigs);
      if (body.method === 'getTransaction') {
        if (body.params[0] === 'sigA') throw abortError();
        return jsonRpcResponse({
          meta: {
            err: null,
            preTokenBalances: [{ accountIndex: 0, uiTokenAmount: { amount: '0' } }],
            postTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '2500' } }],
          },
        });
      }
      throw new Error(`unexpected method ${body.method}`);
    });

    const { transfers, newestSignature } = await getNewSolanaTokenTransfers(RPC_URL, OWNER, MINT, null);

    // sigA (newest) failed to fetch — the cursor must NOT advance past it, only up to the
    // newest signature that was confirmed successful (sigB). Advancing to sigA would make the
    // next scan's `until: sigA` permanently exclude sigA from ever being retried.
    expect(newestSignature).toBe('sigB');
    expect(transfers).toEqual([{ signature: 'sigB', amount: 2500n }]);
  });

  it('does not advance the cursor at all when the single newest signature fails (would otherwise silently drop a real deposit)', async () => {
    const sigs = [{ signature: 'sigOnly', err: null }];

    fetchMock.mockImplementation(async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      if (body.method === 'getSignaturesForAddress') return jsonRpcResponse(sigs);
      if (body.method === 'getTransaction') throw abortError();
      throw new Error(`unexpected method ${body.method}`);
    });

    const { transfers, newestSignature } = await getNewSolanaTokenTransfers(RPC_URL, OWNER, MINT, 'previous-sig');

    // If this "sigOnly" transaction actually was a deposit, advancing the cursor past it here
    // would mean it's never looked at again. Must stay at the prior cursor so it's retried.
    expect(newestSignature).toBe('previous-sig');
    expect(transfers).toEqual([]);
  });

  it('keeps the cursor when the signature is indexed but getTransaction is not ready yet', async () => {
    fetchMock.mockImplementation(async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      if (body.method === 'getSignaturesForAddress') {
        return jsonRpcResponse([{ signature: 'sigIndexing', err: null }]);
      }
      if (body.method === 'getTransaction') return jsonRpcResponse(null);
      throw new Error(`unexpected method ${body.method}`);
    });

    const { transfers, newestSignature } = await getNewSolanaTokenTransfers(RPC_URL, OWNER, MINT, 'previous-sig');

    expect(transfers).toEqual([]);
    expect(newestSignature).toBe('previous-sig');
  });

  it('returns empty transfers and keeps the cursor when getSignaturesForAddress itself aborts', async () => {
    fetchMock.mockImplementation(async () => {
      throw abortError();
    });

    const { transfers, newestSignature } = await getNewSolanaTokenTransfers(RPC_URL, OWNER, MINT, 'previous-sig');

    expect(transfers).toEqual([]);
    expect(newestSignature).toBe('previous-sig');
  });

  it('drops `until` and retries once when the RPC node has pruned the cursor signature (JSON-RPC error, HTTP 200) — otherwise the cursor is stuck forever', async () => {
    // Real production behavior seen from Ankr: HTTP 200 with a JSON-RPC-level error body
    // (code -32020 "Transaction ... not found") when `until` points at a signature the node
    // no longer has. `sigResult.result || []` would silently treat this as "no new signatures"
    // every single call, forever, with zero error logs — a permanent stall, not a transient blip.
    let callCount = 0;
    const freshSigs = [{ signature: 'sigFresh', err: null }];

    fetchMock.mockImplementation(async (url: string, init: any) => {
      const body = JSON.parse(init.body);
      if (body.method === 'getSignaturesForAddress') {
        callCount++;
        if (body.params[1]?.until) {
          // First call includes `until` (the pruned cursor) — node rejects it.
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32020, message: 'Transaction old-pruned-sig not found' } }),
            { status: 200 },
          );
        }
        // Retry without `until` succeeds with the latest signatures.
        return jsonRpcResponse(freshSigs);
      }
      if (body.method === 'getTransaction') {
        return jsonRpcResponse({
          meta: {
            err: null,
            preTokenBalances: [{ accountIndex: 0, uiTokenAmount: { amount: '0' } }],
            postTokenBalances: [{ accountIndex: 0, mint: MINT, owner: OWNER, uiTokenAmount: { amount: '1000' } }],
          },
        });
      }
      throw new Error(`unexpected method ${body.method}`);
    });

    const { transfers, newestSignature } = await getNewSolanaTokenTransfers(RPC_URL, OWNER, MINT, 'old-pruned-sig');

    expect(callCount).toBe(2); // one rejected attempt with `until`, one retry without it
    expect(newestSignature).toBe('sigFresh'); // cursor actually moves instead of staying stuck forever
    expect(transfers).toEqual([{ signature: 'sigFresh', amount: 1000n }]);
  });
});
