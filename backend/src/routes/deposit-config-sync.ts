/**
 * 出入金币种配置同步接口
 *
 * mullet 的出入金配置（mullet_deposit_withdraw_config）由 mullet 管理后台维护。
 * worker 够不到内网 MySQL，故由 trade-solana 定时（@Scheduled）全量 POST 推送到此处，
 * worker 落入 D1 deposit_withdraw_config，供 supportedChains / supportedTokens 与内部校验读取。
 *
 * 鉴权：X-API-Key（TRADE_SERVICE_API_KEY 或 ADMIN_API_KEY）。
 */
import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import type { Env } from '../index';
import { depositWithdrawConfig, type NewDepositWithdrawConfig } from '../database/privy-schema';
import { verifyServiceKey } from '../middleware/service-auth';

const depositConfigRoutes = new Hono<{ Bindings: Env }>();

interface IncomingConfig {
  id?: string | number;
  chainNetwork: string;
  currency: string;
  icon?: string | null;
  contractAddress: string;
  contractDecimals?: number;
  displayDecimals?: number;
  minDepositAmount?: string | number;
  minWithdrawAmount?: string | number;
  maxWithdrawAmount?: string | number;
  withdrawServiceFeeRate?: string | number;
  withdrawStatus?: number;
  depositStatus?: number;
  /** 出金自动放行额度（管理后台自动审批策略表 auto_approval_amount，Java 侧 enrich 后推送） */
  autoApprovalAmount?: string | number;
}

/**
 * POST /api/deposit-config/sync
 * Body: { configs: IncomingConfig[] }  或直接传数组
 * 全量替换：清空后批量写入（payload 为空时不清空，避免误删）。
 */
depositConfigRoutes.post('/sync', async (c) => {
  if (!(await verifyServiceKey(c))) return c.json({ success: false, error: 'Unauthorized' }, 401);
  if (!c.env.D1_SAFEHERON_DATABASE) return c.json({ success: false, error: 'D1 not configured' }, 503);

  let body: any;
  try { body = await c.req.json(); } catch { return c.json({ success: false, error: 'Invalid JSON body' }, 400); }
  const list: IncomingConfig[] = Array.isArray(body) ? body : (body?.configs ?? []);
  if (!Array.isArray(list)) return c.json({ success: false, error: 'configs must be an array' }, 400);
  if (list.length === 0) return c.json({ success: false, error: 'empty payload rejected (avoid wiping config)' }, 400);

  const db = drizzle(c.env.D1_SAFEHERON_DATABASE);
  const now = Date.now();

  const rows: NewDepositWithdrawConfig[] = list
    .filter(r => r && r.chainNetwork && r.contractAddress && r.currency)
    .map(r => ({
      configId:               r.id != null ? String(r.id) : null,
      chainNetwork:           String(r.chainNetwork),
      currency:               String(r.currency),
      icon:                   r.icon ?? null,
      contractAddress:        String(r.contractAddress),
      contractDecimals:       Number(r.contractDecimals ?? 6),
      displayDecimals:        Number(r.displayDecimals ?? 4),
      minDepositAmount:       String(r.minDepositAmount ?? '0'),
      minWithdrawAmount:      String(r.minWithdrawAmount ?? '0'),
      maxWithdrawAmount:      String(r.maxWithdrawAmount ?? '0'),
      withdrawServiceFeeRate: String(r.withdrawServiceFeeRate ?? '0'),
      withdrawStatus:         Number(r.withdrawStatus ?? 0),
      depositStatus:          Number(r.depositStatus ?? 0),
      autoApprovalAmount:     String(r.autoApprovalAmount ?? '0'),
      updatedAt:              now,
    }));

  if (rows.length === 0) return c.json({ success: false, error: 'no valid rows after validation' }, 400);

  try {
    // 全量替换：先清空再批量写（payload 已校验非空）
    await db.delete(depositWithdrawConfig);
    // D1 单条 insert 参数有限，分批写入
    const BATCH = 20;
    for (let i = 0; i < rows.length; i += BATCH) {
      await db.insert(depositWithdrawConfig).values(rows.slice(i, i + BATCH));
    }
    console.log(`[deposit-config/sync] ✅ replaced config: ${rows.length} rows`);
    return c.json({ success: true, data: { count: rows.length } });
  } catch (err: any) {
    console.error('[deposit-config/sync] error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

/**
 * GET /api/deposit-config/list — 调试用：查看 worker 当前缓存的配置
 */
depositConfigRoutes.get('/list', async (c) => {
  if (!c.env.D1_SAFEHERON_DATABASE) return c.json({ success: false, error: 'D1 not configured' }, 503);
  const db = drizzle(c.env.D1_SAFEHERON_DATABASE);
  const rows = await db.select().from(depositWithdrawConfig).all();
  return c.json({ success: true, data: rows });
});

export default depositConfigRoutes;
