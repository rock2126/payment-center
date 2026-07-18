import type { Env } from '../index';
import { walletOwnerParams } from './wallet-owner';

/**
 * Privy 钱包转账白名单 policy —— 与 wallet-owner.ts 一起构成创建钱包参数的单一真源。
 *
 * 每条链一个 recipient-allowlist policy（Privy Dashboard 手工维护白名单内容）：
 *   - tron / solana：白名单 = Safeheron 对应链的接收地址（归集目标）
 *   - ethereum(EVM)：白名单 = prod 归集金库地址（LB_LD_EVM_ADDRESS）
 *   - solana-musd  ：MUSD 交易钱包专用 policy（白名单 = MUSD 平台钱包）
 *
 * 权限边界（misc/privy_tron_newwallet_sign_test.py 已验证）：
 *   额外签名者 server-sign 无权对存量钱包 PATCH policy（owner=Mullet-Owner 级操作，key 冷存），
 *   因此 policy 必须在创建时挂上；漏挂的钱包只能靠巡检（cron/privy-policy-audit.ts）发现后人工补挂。
 */

export type WalletPolicyKind = 'solana' | 'solana-musd' | 'ethereum' | 'tron';

/** 按链取应挂载的 policy id（env 未配置该链时返回空数组 = 不挂，兼容 test/dev 尚未建 policy 的 App） */
export function walletPolicyIds(env: Env, kind: WalletPolicyKind): string[] {
  const id = {
    solana: env.PRIVY_POLICY_ID_SOLANA,
    'solana-musd': env.PRIVY_POLICY_ID_SOLANA_MUSD,
    ethereum: env.PRIVY_POLICY_ID_EVM,
    tron: env.PRIVY_POLICY_ID_TRON,
  }[kind];
  return id ? [id] : [];
}

/** 巡检用：该链“合规”的 policy id 集合（solana 收款/MUSD 两个 policy 任一命中即算已设防） */
export function expectedPolicyIdsForChain(env: Env, chainType: string): string[] {
  switch (chainType) {
    case 'solana':
      return [env.PRIVY_POLICY_ID_SOLANA, env.PRIVY_POLICY_ID_SOLANA_MUSD].filter((v): v is string => !!v);
    case 'ethereum':
      return env.PRIVY_POLICY_ID_EVM ? [env.PRIVY_POLICY_ID_EVM] : [];
    case 'tron':
      return env.PRIVY_POLICY_ID_TRON ? [env.PRIVY_POLICY_ID_TRON] : [];
    default:
      return [];
  }
}

/** 结构化最小依赖：各路由持有的 PrivyClient 实例形状 */
interface PrivyNodeLike {
  wallets(): { create(input: any): Promise<any> };
}

/**
 * 创建服务端钱包（owner=Mullet-Owner + additional_signers=[server-sign] + 按链白名单 policy）。
 *
 * policy 挂载失败时回退为无 policy 创建：开户链路不能因 policy 配置问题（如 policy 有 owner
 * 需额外授权签名）整体阻断；回退会打 ❌ 日志，由巡检兜底发现后人工补挂。
 */
export async function createServerWalletWithPolicy(
  privyNode: PrivyNodeLike,
  env: Env,
  chainType: 'solana' | 'ethereum' | 'tron',
  kind: WalletPolicyKind = chainType,
): Promise<any> {
  const policyIds = walletPolicyIds(env, kind);
  const base = { chain_type: chainType, ...walletOwnerParams(env) };

  if (policyIds.length === 0) {
    console.warn(`[WalletPolicy] ⚠️ No policy configured for kind=${kind}, creating ${chainType} wallet WITHOUT policy`);
    return privyNode.wallets().create(base);
  }

  try {
    return await privyNode.wallets().create({ ...base, policy_ids: policyIds });
  } catch (e: any) {
    console.error(
      `[WalletPolicy] ❌ Create ${chainType} wallet with policy_ids=${JSON.stringify(policyIds)} failed, ` +
      `falling back to NO-POLICY create (audit cron will flag it): ${e?.message || e}`,
    );
    return privyNode.wallets().create(base);
  }
}
