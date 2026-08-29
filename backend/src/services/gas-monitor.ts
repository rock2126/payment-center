import { drizzle } from 'drizzle-orm/d1';
import { and, eq } from 'drizzle-orm';
import type { Env } from '../index';
import { gasMonitorAlerts, gasMonitorRules } from '../database/privy-schema';
import { createAmlService } from './safeheron/aml.service';
import { getGasWalletBalances, resolveGasWalletAccountKey } from './safeheron/gas-wallet.service';
import { getAccountBalance as getCatFeeAccountBalance } from './catfee-energy-rental';
import { getTronSaveAccountBalance } from './tron-energy-rental';
import { getPrivyGasSponsorSpendToday } from '../utils/api-usage-tracker';
import { resolveTestMonitoringWebhook, sendLarkTable, type LarkTableRow } from '../cron/wallet-monitor';

export interface GasMonitorMetric {
  accountKey: string;
  accountName: string;
  provider: string;
  coinKey: string;
  value: number;
  metric: 'balance' | 'spend';
}

export interface GasMetricCollection {
  metrics: GasMonitorMetric[];
  errors: Array<{ accountKey: string; error: string }>;
}

/** 读取五类 Gas 来源的可比较数值；单个供应商失败不会隐藏其他来源。 */
export async function collectGasMonitorMetrics(env: Env): Promise<GasMetricCollection> {
  const metrics: GasMonitorMetric[] = [];
  const errors: GasMetricCollection['errors'] = [];
  const capture = async (accountKey: string, fn: () => Promise<void>) => {
    try { await fn(); } catch (error) {
      errors.push({ accountKey, error: error instanceof Error ? error.message : String(error) });
    }
  };

  await Promise.all([
    capture('safeheron-gas-wallet', async () => {
      if (!resolveGasWalletAccountKey(env)) throw new Error('SAFEHERON_GAS_ACCOUNT_KEY not configured');
      const balances = await getGasWalletBalances(env);
      for (const balance of balances) {
        const value = Number(balance.availableBalance ?? balance.coinBalance ?? balance.balance ?? '0');
        if (Number.isFinite(value)) metrics.push({
          accountKey: 'safeheron-gas-wallet', accountName: 'Safeheron Gas Wallet', provider: 'Safeheron',
          coinKey: balance.coinKey, value, metric: 'balance',
        });
      }
    }),
    capture('safeheron-activation-gas-wallet', async () => {
      if (!env.SAFEHERON_TRON_ACTIVATE_WALLET_ID) throw new Error('SAFEHERON_TRON_ACTIVATE_WALLET_ID not configured');
      const balances = await getGasWalletBalances(env, env.SAFEHERON_TRON_ACTIVATE_WALLET_ID);
      for (const balance of balances) {
        const value = Number(balance.availableBalance ?? balance.coinBalance ?? balance.balance ?? '0');
        if (Number.isFinite(value)) metrics.push({
          accountKey: 'safeheron-activation-gas-wallet', accountName: 'Safeheron Activation Gas Wallet', provider: 'Safeheron',
          coinKey: balance.coinKey, value, metric: 'balance',
        });
      }
    }),
    capture('safeheron-gas-service', async () => {
      const status = await createAmlService(env).getGasStatus();
      for (const balance of status.gasBalance) {
        const value = Number(balance.amount);
        if (Number.isFinite(value)) metrics.push({
          accountKey: 'safeheron-gas-service', accountName: 'Safeheron Gas Service', provider: 'Safeheron',
          coinKey: balance.symbol, value, metric: 'balance',
        });
      }
    }),
    capture('catfee', async () => {
      const account = await getCatFeeAccountBalance(env);
      if (!account) throw new Error('CatFee account unavailable');
      metrics.push({ accountKey: 'catfee', accountName: 'CatFee', provider: 'CatFee', coinKey: 'TRX', value: account.balanceTrx, metric: 'balance' });
    }),
    capture('tronsave', async () => {
      const account = await getTronSaveAccountBalance(env);
      if (!account) throw new Error('TRONSAVE_API_KEY not configured');
      metrics.push({ accountKey: 'tronsave', accountName: 'TronSave', provider: 'TronSave', coinKey: 'TRX', value: account.balanceTrx, metric: 'balance' });
    }),
    capture('privy-gas-sponsorship', async () => {
      if (!env.D1_SAFEHERON_DATABASE) throw new Error('D1_SAFEHERON_DATABASE not configured');
      const value = await getPrivyGasSponsorSpendToday(env.D1_SAFEHERON_DATABASE);
      metrics.push({ accountKey: 'privy-gas-sponsorship', accountName: 'Privy Gas Sponsorship', provider: 'Privy', coinKey: 'USD', value, metric: 'spend' });
    }),
  ]);
  return { metrics, errors };
}

export function evaluateThreshold(operator: string, thresholdRaw: string | null, value: number, quotaRaw: string | null): { hit: boolean; comparedValue: number } {
  const threshold = Number(thresholdRaw);
  if (!thresholdRaw || !Number.isFinite(threshold)) return { hit: false, comparedValue: value };
  if (operator === 'gte_percent') {
    const quota = Number(quotaRaw);
    if (!quotaRaw || !Number.isFinite(quota) || quota <= 0) return { hit: false, comparedValue: value };
    const percent = value / quota * 100;
    return { hit: percent >= threshold, comparedValue: percent };
  }
  if (operator === 'gte') return { hit: value >= threshold, comparedValue: value };
  return { hit: value <= threshold, comparedValue: value };
}

/**
 * 10 分钟 Cron 调用：按 DB 规则创建、提醒和恢复 P1/P2 告警。
 * 数据源不可用时保留现有告警，不把“查不到”误判为恢复。
 */
export async function evaluateGasMonitorRules(env: Env, collected?: GasMetricCollection): Promise<{ evaluated: number; triggered: number; recovered: number }> {
  if (!env.D1_SAFEHERON_DATABASE) return { evaluated: 0, triggered: 0, recovered: 0 };
  const db = drizzle(env.D1_SAFEHERON_DATABASE);
  const snapshot = collected ?? await collectGasMonitorMetrics(env);
  const rules = await db.select().from(gasMonitorRules).where(eq(gasMonitorRules.enabled, true)).all();
  const now = Date.now();
  let triggered = 0; let recovered = 0;
  const notifications: LarkTableRow[] = [];

  for (const rule of rules) {
    const metric = snapshot.metrics.find((item) => item.accountKey === rule.accountKey && item.coinKey === rule.coinKey);
    if (!metric) continue;
    const p1 = evaluateThreshold(rule.p1Operator, rule.p1Threshold, metric.value, rule.quotaAmount);
    const p2 = evaluateThreshold(rule.p2Operator, rule.p2Threshold, metric.value, rule.quotaAmount);
    const level = p1.hit ? 'P1' : p2.hit ? 'P2' : null;
    const comparison = level === 'P1' ? p1.comparedValue : p2.comparedValue;
    const operator = level === 'P1' ? rule.p1Operator : rule.p2Operator;
    const threshold = level === 'P1' ? rule.p1Threshold : rule.p2Threshold;
    const condition = operator === 'gte_percent'
      ? `usage=${comparison.toFixed(2)}% threshold=${threshold}% (spend=${metric.value}, quota=${rule.quotaAmount})`
      : `value=${metric.value} ${operator ?? 'lte'} ${threshold}`;
    const active = await db.select().from(gasMonitorAlerts).where(and(
      eq(gasMonitorAlerts.accountKey, rule.accountKey), eq(gasMonitorAlerts.coinKey, rule.coinKey), eq(gasMonitorAlerts.status, 'active'),
    )).limit(1).all();
    const existing = active[0];

    if (!level) {
      if (existing) {
        await db.update(gasMonitorAlerts).set({
          status: 'recovered', recoveredAt: now,
          durationSeconds: Math.max(0, Math.floor((now - existing.triggeredAt) / 1000)), updatedAt: now,
        }).where(eq(gasMonitorAlerts.id, existing.id));
        recovered++;
        notifications.push({ name: `${rule.accountName} ${rule.coinKey}`, value: `已恢复，当前 ${metric.value}`, ok: true });
      }
      continue;
    }

    const intervalMinutes = level === 'P1' ? rule.p1IntervalMinutes : rule.p2IntervalMinutes;
    if (!existing) {
      await db.insert(gasMonitorAlerts).values({
        accountKey: rule.accountKey, accountName: rule.accountName, coinKey: rule.coinKey,
        level, triggeredAt: now, condition, reminderCount: 1, larkNotified: true,
        status: 'active', createdAt: now, updatedAt: now,
      });
      triggered++;
      notifications.push({ name: `${level} ${rule.accountName} ${rule.coinKey}`, value: condition, ok: false });
    } else if (existing.level !== level || now - existing.updatedAt >= intervalMinutes * 60_000) {
      await db.update(gasMonitorAlerts).set({
        level, condition, reminderCount: existing.reminderCount + 1, larkNotified: true, updatedAt: now,
      }).where(eq(gasMonitorAlerts.id, existing.id));
      triggered++;
      notifications.push({ name: `${level} ${rule.accountName} ${rule.coinKey}`, value: condition, ok: false });
    }
  }

  if (notifications.length) {
    await sendLarkTable(
      notifications.some((row) => !row.ok) ? '🚨 Gas 监控 P1/P2 告警' : '✅ Gas 监控恢复',
      new Date(now).toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
      notifications,
      snapshot.errors.length ? `部分数据源不可用：${snapshot.errors.map((item) => item.accountKey).join(', ')}` : '五类 Gas 来源按配置阈值巡检。',
      resolveTestMonitoringWebhook(env, env.GAS_WALLET_LARK_WEBHOOK_URL, env.LARK_WEBHOOK_URL),
    );
  }
  return { evaluated: rules.length, triggered, recovered };
}
