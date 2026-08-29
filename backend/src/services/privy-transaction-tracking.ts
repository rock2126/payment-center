export interface PrivyEvmBroadcastResult {
  hash?: string | null;
  transaction_id?: string | null;
  user_operation_hash?: string | null;
}

export interface PrivyBroadcastIdentity {
  txHash: string | null;
  providerTxId: string | null;
  userOperationHash: string | null;
}

/** Sponsored EVM 广播时 hash 按 Privy 契约可为空，transaction_id 才是后续恢复键。 */
export function normalizePrivyBroadcastIdentity(result: PrivyEvmBroadcastResult): PrivyBroadcastIdentity {
  return {
    txHash: result.hash?.trim() || null,
    providerTxId: result.transaction_id?.trim() || null,
    userOperationHash: result.user_operation_hash?.trim() || null,
  };
}

export interface PrivyTrackedTransaction {
  status: string;
  transaction_hash?: string | null;
}

export type PrivyTrackedTransactionResolution =
  | { kind: 'hash'; txHash: string }
  | { kind: 'pending'; status: string }
  | { kind: 'failed'; status: string; errCode: string; errMsg: string };

/** 将 Privy transaction 状态映射为归集回执需要的三态。 */
export function classifyPrivyTrackedTransaction(
  transaction: PrivyTrackedTransaction,
): PrivyTrackedTransactionResolution {
  const txHash = transaction.transaction_hash?.trim();
  if (txHash) return { kind: 'hash', txHash };

  const status = transaction.status || 'unknown';
  if (status === 'failed' || status === 'execution_reverted' || status === 'provider_error') {
    return {
      kind: 'failed',
      status,
      errCode: `PRIVY_${status.toUpperCase()}`,
      errMsg: `Privy sponsored transaction ended with status=${status} before a chain hash was available`,
    };
  }
  return { kind: 'pending', status };
}
