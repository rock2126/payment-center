import type { Env } from '../index';
import { checkWalletDeposits, TOKEN_CONFIG } from '../routes/deposit-monitor';
import { publishDepositStatus } from '../websocket';

interface PendingDepositRow {
  depositId: string;
  txHash: string;
  userId: string;
  fromAddress: string;
  sourceToAddress: string | null;
  sourceChainNetwork: string;
  sourceContractAddress: string;
  amount: string;
  confirmations: number;
  requiredConfirmations: number;
}

export interface DepositConfirmationResult {
  scanned: number;
  updated: number;
  finalized: number;
  completed: number;
  errors: number;
}

const CHAIN_BY_NETWORK: Record<string, 'ethereum' | 'tron' | 'solana'> = {
  ethereum: 'ethereum',
  eth: 'ethereum',
  tron: 'tron',
  solana: 'solana',
  sol: 'solana',
};

export function calculateBlockConfirmations(latestBlock: number, transactionBlock: number, required: number): number {
  if (!Number.isFinite(latestBlock) || !Number.isFinite(transactionBlock) || latestBlock < transactionBlock) return 0;
  return Math.min(required, Math.max(1, latestBlock - transactionBlock + 1));
}

async function rpc(url: string, method: string, params: unknown[], headers: Record<string, string> = {}): Promise<any> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`${method} HTTP ${response.status}`);
  const body = await response.json() as any;
  if (body?.error) throw new Error(`${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body?.result;
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const output = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      output[index] = await fn(items[index]!);
    }
  }));
  return output;
}

async function getEvmConfirmations(env: Env, rows: PendingDepositRow[]): Promise<Map<string, number>> {
  const ankrUrl = env.ANKR_API_KEY ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}` : '';
  const primaryUrl = env.ETHEREUM_RPC_URL || ankrUrl;
  if (!primaryUrl) throw new Error('No Ethereum RPC provider configured');
  const scan = async (url: string) => {
    const latestHex = await rpc(url, 'eth_blockNumber', []);
    const latestBlock = parseInt(latestHex, 16);
    const values = await mapWithConcurrency(rows, 8, async (row) => {
      const receipt = await rpc(url, 'eth_getTransactionReceipt', [row.txHash]);
      if (!receipt?.blockNumber || receipt.status === '0x0') return 0;
      return calculateBlockConfirmations(latestBlock, parseInt(receipt.blockNumber, 16), row.requiredConfirmations);
    });
    return new Map(rows.map((row, index) => [row.depositId, values[index] ?? 0]));
  };
  try {
    return await scan(primaryUrl);
  } catch (error) {
    if (!ankrUrl || ankrUrl === primaryUrl) throw error;
    console.warn(`[DepositConfirmation] Ethereum primary RPC failed, falling back to Ankr: ${error instanceof Error ? error.message : error}`);
    return scan(ankrUrl);
  }
}

async function getTronConfirmations(env: Env, rows: PendingDepositRow[]): Promise<Map<string, number>> {
  const ankrUrl = env.ANKR_API_KEY ? `https://rpc.ankr.com/tron_jsonrpc/${env.ANKR_API_KEY}` : '';
  const tronGridHeaders = env.TRONGRID_API_KEY ? { 'TRON-PRO-API-KEY': env.TRONGRID_API_KEY } : undefined;
  const call = async (method: string, params: unknown[]) => {
    if (tronGridHeaders) {
      try {
        return await rpc('https://api.trongrid.io/jsonrpc', method, params, tronGridHeaders);
      } catch (error) {
        console.warn(`[DepositConfirmation] TronGrid ${method} failed, falling back to Ankr: ${error instanceof Error ? error.message : error}`);
      }
    }
    if (!ankrUrl) throw new Error('No TRON RPC provider configured');
    return rpc(ankrUrl, method, params);
  };
  const latestBlock = parseInt(await call('eth_blockNumber', []), 16);
  const values = await mapWithConcurrency(rows, 8, async (row) => {
    const hash = row.txHash.startsWith('0x') ? row.txHash : `0x${row.txHash}`;
    const receipt = await call('eth_getTransactionReceipt', [hash]);
    if (!receipt?.blockNumber || receipt.status === '0x0') return 0;
    return calculateBlockConfirmations(latestBlock, parseInt(receipt.blockNumber, 16), row.requiredConfirmations);
  });
  return new Map(rows.map((row, index) => [row.depositId, values[index] ?? 0]));
}

async function getSolanaConfirmations(env: Env, rows: PendingDepositRow[]): Promise<Map<string, number>> {
  if (!env.ANKR_API_KEY) throw new Error('ANKR_API_KEY is required for Solana confirmation tracking');
  const url = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;
  const output = new Map<string, number>();
  for (let index = 0; index < rows.length; index += 256) {
    const chunk = rows.slice(index, index + 256);
    const statuses = await rpc(url, 'getSignatureStatuses', [chunk.map((row) => row.txHash), { searchTransactionHistory: true }]);
    const values = statuses?.value ?? [];
    chunk.forEach((row, statusIndex) => {
      const status = values[statusIndex];
      if (!status || status.err) return output.set(row.depositId, 0);
      if (status.confirmationStatus === 'finalized') return output.set(row.depositId, row.requiredConfirmations);
      const observed = typeof status.confirmations === 'number' ? status.confirmations : 1;
      output.set(row.depositId, Math.min(row.requiredConfirmations - 1, Math.max(1, observed)));
    });
  }
  return output;
}

function tokenSymbol(chain: 'ethereum' | 'tron' | 'solana', contractAddress: string): string | null {
  const tokens = TOKEN_CONFIG[chain] as Record<string, { address: string }>;
  const entry = Object.entries(tokens).find(([, config]) => chain === 'ethereum'
    ? config.address.toLowerCase() === contractAddress.toLowerCase()
    : config.address === contractAddress);
  return entry?.[0] ?? null;
}

async function resolveSourceAddress(env: Env, row: PendingDepositRow, chain: string): Promise<string | null> {
  if (row.sourceToAddress) return row.sourceToAddress;
  const fallback = await env.D1_SAFEHERON_DATABASE?.prepare(
    'SELECT address FROM monitored_wallets WHERE user_id = ? AND chain = ? LIMIT 1',
  ).bind(row.userId, chain).first<{ address: string }>();
  return fallback?.address ?? null;
}

async function finalizeDeposit(env: Env, row: PendingDepositRow, chain: 'ethereum' | 'tron' | 'solana'): Promise<boolean> {
  const symbol = tokenSymbol(chain, row.sourceContractAddress);
  const address = await resolveSourceAddress(env, row, chain);
  if (!symbol || !address) {
    throw new Error(`Cannot resolve source metadata for deposit=${row.depositId} chain=${chain}`);
  }

  await checkWalletDeposits(env, chain, address, row.userId, {
    assetAddress: row.sourceContractAddress,
    rawAmount: row.amount,
    txHash: row.txHash,
    fromAddress: row.fromAddress,
    confirmations: row.requiredConfirmations,
  });
  const completed = await env.D1_SAFEHERON_DATABASE!.prepare(
    'SELECT status FROM chain_deposits WHERE deposit_id = ?',
  ).bind(row.depositId).first<{ status: string }>();
  return completed?.status === 'completed';
}

export async function processPendingDepositConfirmations(env: Env): Promise<DepositConfirmationResult> {
  const result: DepositConfirmationResult = { scanned: 0, updated: 0, finalized: 0, completed: 0, errors: 0 };
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) return result;

  const lockToken = crypto.randomUUID();
  const now = Date.now();
  const lease = await d1.prepare(`
    INSERT INTO deposit_confirmation_leases (lock_id, token, expires_at)
    VALUES ('global', ?, ?)
    ON CONFLICT(lock_id) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
    WHERE deposit_confirmation_leases.expires_at < ?
    RETURNING token
  `).bind(lockToken, now + 10 * 60_000, now).first<{ token: string }>();
  if (lease?.token !== lockToken) return result;

  try {
    const rowsResult = await d1.prepare(`
      SELECT deposit_id AS depositId, transaction_id AS txHash, user_id AS userId,
             from_address AS fromAddress, source_to_address AS sourceToAddress,
             source_chain_network AS sourceChainNetwork, source_contract_address AS sourceContractAddress,
             amount, COALESCE(confirmations, 0) AS confirmations,
             COALESCE(required_confirmations, 1) AS requiredConfirmations
        FROM chain_deposits
       WHERE status IN ('pending', 'confirming')
         AND transaction_id IS NOT NULL
         AND source_chain_network IN ('Ethereum', 'Tron', 'Solana')
         AND source_contract_address IS NOT NULL
      ORDER BY updated_at ASC
       LIMIT 100
    `).all<PendingDepositRow>();
    const rows = rowsResult.results ?? [];
    result.scanned = rows.length;
    if (!rows.length) return result;

    const progress = new Map<string, number>();
    for (const network of ['Ethereum', 'Tron', 'Solana'] as const) {
      const chainRows = rows.filter((row) => row.sourceChainNetwork === network && row.confirmations < row.requiredConfirmations);
      if (!chainRows.length) continue;
      try {
        const chainProgress = network === 'Ethereum'
          ? await getEvmConfirmations(env, chainRows)
          : network === 'Tron'
            ? await getTronConfirmations(env, chainRows)
            : await getSolanaConfirmations(env, chainRows);
        chainProgress.forEach((value, key) => progress.set(key, value));
      } catch (error) {
        result.errors += chainRows.length;
        console.error(`[DepositConfirmation] ${network} progress failed:`, error);
      }
    }

    for (const row of rows) {
      const chain = CHAIN_BY_NETWORK[row.sourceChainNetwork.toLowerCase()];
      if (!chain) continue;
      const observed = progress.get(row.depositId) ?? row.confirmations;
      const nextConfirmations = Math.max(row.confirmations, observed);

      // 🔥 链回滚（reorg）检测：链上确认数显著低于当前已记录确认数，说明交易被重组/移除。
      // 用「下降超过一半」作为保守阈值，避免把 RPC 节点短暂不同步误判为回滚。
      // 只有当前确认数已 >= 2（说明之前确实确认过）才可能触发回滚。
      if (row.confirmations >= 2 && observed < row.confirmations / 2) {
        await d1.prepare(`
          UPDATE chain_deposits
             SET status = 'failed', updated_at = ?
           WHERE deposit_id = ? AND status IN ('pending', 'confirming')
        `).bind(Date.now(), row.depositId).run();
        result.updated++;
        console.warn(`[DepositConfirmation] ⚠️ Chain reorg detected, marking deposit failed: ${row.depositId} confirmations ${row.confirmations} → ${observed}`);
        continue;
      }

      if (nextConfirmations > row.confirmations) {
        await d1.prepare(`
          UPDATE chain_deposits
             SET confirmations = ?, status = 'confirming', updated_at = ?
           WHERE deposit_id = ? AND status IN ('pending', 'confirming') AND COALESCE(confirmations, 0) < ?
        `).bind(nextConfirmations, Date.now(), row.depositId, nextConfirmations).run();
        result.updated++;
        const symbol = tokenSymbol(chain, row.sourceContractAddress) ?? row.sourceContractAddress;
        // At the threshold the existing completion pipeline emits confirming and completed
        // with canonical source metadata; avoid sending a duplicate 32/32 confirming event here.
        if (env.WEBSOCKET_DO && nextConfirmations < row.requiredConfirmations) {
          await publishDepositStatus(env as Env & { WEBSOCKET_DO: DurableObjectNamespace }, row.userId, {
            depositId: row.depositId,
            status: 'confirming',
            chain,
            token: symbol,
            amount: row.amount,
            txHash: row.txHash,
            confirmations: nextConfirmations,
            requiredConfirmations: row.requiredConfirmations,
          }).catch((error) => console.error(`[DepositConfirmation] WS publish failed for ${row.depositId}:`, error));
        }
      } else if (nextConfirmations < row.requiredConfirmations) {
        // Move checked-but-stalled rows to the back of the oldest-first queue so a large set of
        // dropped transactions cannot permanently starve newer deposits beyond the LIMIT.
        await d1.prepare(`
          UPDATE chain_deposits SET updated_at = ?
           WHERE deposit_id = ? AND status IN ('pending', 'confirming')
        `).bind(Date.now(), row.depositId).run();
      }

      if (nextConfirmations < row.requiredConfirmations) continue;
      result.finalized++;
      try {
        if (await finalizeDeposit(env, { ...row, confirmations: nextConfirmations }, chain)) result.completed++;
      } catch (error) {
        result.errors++;
        console.error(`[DepositConfirmation] Finalization failed for ${row.depositId}:`, error);
      }
    }
    return result;
  } finally {
    await d1.prepare(
      "DELETE FROM deposit_confirmation_leases WHERE lock_id = 'global' AND token = ?",
    ).bind(lockToken).run();
  }
}