import Decimal from 'decimal.js';
import { drizzle } from 'drizzle-orm/d1';
import { and, asc, eq, gt, gte, lt, sql } from 'drizzle-orm';
import type { Env } from '../index';
import {
  gasProviderDailySpend,
  gasReconciliationRecords,
  gasReconciliationRuns,
  gasTopupRecords,
  gasTransactions,
} from '../database/privy-schema';
import { safeheronTransactions } from '../database/safeheron-schema';
import { createAmlService } from './safeheron/aml.service';
import { getSolPriceUsd } from '../utils/sol-price';
import { getEvmNativePriceUsd } from '../utils/evm-price';
import { getTrxPriceUsd } from '../utils/trx-price';

type OnchainGas = { amount: Decimal; currency: string; source: string };

/** 财务统一差异口径：绝对差不超过 $0.10，或不超过账单价值的 5%，视为匹配。 */
export function compareGasUsd(billValue: string | number, onchainValue: string | number): {
  status: 'matched' | 'mismatch'; differenceUsd: string; toleranceUsd: string;
} {
  const bill = new Decimal(billValue);
  const onchain = new Decimal(onchainValue);
  const difference = bill.minus(onchain);
  const tolerance = Decimal.max('0.1', bill.abs().mul('0.05'));
  return {
    status: difference.abs().lte(tolerance) ? 'matched' : 'mismatch',
    differenceUsd: difference.toFixed(8),
    toleranceUsd: tolerance.toFixed(8),
  };
}

function dateRange(date: string): { start: number; end: number } {
  const start = Date.parse(`${date}T00:00:00.000Z`);
  if (!Number.isFinite(start)) throw new Error('invalid reconciliation date');
  return { start, end: start + 24 * 60 * 60 * 1000 };
}

function defaultDate(): string {
  return new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function priceUsd(env: Env, symbol: string): Promise<number> {
  const normalized = symbol.toUpperCase();
  if (['USD', 'USDT', 'USDC'].includes(normalized)) return 1;
  if (normalized === 'SOL') return getSolPriceUsd(env);
  if (normalized === 'TRX') return getTrxPriceUsd(env);
  if (normalized === 'ETH') return getEvmNativePriceUsd(env, 'ETH');
  if (normalized === 'BNB') return getEvmNativePriceUsd(env, 'BNB');
  return 0;
}

async function rpc(url: string, method: string, params: unknown[]): Promise<any> {
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`RPC ${method} HTTP ${response.status}`);
  const body = await response.json() as any;
  if (body.error) throw new Error(`RPC ${method}: ${body.error.message ?? JSON.stringify(body.error)}`);
  return body.result;
}

async function fetchOnchainGas(env: Env, txHash: string, chainId: string): Promise<OnchainGas | null> {
  try {
    const chain = chainId.toUpperCase();
    if (chain === 'SOL' || chain === 'SOLANA') {
      const result = await rpc(`https://rpc.ankr.com/solana/${env.ANKR_API_KEY ?? ''}`, 'getTransaction', [txHash, { encoding: 'json', maxSupportedTransactionVersion: 0 }]);
      const fee = Number(result?.meta?.fee ?? 0) / 1e9;
      return fee >= 0 ? { amount: new Decimal(fee), currency: 'SOL', source: 'solana_getTransaction' } : null;
    }
    if (chain === 'TRON' || chain === 'TRX') {
      const response = await fetch('https://api.trongrid.io/wallet/gettransactioninfobyid', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...(env.TRONGRID_API_KEY ? { 'TRON-PRO-API-KEY': env.TRONGRID_API_KEY } : {}) },
        body: JSON.stringify({ value: txHash }),
      });
      if (!response.ok) throw new Error(`Tron receipt HTTP ${response.status}`);
      const body = await response.json() as any;
      return body?.fee != null ? { amount: new Decimal(body.fee).div(1e6), currency: 'TRX', source: 'trongrid_receipt' } : null;
    }
    const isBnb = ['BNB', 'BSC', 'BSC_BNB'].includes(chain);
    const url = isBnb ? `https://rpc.ankr.com/bsc/${env.ANKR_API_KEY ?? ''}` : `https://rpc.ankr.com/eth/${env.ANKR_API_KEY ?? ''}`;
    const receipt = await rpc(url, 'eth_getTransactionReceipt', [txHash]);
    if (!receipt?.gasUsed || !receipt?.effectiveGasPrice) return null;
    const wei = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice);
    return { amount: new Decimal(wei.toString()).div('1e18'), currency: isBnb ? 'BNB' : 'ETH', source: 'evm_receipt' };
  } catch (error) {
    console.warn(`[GasRecon] receipt lookup failed chain=${chainId} tx=${txHash}: ${error instanceof Error ? error.message : error}`);
    return null;
  }
}

async function resolveOnchainGas(env: Env, txHash: string | null, chainId: string): Promise<OnchainGas | null> {
  if (!txHash || !env.D1_SAFEHERON_DATABASE) return null;
  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const stored = await db.select({ amount: gasTransactions.gasAmount, currency: gasTransactions.gasCurrency })
    .from(gasTransactions).where(eq(gasTransactions.txHash, txHash)).limit(1).get();
  if (stored?.amount && stored.currency) {
    try { return { amount: new Decimal(stored.amount), currency: stored.currency, source: 'gas_transactions' }; } catch {}
  }
  return fetchOnchainGas(env, txHash, chainId);
}

async function upsertRecord(env: Env, input: {
  reconDate: string; provider: string; providerTxKey: string; txHash?: string | null; chainId?: string | null;
  gasCurrency?: string | null; billAmount: Decimal; onchain?: OnchainGas | null; statusOverride?: string; details?: Record<string, unknown>;
}) {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const billFx = await priceUsd(env, input.gasCurrency ?? 'USD');
  const onchainFx = input.onchain ? await priceUsd(env, input.onchain.currency) : 0;
  const billValue = input.billAmount.mul(billFx);
  const onchainValue = input.onchain ? input.onchain.amount.mul(onchainFx) : null;
  const difference = onchainValue ? billValue.minus(onchainValue) : null;
  const comparison = onchainValue == null ? null : compareGasUsd(billValue.toFixed(), onchainValue.toFixed());
  const status = input.statusOverride ?? (comparison?.status ?? 'missing_onchain');
  const values = {
    reconDate: input.reconDate, provider: input.provider, providerTxKey: input.providerTxKey,
    txHash: input.txHash ?? null, chainId: input.chainId ?? null,
    gasCurrency: input.gasCurrency ?? null, billAmount: input.billAmount.toFixed(),
    onchainAmount: input.onchain?.amount.toFixed() ?? null,
    fxRateUsd: onchainFx > 0 ? String(onchainFx) : null,
    billValueUsd: billValue.toFixed(8), onchainValueUsd: onchainValue?.toFixed(8) ?? null,
    differenceUsd: difference?.toFixed(8) ?? null, status,
    details: JSON.stringify({ billFx, onchainFx, onchainCurrency: input.onchain?.currency ?? null, onchainSource: input.onchain?.source ?? null, ...input.details }),
    reconciledAt: Date.now(),
  };
  await db.insert(gasReconciliationRecords).values(values).onConflictDoUpdate({
    target: [gasReconciliationRecords.provider, gasReconciliationRecords.providerTxKey], set: values,
  });
  return values;
}

async function reconcileSafeheron(env: Env, date: string): Promise<void> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const { start, end } = dateRange(date);
  const api = createAmlService(env);
  const pageSize = 100;
  let lastId = 0;

  // 使用主键游标分页，避免原来的 limit(500) 静默漏掉大交易日的后续记录；游标也比
  // OFFSET 更适合执行期间仍可能有状态更新的账务表。
  while (true) {
    const rows = await db.select().from(safeheronTransactions).where(and(
      eq(safeheronTransactions.status, 'success'),
      gte(safeheronTransactions.updatedAt, new Date(start)),
      lt(safeheronTransactions.updatedAt, new Date(end)),
      gt(safeheronTransactions.id, lastId),
    )).orderBy(asc(safeheronTransactions.id)).limit(pageSize).all();
    if (!rows.length) break;

    for (let offset = 0; offset < rows.length; offset += 5) {
      await Promise.all(rows.slice(offset, offset + 5).map(async (tx) => {
        const providerTxKey = tx.safeheronTxId ?? tx.txKey;
        try {
          const bill = await api.getGasTransactionsByTxKey(providerTxKey);
          const onchain = await resolveOnchainGas(env, tx.txHash, tx.chainType);
          await upsertRecord(env, {
            reconDate: date, provider: 'Safeheron Gas Service', providerTxKey,
            txHash: tx.txHash, chainId: tx.chainType, gasCurrency: bill.symbol,
            billAmount: new Decimal(bill.totalAmount || '0'), onchain,
            details: { detailList: bill.detailList },
          });
        } catch (error) {
          await upsertRecord(env, {
            reconDate: date, provider: 'Safeheron Gas Service', providerTxKey,
            txHash: tx.txHash, chainId: tx.chainType, billAmount: new Decimal(0),
            statusOverride: 'provider_error', details: { error: error instanceof Error ? error.message : String(error) },
          });
        }
      }));
    }

    lastId = rows[rows.length - 1]!.id;
    if (rows.length < pageSize) break;
  }
}

async function reconcileAggregateProviders(env: Env, date: string): Promise<void> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const { start, end } = dateRange(date);
  const providers = [
    { key: 'privy-gas-sponsorship', label: 'Privy Gas Sponsorship', billCurrency: 'USD' },
    { key: 'catfee', label: 'CatFee', billCurrency: 'USD' },
    { key: 'tronsave', label: 'TronSave', billCurrency: 'USD' },
  ] as const;
  for (const provider of providers) {
    const daily = await db.select({ amount: gasProviderDailySpend.amountUsd }).from(gasProviderDailySpend).where(and(
      eq(gasProviderDailySpend.provider, provider.label), eq(gasProviderDailySpend.spendDate, date),
    )).limit(1).get();
    const onchainRows = await db.select({
      txId: gasTransactions.txId,
      txHash: gasTransactions.txHash,
      chainId: gasTransactions.chainId,
      amount: gasTransactions.gasAmount,
      currency: gasTransactions.gasCurrency,
    })
      .from(gasTransactions).where(and(
        eq(gasTransactions.provider, provider.key), eq(gasTransactions.status, 'confirmed'),
        gte(gasTransactions.tradedAt, start), lt(gasTransactions.tradedAt, end),
    )).all();
    let onchainUsd = new Decimal(0);
    for (const row of onchainRows) {
      const fx = await priceUsd(env, row.currency ?? 'USD');
      let amount: Decimal;
      try { amount = new Decimal(row.amount ?? '0'); } catch { continue; }
      onchainUsd = onchainUsd.plus(amount.mul(fx));
      // Privy 账单 API 只提供时间段/钱包集合的美元汇总，不提供可绑定 txHash 的逐笔账单。
      // 仍逐笔保存链上数量、币种和价值，并用同 provider 的日账单行做总额比对；不伪造逐笔分摊。
      if (provider.key === 'privy-gas-sponsorship') {
        await upsertRecord(env, {
          reconDate: date,
          provider: provider.label,
          providerTxKey: `privy-chain:${row.txId}`,
          txHash: row.txHash,
          chainId: row.chainId,
          gasCurrency: 'USD',
          billAmount: new Decimal(0),
          onchain: { amount, currency: row.currency ?? 'USD', source: 'gas_transactions' },
          statusOverride: 'aggregate_only',
          details: { providerDetailAvailable: false, role: 'onchain_transaction' },
        });
      }
    }
    const billAmount = new Decimal(daily?.amount ?? '0');
    if (provider.key === 'privy-gas-sponsorship') {
      const comparison = compareGasUsd(billAmount.toFixed(), onchainUsd.toFixed());
      const status = !daily ? 'aggregate_only' : comparison.status;
      await upsertRecord(env, {
        reconDate: date, provider: provider.label, providerTxKey: `${provider.key}:${date}`,
        gasCurrency: provider.billCurrency, billAmount, statusOverride: status,
        details: {
          transactionCount: onchainRows.length,
          providerDetailAvailable: false,
          role: 'provider_daily_bill',
          onchainAggregateUsd: onchainUsd.toFixed(8),
          comparisonToleranceUsd: comparison.toleranceUsd,
        },
      });
    } else {
      await upsertRecord(env, {
        reconDate: date, provider: provider.label, providerTxKey: `${provider.key}:${date}`,
        gasCurrency: provider.billCurrency, billAmount,
        onchain: { amount: onchainUsd, currency: 'USD', source: 'gas_transactions_aggregate' },
        statusOverride: daily ? undefined : 'aggregate_only',
        details: { transactionCount: onchainRows.length, providerDetailAvailable: false },
      });
    }
  }

  const topups = await db.select({ amount: gasTopupRecords.amount }).from(gasTopupRecords)
    .where(and(gte(gasTopupRecords.createdAt, start), lt(gasTopupRecords.createdAt, end))).all();
  const gasWalletAmount = topups.reduce((sum, row) => {
    try { return sum.plus(new Decimal(row.amount)); } catch { return sum; }
  }, new Decimal(0));
  await upsertRecord(env, {
    reconDate: date, provider: 'Gas Wallet', providerTxKey: `gas-wallet:${date}`,
    gasCurrency: 'TRX', billAmount: gasWalletAmount, statusOverride: 'aggregate_only',
    details: { topupCount: topups.length, meaning: 'outbound top-up quantity; not a provider bill' },
  });
}

async function summarizeRuns(env: Env, date: string): Promise<void> {
  const db = drizzle(env.D1_SAFEHERON_DATABASE!);
  const rows = await db.select().from(gasReconciliationRecords).where(eq(gasReconciliationRecords.reconDate, date)).all();
  const groups = new Map<string, typeof rows>();
  for (const row of rows) groups.set(row.provider, [...(groups.get(row.provider) ?? []), row]);
  const completedAt = Date.now();
  for (const [provider, items] of groups) {
    const bill = items.reduce((sum, row) => sum.plus(row.billValueUsd ?? '0'), new Decimal(0));
    const onchain = items.reduce((sum, row) => sum.plus(row.onchainValueUsd ?? '0'), new Decimal(0));
    const mismatchCount = items.filter((row) => !['matched', 'aggregate_only'].includes(row.status)).length;
    const values = {
      reconDate: date, provider, recordCount: items.length,
      matchedCount: items.filter((row) => row.status === 'matched').length, mismatchCount,
      billValueUsd: bill.toFixed(8), onchainValueUsd: onchain.toFixed(8), differenceUsd: bill.minus(onchain).toFixed(8),
      status: mismatchCount > 0 ? 'mismatch' : items.every((row) => row.status === 'aggregate_only') ? 'aggregate_only' : 'matched',
      startedAt: Math.min(...items.map((row) => row.reconciledAt)), completedAt,
    };
    await db.insert(gasReconciliationRuns).values(values).onConflictDoUpdate({
      target: [gasReconciliationRuns.reconDate, gasReconciliationRuns.provider], set: values,
    });
    if (provider === 'Safeheron Gas Service') {
      await db.insert(gasProviderDailySpend).values({
        provider, spendDate: date, amountUsd: bill.toFixed(4), source: 'safeheron_gas_transactions', updatedAt: completedAt,
      }).onConflictDoUpdate({
        target: [gasProviderDailySpend.provider, gasProviderDailySpend.spendDate],
        set: { amountUsd: bill.toFixed(4), source: 'safeheron_gas_transactions', updatedAt: completedAt },
      });
    }
  }
}

export async function runDailyGasReconciliation(env: Env, date = defaultDate()): Promise<{ date: string; records: number; mismatches: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { date, records: 0, mismatches: 0 };
  dateRange(date);
  await reconcileSafeheron(env, date);
  await reconcileAggregateProviders(env, date);
  await summarizeRuns(env, date);
  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const result = await db.select({
    records: sql<number>`COUNT(*)`,
    mismatches: sql<number>`SUM(CASE WHEN ${gasReconciliationRecords.status} IN ('mismatch','missing_onchain','provider_error') THEN 1 ELSE 0 END)`,
  }).from(gasReconciliationRecords).where(eq(gasReconciliationRecords.reconDate, date)).get();
  return { date, records: Number(result?.records ?? 0), mismatches: Number(result?.mismatches ?? 0) };
}
