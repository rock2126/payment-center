/**
 * BROADCASTING 提前上账（webhook.handler.ts）
 *
 * 背景（2026-07-26 生产实测，一笔 5.2 USDT 入金）：
 *   14:28.0  MUSD 发放交易进 Solana 区块
 *   14:29.3  Safeheron 推 BROADCASTING —— 落块后仅 1.3s，但旧代码把它当中间态丢掉
 *   14:35.8  fast-tasks 轮询查 Safeheron API 才看到 success（晚 6.5s）
 *   14:50.4  Safeheron 才推 CONFIRMING（晚 21s，比它自己的 API 还慢）
 * 结论：链上事实比 Safeheron 的 webhook 和 API 都早，MUSD 发放可用 BROADCASTING
 * 的 txHash 探链加速；用户提现不可复用该规则，必须等待 Safeheron COMPLETED 后扣款。
 *
 * ⚠️ 断言要盯【副作用】不要盯日志。最初这些用例只断言 console.log，做变异测试时
 *    把 `internalStatus = 'success'` 整行删掉，9 个用例照样全绿 —— 等于什么都没测到。
 *    MUSD 发放探链用 mock 直接断言；withdraw 则盯 Java callback，保证中间态不提前结算。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  verifyAndDecryptWebhook: vi.fn(),
  claimCallbackSig: vi.fn(),
  markCallbackSeen: vi.fn(),
  isSolanaSignatureConfirmed: vi.fn(),
}));

vi.mock('../src/services/safeheron/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/safeheron/client')>();
  return {
    ...actual,
    createSafeheronClient: () => ({
      verifyAndDecryptWebhook: mocks.verifyAndDecryptWebhook,
      claimCallbackSig: mocks.claimCallbackSig,
      markCallbackSeen: mocks.markCallbackSeen,
    }),
  };
});

vi.mock('../src/services/safeheron/transaction.service', () => ({
  isSolanaSignatureConfirmed: mocks.isSolanaSignatureConfirmed,
}));

import safeheronWebhookHandler from '../src/services/safeheron/webhook.handler';

const TX_HASH = '3gbGdtd5V6tzXgwQmA1CF2p1SPccGXHW5MbHfP5Z1NSiFkfqiVz6FuFQeRjiMgCWKPDrVvLDrDqzj6bSpnreKDuB';
const REQUEST_ID = '6f32d221-9203-4d75-ad5c-3e1f68ae121a';
const WITHDRAW_KEY = `withdraw:${REQUEST_ID}`;
const MUSD_KEY = 'musdissue_TFBn3Lqm6h5BfBGDZjcjHpRUHysHxS5qK4CWvXgJ4muskWqdzr';
const SOL_COIN = 'MUSD_SPLTOKEN_SOLANA_MAINNET';

/**
 * 没有 D1 绑定：所有落库分支被 `&& env.D1_SAFEHERON_DATABASE` 守卫跳过，只留判定逻辑。
 * 配上 JAVA_CALLBACK_*：让「success + withdraw: 前缀」这条副作用可观测（走 global fetch）。
 */
const env = {
  ANKR_API_KEY: 'test-key',
  JAVA_CALLBACK_BASE_URL: 'https://java.test',
  JAVA_CALLBACK_SECRET: 'secret',
} as any;

async function deliver(eventDetail: Record<string, unknown>) {
  mocks.verifyAndDecryptWebhook.mockResolvedValue({
    valid: true,
    sigDigest: 'digest',
    payload: { eventType: 'TRANSACTION_STATUS_CHANGED', eventDetail },
  });
  return safeheronWebhookHandler.request('/transaction', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bizContent: 'c', key: 'k', timestamp: '1', sig: 's' }),
  }, env);
}

describe('BROADCASTING 提前上账', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.claimCallbackSig.mockResolvedValue({ claimed: true });
    mocks.markCallbackSeen.mockResolvedValue(undefined);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 提前上账的可观测证据：状态翻 success 后主动回调 Java trade-core。 */
  const javaCallback = () =>
    fetchSpy.mock.calls.find((c) => String(c[0]).includes('/api/privy/withdraw/callback'));

  it('withdraw BROADCASTING 即使链上可查也不提前结算', async () => {
    mocks.isSolanaSignatureConfirmed.mockResolvedValue(true);

    const res = await deliver({
      customerRefId: WITHDRAW_KEY,
      txHash: TX_HASH,
      transactionStatus: 'BROADCASTING',
      coinKey: SOL_COIN,
    });

    expect(res.status).toBe(200);
    expect(mocks.isSolanaSignatureConfirmed).not.toHaveBeenCalled();
    expect(javaCallback()).toBeUndefined();
  });

  it('withdraw BROADCASTING 维持中间态，等待 Safeheron 终态', async () => {
    mocks.isSolanaSignatureConfirmed.mockResolvedValue(false);

    await deliver({
      customerRefId: WITHDRAW_KEY,
      txHash: TX_HASH,
      transactionStatus: 'BROADCASTING',
      coinKey: SOL_COIN,
    });

    expect(mocks.isSolanaSignatureConfirmed).not.toHaveBeenCalled();
    expect(javaCallback()).toBeUndefined();
  });

  it('探链本身失败（RPC 不可用返回 false）→ 不翻 success，不影响主流程', async () => {
    mocks.isSolanaSignatureConfirmed.mockResolvedValue(false);

    const res = await deliver({
      customerRefId: WITHDRAW_KEY,
      txHash: TX_HASH,
      transactionStatus: 'BROADCASTING',
      coinKey: SOL_COIN,
    });

    expect(res.status).toBe(200); // webhook 仍须 200，否则 Safeheron 会一直重投
    expect(javaCallback()).toBeUndefined();
  });

  it('MUSD 发放（musdissue_ 前缀）同样会探链', async () => {
    mocks.isSolanaSignatureConfirmed.mockResolvedValue(true);

    await deliver({
      customerRefId: MUSD_KEY,
      txHash: TX_HASH,
      transactionStatus: 'BROADCASTING',
      coinKey: SOL_COIN,
    });

    expect(mocks.isSolanaSignatureConfirmed).toHaveBeenCalledWith(env, TX_HASH);
  });

  it('非 Solana 币种不探链（EVM/TRON 回执口径不同）', async () => {
    await deliver({
      customerRefId: WITHDRAW_KEY,
      txHash: '0xdeadbeef',
      transactionStatus: 'BROADCASTING',
      coinKey: 'USDT_ERC20_ETH_MAINNET',
    });

    expect(mocks.isSolanaSignatureConfirmed).not.toHaveBeenCalled();
    expect(javaCallback()).toBeUndefined();
  });

  it('无 txHash 不探链', async () => {
    await deliver({
      customerRefId: WITHDRAW_KEY,
      transactionStatus: 'BROADCASTING',
      coinKey: SOL_COIN,
    });

    expect(mocks.isSolanaSignatureConfirmed).not.toHaveBeenCalled();
  });

  it.each(['SUBMITTED', 'SIGNING'])('%s 阶段不探链（还没广播，链上必然查不到，白费一次 RPC）', async (status) => {
    await deliver({
      customerRefId: WITHDRAW_KEY,
      txHash: TX_HASH,
      transactionStatus: status,
      coinKey: SOL_COIN,
    });

    expect(mocks.isSolanaSignatureConfirmed).not.toHaveBeenCalled();
    expect(javaCallback()).toBeUndefined();
  });

  it('与本次改动无关的 txKey 前缀不受影响', async () => {
    await deliver({
      customerRefId: 'gift_d48526cd3f8e4b1ca531413ef4877eed',
      txHash: TX_HASH,
      transactionStatus: 'BROADCASTING',
      coinKey: SOL_COIN,
    });

    expect(mocks.isSolanaSignatureConfirmed).not.toHaveBeenCalled();
  });

  it('withdraw CONFIRMING 不回调 Java，只有 COMPLETED 才完成', async () => {
    await deliver({
      customerRefId: WITHDRAW_KEY,
      txHash: TX_HASH,
      transactionStatus: 'CONFIRMING',
      coinKey: SOL_COIN,
    });

    expect(mocks.isSolanaSignatureConfirmed).not.toHaveBeenCalled();
    expect(javaCallback()).toBeUndefined();

    await deliver({
      customerRefId: WITHDRAW_KEY,
      txHash: TX_HASH,
      transactionStatus: 'COMPLETED',
      coinKey: SOL_COIN,
    });
    const call = javaCallback();
    expect(call).toBeDefined();
    expect(JSON.parse(String((call![1] as RequestInit).body))).toEqual({
      requestId: REQUEST_ID,
      txHash: TX_HASH,
      status: 'confirmed',
    });
  });
});
