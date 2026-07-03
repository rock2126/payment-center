/**
 * DepositScanAlarmDO — 用 Durable Object Alarm 驱动的高频入金检测+确认循环。
 *
 * Cloudflare Cron Triggers 硬性下限是 1 分钟，做不到更高频率；Durable Object 的
 * alarm() 不受这个限制，可以设成任意秒数后触发。这里用它把三个"检测到入账/确认到账"
 * 强相关、原本都挂在每分钟 cron 上的任务提到 30 秒一轮：
 *   1) scanAllWalletDeposits    — 扫描各钱包新入账
 *   2) pollPendingSafeheronTxs  — 出金状态轮询（Webhook 降级补偿）
 *   3) reconcileMusdDeposits    — MUSD 到账确认兜底（safeheron_transactions 确认后
 *      传播到 musd_deposit=confirmed，供 Java 回调 trade-core）
 * 三者互相独立，各自 try/catch，一个失败不影响其它两个。
 *
 * 自愈设计：alarm() 的 finally 块保证无论本轮成功/失败都会排下一次 alarm，
 * 循环不会因为一次异常就断掉；index.ts 每分钟触发的 cron 里另外挂了一个 ensureAlarm
 * 兜底调用，如果这个循环因为某种原因真的断了（比如 DO 被冷启动重置），最坏情况
 * 1 分钟内会被 cron 重新唤醒，不会永久停摆。
 */

import type { Env } from '../index';

const SCAN_INTERVAL_MS = 30_000;

export class DepositScanAlarmDO {
  private state: DurableObjectState;
  private env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/ensure-alarm') {
      const existing = await this.state.storage.getAlarm();
      if (existing == null) {
        await this.state.storage.setAlarm(Date.now() + 1000);
        return new Response(JSON.stringify({ started: true }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ started: false, nextAlarm: existing }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  }

  async alarm(): Promise<void> {
    try {
      try {
        const { scanAllWalletDeposits } = await import('../routes/deposit-monitor');
        const result = await scanAllWalletDeposits(this.env);
        console.log(`✅ [DepositScanAlarmDO] scanned ${result.scanned} wallets, found ${result.deposits.length} deposits in ${result.duration}ms`);
      } catch (error) {
        console.error('❌ [DepositScanAlarmDO] deposit scan failed:', error);
      }

      try {
        const { pollPendingSafeheronTxs } = await import('./safeheron-tx-poller');
        const pollResult = await pollPendingSafeheronTxs(this.env);
        if (pollResult.scanned > 0) {
          console.log(`✅ [DepositScanAlarmDO] Safeheron poll: scanned ${pollResult.scanned}, updated ${pollResult.updated}, errors ${pollResult.errors}`);
        }
      } catch (error) {
        console.error('❌ [DepositScanAlarmDO] Safeheron poll failed:', error);
      }

      try {
        const { reconcileMusdDeposits } = await import('./musd-deposit-reconcile');
        const mdRecon = await reconcileMusdDeposits(this.env);
        if (mdRecon.scanned > 0) {
          console.log(`✅ [DepositScanAlarmDO] MUSD deposit reconcile: scanned ${mdRecon.scanned}, confirmed ${mdRecon.confirmed}, failed ${mdRecon.failed}`);
        }
      } catch (error) {
        console.error('❌ [DepositScanAlarmDO] MUSD deposit reconcile failed:', error);
      }
    } finally {
      // 无论成功失败都要排下一次，否则一次异常就会让整个 30 秒循环永久停摆。
      await this.state.storage.setAlarm(Date.now() + SCAN_INTERVAL_MS);
    }
  }
}
