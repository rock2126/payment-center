/**
 * 全局 console.error → Lark 告警。
 *
 * 做法：monkey-patch console.error 一次，之后代码里现有的 59+ 处 console.error(...) 调用
 * 自动都会触发告警，不需要逐处改造调用点。
 *
 * 安全设计（对齐 wallet-monitor 的 dedup 思路，避免刷屏/打爆 webhook）：
 *   - 同一来源+内容 5 分钟内只报一次
 *   - 每分钟最多发 20 条，超过静默丢弃（错误风暴保护）
 *   - fetch 失败/异常均吞掉，告警链路本身绝不能抛错影响业务
 *
 * 交付保证：Workers 的 fetch 若不 await/waitUntil，响应返回后可能被提前终止。
 * 本模块把待发送的 alert fetch 收进 pending 队列，由调用方在 fetch()/scheduled() 收尾时
 * 通过 flushPendingErrorAlerts() + ctx.waitUntil 兜底冲刷，尽量不丢。
 */

// 生产默认 webhook。test/dev 通过 configureErrorAlert() 注入各自的群，
// 使不同环境的告警落到不同 Lark 机器人，互不污染。
// SECURITY: 这里原本硬编码了生产告警群的 webhook URL 作为默认值。持有该 URL 即可向运维群
// 发帖（可刷屏淹没真实告警、可伪造运维指令），属于半密钥，不应入库。
// 更要紧的是：只要留着这个 fallback，「把它改成 wrangler secret」就形同虚设 ——
// env 缺失时会静默回退到这个已泄露的地址，而且没人会发现。
// 现在未配置就不发送，只打一条 warn。

const DEDUP_WINDOW_MS = 5 * 60 * 1000;
const RATE_WINDOW_MS = 60 * 1000;
const MAX_ALERTS_PER_WINDOW = 20;

const lastSentAt = new Map<string, number>();
let rateWindowStart = 0;
let sentInWindow = 0;
let pending: Promise<void>[] = [];
let installed = false;

// 运行时可配置：webhook 目标群 + 环境名（进卡片标题，一眼区分 prod/test/dev）。
// installErrorAlertHook 在模块加载期跑（拿不到 env），故这两项由 configureErrorAlert
// 在 fetch()/scheduled() 入口用 env 注入；未注入时回落生产默认，行为与改造前一致。
let webhookUrl: string | undefined;
let missingUrlWarned = false;
let envLabel = 'prod';

/**
 * 用 env 配置告警目标群与环境名。应在 fetch()/scheduled() 入口调用（幂等，开销极低）。
 * @param opts.webhookUrl 该环境专属 Lark 机器人 webhook；未配置则不发送（不回退到任何硬编码地址）
 * @param opts.envLabel   环境名（如 test/dev/prod），进告警标题
 */
export function configureErrorAlert(opts: { webhookUrl?: string; envLabel?: string }): void {
  if (opts.webhookUrl) webhookUrl = opts.webhookUrl;
  if (opts.envLabel) envLabel = opts.envLabel;
}

function shouldSend(key: string, now: number): boolean {
  const last = lastSentAt.get(key);
  if (last !== undefined && now - last < DEDUP_WINDOW_MS) return false;

  if (now - rateWindowStart > RATE_WINDOW_MS) {
    rateWindowStart = now;
    sentInWindow = 0;
  }
  if (sentInWindow >= MAX_ALERTS_PER_WINDOW) return false;

  sentInWindow++;
  lastSentAt.set(key, now);
  if (lastSentAt.size > 500) lastSentAt.clear();
  return true;
}

function stringifyArg(arg: unknown): string {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}\n${arg.stack ?? ''}`;
  if (typeof arg === 'string') return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function sendAlert(source: string, text: string): void {
  const now = Date.now();
  const key = `${source}:${text.slice(0, 200)}`;
  if (!shouldSend(key, now)) return;

  const timestamp = new Date(now).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const body = {
    msg_type: 'interactive',
    card: {
      header: {
        title: { tag: 'plain_text', content: `🚨 [${envLabel}] Backend Error (${source})` },
        template: 'red',
      },
      elements: [
        {
          tag: 'div',
          text: { tag: 'lark_md', content: `**${timestamp}**\n\n\`\`\`\n${text.slice(0, 1500)}\n\`\`\`` },
        },
      ],
    },
  };

  if (!webhookUrl) {
    if (!missingUrlWarned) {
      missingUrlWarned = true;
      // 必须用 console.warn 而不是 console.error：本模块 patch 了 console.error，
      // 用 error 会自我递归。
      console.warn('[LarkAlert] LARK_ERROR_WEBHOOK_URL 未配置，错误告警不会外发（wrangler secret put LARK_ERROR_WEBHOOK_URL）');
    }
    return;
  }
  const p = fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
    .then(() => undefined)
    .catch(() => undefined);
  pending.push(p);
}

/** 在 fetch()/scheduled() 收尾处调用，配合 ctx.waitUntil 兜底冲刷待发送的告警。 */
export function flushPendingErrorAlerts(): Promise<void> {
  const toFlush = pending;
  pending = [];
  return Promise.all(toFlush).then(() => undefined);
}

/** 幂等安装，重复调用不会重复 patch。应在模块加载时调用一次。 */
export function installErrorAlertHook(): void {
  if (installed) return;
  installed = true;

  const originalError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    originalError(...args);
    try {
      sendAlert('console.error', args.map(stringifyArg).join(' '));
    } catch {
      // 告警本身绝不能影响原有日志输出
    }
  };
}
