import { describe, expect, it } from 'vitest';
import { buildMusdWalletMonitorRows, resolveTestMonitoringWebhook } from '../src/cron/wallet-monitor';

describe('test monitoring webhook routing', () => {
  it('falls back to the MUSD monitoring group in test', () => {
    expect(resolveTestMonitoringWebhook({
      NODE_ENV: 'test',
      MUSD_WALLET_LARK_WEBHOOK_URL: 'test-group',
    } as any, undefined, undefined)).toBe('test-group');
  });

  it('prefers a dedicated webhook and does not mix production into the MUSD group', () => {
    expect(resolveTestMonitoringWebhook({
      NODE_ENV: 'test',
      MUSD_WALLET_LARK_WEBHOOK_URL: 'test-group',
    } as any, 'dedicated', 'general')).toBe('dedicated');

    expect(resolveTestMonitoringWebhook({
      NODE_ENV: 'production',
      MUSD_WALLET_LARK_WEBHOOK_URL: 'musd-production',
    } as any, undefined, 'general-production')).toBe('general-production');
  });
});

describe('MUSD wallet gas monitor rows', () => {
  it('renders separate healthy MUSD and SOL gas rows', () => {
    const rows = buildMusdWalletMonitorRows([{
      label: 'musd_manager',
      address: 'wallet-address',
      musdBalance: 500,
      musdThreshold: 200,
      solBalance: 0.02,
      solThreshold: 0.01,
    }]);

    expect(rows).toEqual([
      {
        name: 'musd_manager MUSD',
        value: '500.00 MUSD',
        ok: true,
        address: 'wallet-address',
        errorText: undefined,
      },
      {
        name: 'musd_manager gas',
        value: '0.0200 SOL',
        ok: true,
        address: 'wallet-address',
        errorText: undefined,
      },
    ]);
  });

  it('marks only the gas row unhealthy when SOL is below threshold', () => {
    const rows = buildMusdWalletMonitorRows([{
      label: 'musd_ld',
      address: 'wallet-address',
      musdBalance: 500,
      musdThreshold: 200,
      solBalance: 0.005,
      solThreshold: 0.01,
    }]);

    expect(rows[0]?.ok).toBe(true);
    expect(rows[1]).toMatchObject({
      name: 'musd_ld gas',
      value: '0.0050 SOL',
      ok: false,
    });
  });

  it('shows an RPC failure on the gas row without hiding the MUSD balance', () => {
    const rows = buildMusdWalletMonitorRows([{
      label: 'musd_agent',
      address: 'wallet-address',
      musdBalance: 499.29,
      musdThreshold: 100,
      solBalance: null,
      solThreshold: 0.01,
      solError: 'RPC unavailable',
    }]);

    expect(rows[0]).toMatchObject({ value: '499.29 MUSD', ok: true });
    expect(rows[1]).toMatchObject({
      value: '—',
      ok: false,
      errorText: 'RPC unavailable',
    });
  });
});
