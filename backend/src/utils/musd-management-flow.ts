/**
 * 归一化 backend 信任的 MUSD 管理钱包业务类型。
 * 钱包地址必须由 backend 根据业务类型解析，不能采用调用方传入的地址。
 */
export function normalizeMusdManagerBizType(value: unknown): string {
  return String(value ?? '').trim().toLowerCase();
}

/** MUSD_MANAGER -> 用户：法币入金或正向资金调账。 */
export function isMusdManagerPayoutBizType(value: unknown): boolean {
  const bizType = normalizeMusdManagerBizType(value);
  return bizType === 'fiat_deposit' || bizType === 'adjustment';
}

/** 用户 -> MUSD_MANAGER：法币出金或负向资金调账。 */
export function isMusdManagerReclaimBizType(value: unknown): boolean {
  const bizType = normalizeMusdManagerBizType(value);
  return bizType === 'fiat_withdrawal' || bizType === 'adjustment';
}

/**
 * Java 只持有 requestId 时，用同一套规则重建各平台发放业务的 Safeheron txKey。
 * 保留既有 withdraw/settle4/gift 候选，并覆盖资金调账 adjust 前缀。
 */
export function buildTransferStatusTxKeyCandidates(requestId: string): string[] {
  const sanitized = requestId.replace(/[^a-zA-Z0-9]/g, '');
  return [
    `withdraw:${requestId}`,
    `settle4_${sanitized}`.slice(0, 60),
    `gift_${sanitized}`.slice(0, 60),
    `adjust_${sanitized}`.slice(0, 60),
  ];
}
