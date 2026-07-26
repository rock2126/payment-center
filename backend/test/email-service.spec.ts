/**
 * services/email.ts 的行为测试。
 *
 * 锁住三件事，因为它们都是「出了问题也看不见」的那类：
 *   1. 两条链路都没配时**抛错**，而不是返回假成功 —— 用户永远等不到的验证码比明确报错更糟。
 *   2. 主链路失败时回退投递，并且**必须**走 console.error（已接 Lark 告警 hook）——
 *      否则「发件域名没接入 Email Sending」会被无声掩盖，然后没人去接入。
 *   3. 发件人取自 OTP_FROM_EMAIL/RESEND_FROM_EMAIL，且必须与 wrangler.toml 里
 *      [[send_email]].allowed_sender_addresses 一致，否则 binding 会拒。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { sendTransactionalEmail, buildOtpMail, EmailUnavailableError } from '../src/services/email';

const mail = () => buildOtpMail('user@example.com', '123456', '提现', 10);

let errSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('buildOtpMail', () => {
	it('同时给 HTML 与纯文本（部分客户端只显示 text，缺 text 也会拉高垃圾邮件评分）', () => {
		const m = mail();
		expect(m.html).toContain('123456');
		expect(m.text).toContain('123456');
		expect(m.text.length).toBeGreaterThan(20);
		expect(m.subject).toContain('提现');
	});

	it('正文包含防钓鱼提示', () => {
		expect(mail().text).toContain('不会向你索取验证码');
	});
});

describe('sendTransactionalEmail', () => {
	it('优先走 Cloudflare binding，发件人用配置值', async () => {
		const send = vi.fn().mockResolvedValue({ messageId: 'cf-1' });
		const res = await sendTransactionalEmail(
			{ EMAIL: { send } as any, OTP_FROM_EMAIL: 'noreply@mulletfinance.xyz' },
			mail(),
		);
		expect(res).toMatchObject({ provider: 'cloudflare', messageId: 'cf-1', viaFallback: false });
		expect(send).toHaveBeenCalledTimes(1);
		const arg = send.mock.calls[0]![0];
		expect(arg.from).toEqual({ email: 'noreply@mulletfinance.xyz', name: 'Mullet Finance' });
		expect(arg.to).toBe('user@example.com');
		// binding 的对象式 API 要求 html/text 都在
		expect(arg.html).toBeTruthy();
		expect(arg.text).toBeTruthy();
	});

	it('域名未接入（E_SENDER_NOT_VERIFIED）时回退 Resend，并且必须 console.error 留痕', async () => {
		const err: any = new Error('sender not verified');
		err.code = 'E_SENDER_NOT_VERIFIED';
		const send = vi.fn().mockRejectedValue(err);
		const resendSend = vi.fn().mockResolvedValue({ data: { id: 'rs-1' } });
		vi.doMock('resend', () => ({ Resend: class { emails = { send: resendSend }; } }));
		vi.resetModules();
		const { sendTransactionalEmail: fn } = await import('../src/services/email');

		const res = await fn(
			{ EMAIL: { send } as any, RESEND_API_KEY: 'k', OTP_FROM_EMAIL: 'noreply@mulletfinance.xyz' },
			mail(),
		);
		expect(res.provider).toBe('resend');
		expect(res.viaFallback).toBe(true);
		// 两条 error：一条是 CF 失败原因（含接入提示），一条是"已回退，请修主链路"
		const logged = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
		expect(logged).toContain('E_SENDER_NOT_VERIFIED');
		expect(logged).toContain('wrangler email sending enable');
		expect(logged).toContain('回退投递成功');
		vi.doUnmock('resend');
	});

	it('两条链路都没配 → 抛 EmailUnavailableError（绝不假成功）', async () => {
		await expect(sendTransactionalEmail({}, mail())).rejects.toBeInstanceOf(EmailUnavailableError);
	});

	it('EMAIL_PROVIDER=resend 时把 Resend 当主链路', async () => {
		const resendSend = vi.fn().mockResolvedValue({ data: { id: 'rs-2' } });
		vi.doMock('resend', () => ({ Resend: class { emails = { send: resendSend }; } }));
		vi.resetModules();
		const { sendTransactionalEmail: fn } = await import('../src/services/email');

		const cfSend = vi.fn();
		const res = await fn(
			{ EMAIL: { send: cfSend } as any, RESEND_API_KEY: 'k', EMAIL_PROVIDER: 'resend' },
			mail(),
		);
		expect(res.provider).toBe('resend');
		expect(res.viaFallback).toBe(false);
		expect(cfSend).not.toHaveBeenCalled();   // 主链路是 resend，不该碰 binding
		vi.doUnmock('resend');
	});

	it('只有 binding、且 binding 失败 → 抛错而不是静默', async () => {
		const send = vi.fn().mockRejectedValue(Object.assign(new Error('boom'), { code: 'E_INTERNAL_SERVER_ERROR' }));
		await expect(sendTransactionalEmail({ EMAIL: { send } as any }, mail()))
			.rejects.toBeInstanceOf(EmailUnavailableError);
	});
});
