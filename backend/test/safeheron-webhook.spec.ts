import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  verifyAndDecryptWebhook: vi.fn(),
}));

vi.mock('../src/services/safeheron/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/safeheron/client')>();
  return {
    ...actual,
    createSafeheronClient: () => ({
      verifyAndDecryptWebhook: mocks.verifyAndDecryptWebhook,
    }),
  };
});

import { buildSafeheronWebhookVerifyContent } from '../src/services/safeheron/client';
import safeheronWebhookHandler from '../src/services/safeheron/webhook.handler';

describe('Safeheron webhook verification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('canonicalizes only the three fields defined by the webhook protocol', () => {
    const verifyContent = buildSafeheronWebhookVerifyContent({
      timestamp: '1784984355000',
      sig: 'signature',
      rsaType: 'ECB_OAEP',
      message: 'SUCCESS',
      key: 'encrypted-key',
      code: 200,
      bizContent: 'encrypted-content',
      aesType: 'GCM_NOPADDING',
    });

    expect(verifyContent).toBe(
      'bizContent=encrypted-content&key=encrypted-key&timestamp=1784984355000',
    );
  });

  it('returns HTTP 400 when a transaction webhook signature is invalid', async () => {
    mocks.verifyAndDecryptWebhook.mockResolvedValue({ valid: false });

    const response = await safeheronWebhookHandler.request('/transaction', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bizContent: 'encrypted-content',
        key: 'encrypted-key',
        timestamp: '1784984355000',
        sig: 'invalid-signature',
      }),
    }, {} as any);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      code: '400',
      message: 'INVALID_SIGNATURE',
    });
  });

  it('returns HTTP 400 when a deposit webhook signature is invalid', async () => {
    mocks.verifyAndDecryptWebhook.mockResolvedValue({ valid: false });

    const response = await safeheronWebhookHandler.request('/deposit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bizContent: 'encrypted-content',
        key: 'encrypted-key',
        timestamp: '1784984355000',
        sig: 'invalid-signature',
      }),
    }, {} as any);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      code: '400',
      message: 'INVALID_SIGNATURE',
    });
  });
});