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
 * 自愈设计：alarm() 的 finally 块保证无论本轮成功/失败都会排下一次 alarm，循环
 * 不会因为一次异常就断掉；index.ts 每分钟触发的 cron 里另外挂了一个 ensureAlarm
 * 兜底调用做二次保险。
 *
 * ensureAlarm 判断循环是否停摆，依据的是"上次真正跑完的时间"（lastRanAt），而不是
 * `storage.getAlarm()` 是否为空——alarm 被平台取消后，storage 里记录的目标时间不一定
 * 会同步清空，只查这个字段不足以确认循环还活着。只要超过 STALE_THRESHOLD_MS 没有
 * 成功跑过一轮，就强制重新点火，不管 getAlarm() 当前报什么。
 */

import type { Env } from '../index';
import { setAnkrWhitelistDomain } from '../ankr-fetch-patch';

const SCAN_INTERVAL_MS = 30_000;
// 正常周期的 2.5 倍：容忍一次跑得慢/被跳过，但不会让停摆状态拖太久才被发现。
const STALE_THRESHOLD_MS = 75_000;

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
      const lastRanAt = (await this.state.storage.get<number>('lastRanAt')) ?? 0;
      const staleMs = Date.now() - lastRanAt;
      if (staleMs > STALE_THRESHOLD_MS) {
        // 不管 getAlarm() 现在报什么，只要"上次真正跑完"太久以前，就强制重新点火——
        // 被平台取消的 alarm 不一定会让 getAlarm() 变回 null，只信 lastRanAt。
        await this.state.storage.setAlarm(Date.now() + 1000);
        return new Response(JSON.stringify({ started: true, staleMs }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ started: false, staleMs }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  }

  async alarm(): Promise<void> {
    try {
      // Durable Object 是独立的执行实例，不会经过 index.ts 的 scheduled()/fetch() 入口，
      // ankr-fetch-patch.ts 里 setAnkrWhitelistDomain() 写入的模块级变量在这个实例里
      // 是空的——不重新调用一遍，Ankr 请求会被当成没有 Referer/Origin 拒掉
      // （"Origin not allowed"），且报错信息会被上层库包装得很难看出真实原因。
      setAnkrWhitelistDomain(this.env.ANKR_WHITELIST_DOMAIN);

      // 先写"本轮开始时间"，只要 alarm 真的被触发过，即使中途抛异常也不会被
      // ensureAlarm 误判成"停摆太久"——真正衡量的是"上次触发到现在过了多久"。
      await this.state.storage.put('lastRanAt', Date.now());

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
