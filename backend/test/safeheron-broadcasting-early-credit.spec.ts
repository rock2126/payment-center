/**
 * BROADCASTING 提前上账（webhook.handler.ts）
 *
 * 背景（2026-07-26 生产实测，一笔 5.2 USDT 入金）：
 *   14:28.0  MUSD 发放交易进 Solana 区块
 *   14:29.3  Safeheron 推 BROADCASTING —— 落块后仅 1.3s，但旧代码把它当中间态丢掉
 *   14:35.8  fast-tasks 轮询查 Safeheron API 才看到 success（晚 6.5s）
 *   14:50.4  Safeheron 才推 CONFIRMING（晚 21s，比它自己的 API 还慢）
 * 结论：链上事实比 Safeheron 的 webhook 和 API 都早，BROADCASTING 里带的 txHash 应该直接拿去问链。
 *
 * ⚠️ 断言要盯【副作用】不要盯日志。最初这些用例只断言 console.log，做变异测试时
 *    把 `internalStatus = 'success'` 整行删掉，9 个用例照样全绿 —— 等于什么都没测到。
 *    现在改用 `withdraw:` 前缀：提前上账会真的触发「回调 Java trade-core」这个
 *    不依赖 D1 的副作用，删掉状态翻转就必然失败。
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

  it('链上已确认 → 状态翻 success 并回调 Java', async () => {
    mocks.isSolanaSignatureConfirmed.mockResolvedValue(true);

    const res = await deliver({
      customerRefId: WITHDRAW_KEY,
      txHash: TX_HASH,
      transactionStatus: 'BROADCASTING',
      coinKey: SOL_COIN,
    });

    expect(res.status).toBe(200);
    // 必须拿 webhook 里带的那个 hash 去问链，不能问别的
    expect(mocks.isSolanaSignatureConfirmed).toHaveBeenCalledWith(env, TX_HASH);

    const call = javaCallback();
    expect(call, '提前上账必须真的翻 success 并回调 Java，只打日志不算').toBeDefined();
    expect(JSON.parse(String((call![1] as RequestInit).body))).toEqual({
      requestId: REQUEST_ID,
      txHash: TX_HASH,
      status: 'confirmed',
    });
  });

  it('链上还没确认 → 不翻 success（维持 broadcasting，交给轮询兜底）', async () => {
    mocks.isSolanaSignatureConfirmed.mockResolvedValue(false);

    await deliver({
      customerRefId: WITHDRAW_KEY,
      txHash: TX_HASH,
      transactionStatus: 'BROADCASTING',
      coinKey: SOL_COIN,
    });

    expect(mocks.isSolanaSignatureConfirmed).toHaveBeenCalledOnce();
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

  it('CONFIRMING 走原有的提前终态分支，不额外探链但照样回调 Java', async () => {
    await deliver({
      customerRefId: WITHDRAW_KEY,
      txHash: TX_HASH,
      transactionStatus: 'CONFIRMING',
      coinKey: SOL_COIN,
    });

    expect(mocks.isSolanaSignatureConfirmed).not.toHaveBeenCalled();
    expect(javaCallback(), '原有的 CONFIRMING 加速不能被这次改动破坏').toBeDefined();
  });
});
