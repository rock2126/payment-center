/**
 * 事务性邮件发送 —— 优先 Cloudflare Email Sending（binding），Resend 作为回退。
 *
 * 为什么用 binding 而不是 REST API：Worker 内不需要持有任何 API token
 * （少一把要轮换、会泄露的密钥）。见 wrangler.toml 的 [[send_email]] 段。
 *
 * ⚠️ 前置条件（代码侧无法完成，只能在 Cloudflare 控制台或用带 zone 权限的 token 做）：
 *       npx wrangler email sending enable mulletfinance.xyz
 *     域名未接入时 env.EMAIL.send() 抛 E_SENDER_NOT_VERIFIED。
 *
 * 关于「回退」：这里的回退性质不同：Cloudflare Email 与 Resend 都是正常配置的服务商，
 * 回退只影响「用哪条链路投递」，不降低任何安全属性。
 * 但它仍然必须**大声** —— 每次回退都走 console.error（已接 Lark 告警 hook），
 * 否则「域名没接入」这件事会被无声掩盖，然后没人去接入。
 */

/** 发件人必须与 wrangler.toml 里 [[send_email]].allowed_sender_addresses 一致，否则 binding 会拒。 */
const DEFAULT_FROM_EMAIL = 'noreply@mulletfinance.xyz';
const FROM_NAME = 'Mullet Finance';

export type EmailProvider = 'cloudflare' | 'resend';

export interface SendEmailResult {
  provider: EmailProvider;
  messageId?: string;
  /** true = 主链路失败后回退投递的，运维需要关注 */
  viaFallback: boolean;
}

/** 邮件通道整体不可用（两条链路都不通或都没配）—— 调用方应回 503/502，绝不能假装成功。 */
export class EmailUnavailableError extends Error {
  constructor(message: string, readonly detail?: unknown) {
    super(message);
    this.name = 'EmailUnavailableError';
  }
}

interface EmailEnvLike {
  EMAIL?: SendEmail;
  RESEND_API_KEY?: string;
  RESEND_FROM_EMAIL?: string;
  OTP_FROM_EMAIL?: string;
  /** 'cloudflare'（默认）| 'resend'：显式指定主链路，便于灰度与回滚 */
  EMAIL_PROVIDER?: string;
  NODE_ENV?: string;
}

function resolveFrom(env: EmailEnvLike): string {
  return (env.OTP_FROM_EMAIL ?? env.RESEND_FROM_EMAIL ?? DEFAULT_FROM_EMAIL).trim();
}

/**
 * Cloudflare Email 的错误码里，这几类重试也没用（配置问题），必须让人看见并去修。
 * 其余（限流/投递失败/内部错误）属于瞬时，回退投递是合理的。
 * 错误码含义见 skill 的 references/sending.md。
 */
const CF_PERMANENT_CONFIG_ERRORS = new Set([
  'E_SENDER_NOT_VERIFIED',
  'E_SENDER_DOMAIN_NOT_AVAILABLE',
  'E_VALIDATION_ERROR',
  'E_FIELD_MISSING',
]);

interface MailContent {
  to: string;
  subject: string;
  html: string;
  /** 纯文本版本必须给：部分客户端只显示 text，且缺 text 会拉高垃圾邮件评分 */
  text: string;
}

async function sendViaCloudflare(env: EmailEnvLike, mail: MailContent): Promise<string | undefined> {
  const res = await env.EMAIL!.send({
    from: { email: resolveFrom(env), name: FROM_NAME },
    to: mail.to,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
  });
  return res?.messageId;
}

async function sendViaResend(env: EmailEnvLike, mail: MailContent): Promise<string | undefined> {
  const { Resend } = await import('resend');
  const resend = new Resend(env.RESEND_API_KEY!);
  const r = await resend.emails.send({
    from: resolveFrom(env),
    to: mail.to,
    subject: mail.subject,
    html: mail.html,
    text: mail.text,
  });
  if ((r as any)?.error) {
    throw new Error(`Resend error: ${JSON.stringify((r as any).error)}`);
  }
  return (r as any)?.data?.id;
}

/**
 * 发一封事务性邮件。两条链路都不可用时抛 EmailUnavailableError。
 * 绝不返回「假成功」—— 用户永远等不到的验证码比明确报错更糟。
 */
export async function sendTransactionalEmail(env: EmailEnvLike, mail: MailContent): Promise<SendEmailResult> {
  const preferred: EmailProvider =
    String(env.EMAIL_PROVIDER ?? 'cloudflare').trim().toLowerCase() === 'resend' ? 'resend' : 'cloudflare';

  const hasCf = Boolean(env.EMAIL);
  const hasResend = Boolean(env.RESEND_API_KEY);

  if (!hasCf && !hasResend) {
    throw new EmailUnavailableError(
      '邮件通道未配置：既没有 Cloudflare Email binding（[[send_email]]），也没有 RESEND_API_KEY',
    );
  }

  const order: EmailProvider[] =
    preferred === 'cloudflare' ? ['cloudflare', 'resend'] : ['resend', 'cloudflare'];
  const usable = order.filter((p) => (p === 'cloudflare' ? hasCf : hasResend));

  let lastErr: unknown;
  for (let i = 0; i < usable.length; i++) {
    const provider = usable[i]!;
    const viaFallback = i > 0;
    try {
      const messageId = provider === 'cloudflare'
        ? await sendViaCloudflare(env, mail)
        : await sendViaResend(env, mail);
      if (viaFallback) {
        // 走到回退说明主链路坏了 —— 必须留痕，否则没人会去修
        console.error(
          `[Email] ⚠️ 主链路失败，已由 ${provider} 回退投递成功（messageId=${messageId ?? 'n/a'}）。` +
          `请修复主链路：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
        );
      }
      return { provider, messageId, viaFallback };
    } catch (e: any) {
      lastErr = e;
      const code = e?.code ? String(e.code) : undefined;
      const isConfigProblem = code ? CF_PERMANENT_CONFIG_ERRORS.has(code) : false;
      const hint = code === 'E_SENDER_NOT_VERIFIED' || code === 'E_SENDER_DOMAIN_NOT_AVAILABLE'
        ? `（发件域名未接入 Email Sending，需执行：npx wrangler email sending enable ${resolveFrom(env).split('@')[1]}）`
        : '';
      console.error(
        `[Email] ${provider} 发送失败 code=${code ?? 'n/a'}${isConfigProblem ? '（配置问题，重试无用）' : ''}` +
        `${hint}: ${e?.message ?? e}`,
      );
      // 继续尝试下一条链路（如果有）
    }
  }

  throw new EmailUnavailableError(
    `所有邮件链路均发送失败（尝试顺序: ${usable.join(' → ')}）`,
    lastErr instanceof Error ? lastErr.message : lastErr,
  );
}

/** OTP 邮件正文（HTML + 纯文本双版本）。验证码本身绝不进日志。 */
export function buildOtpMail(to: string, code: string, purposeLabel: string, ttlMinutes: number): MailContent {
  return {
    to,
    subject: `【Mullet】您的${purposeLabel}验证码`,
    html: [
      '<div style="font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif;max-width:480px;margin:0 auto;padding:8px">',
      '<h2 style="color:#1a1a1a;font-size:20px;margin:0 0 12px">验证码</h2>',
      `<p style="color:#333;margin:0 0 8px">您正在进行 <strong>${purposeLabel}</strong> 操作，验证码为：</p>`,
      `<div style="font-size:32px;font-weight:700;letter-spacing:8px;color:#0070f3;padding:16px 0">${code}</div>`,
      `<p style="color:#666;font-size:13px;margin:0 0 4px">验证码 ${ttlMinutes} 分钟内有效，请勿泄露给任何人。</p>`,
      '<p style="color:#666;font-size:13px;margin:0 0 12px">Mullet 工作人员不会向你索取验证码。</p>',
      '<p style="color:#aaa;font-size:12px;margin:0">如非本人操作，请忽略此邮件，并检查账户安全。</p>',
      '</div>',
    ].join(''),
    text: [
      `【Mullet】${purposeLabel}验证码`,
      '',
      `验证码：${code}`,
      '',
      `${ttlMinutes} 分钟内有效，请勿泄露给任何人。Mullet 工作人员不会向你索取验证码。`,
      '如非本人操作，请忽略此邮件，并检查账户安全。',
    ].join('\n'),
  };
}
