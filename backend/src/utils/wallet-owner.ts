import type { Env } from '../index';

/**
 * 统一的 Privy 钱包 Owner / 额外签名者配置 —— 所有 wallets().create() 共用本函数（单一真源）。
 *
 * B 模式（配置了 WALLET_OWNER_QUORUM_ID，如生产的 Mullet-Owner）：
 *   - owner_id           = WALLET_OWNER_QUORUM_ID（根控制权，冷存，不参与日常签名）
 *   - additional_signers = [{ signer_id: SESSION_SIGNER_ID }]（server-sign，日常签名者）
 *   日常签名仍沿用 server-sign（SESSION_SIGNER_PRIVATE_KEY / App Secret 授权），身份不变。
 *
 * 回退（未配置 WALLET_OWNER_QUORUM_ID，或它等于 SESSION_SIGNER_ID）：
 *   - owner_id = SESSION_SIGNER_ID（旧行为：owner 即 server-sign，无独立额外签名者）
 *
 * @throws SESSION_SIGNER_ID 未配置时抛错（与各创建路径原有校验一致）
 */
export function walletOwnerParams(
  env: Env,
): { owner_id: string; additional_signers?: Array<{ signer_id: string }> } {
  const signerId = env.SESSION_SIGNER_ID;
  if (!signerId) {
    throw new Error('SESSION_SIGNER_ID not configured - cannot create server-owned wallet');
  }
  const ownerQuorumId = env.WALLET_OWNER_QUORUM_ID;
  if (ownerQuorumId && ownerQuorumId !== signerId) {
    return { owner_id: ownerQuorumId, additional_signers: [{ signer_id: signerId }] };
  }
  return { owner_id: signerId };
}
