/**
 * Privy 原生 gas sponsorship（sponsor=true）通用工具。
 *
 * 归集（SOL/ETH）与结算上链的 gas 默认走 Privy 代付：
 *   - Solana：交易 payerKey 填钱包自身、recentBlockhash 填占位值，Privy 侧替换为
 *     其 fee payer 与新鲜 blockhash 后广播（与 solana-wallet.ts 出金路径同一模式）。
 *   - EVM：eth_sendTransaction 带 sponsor=true，Privy 用 EIP-7702 + paymaster 代付
 *     gas（需在 Privy Dashboard → Gas sponsorship 开 "App pays" 并勾选对应链）。
 *
 * PRIVY_GAS_SPONSOR='false' 整体关闭；各调用点在 sponsor 路径被 Privy 明确拒绝
 * （4xx，未广播）时回落原 faucet fee-payer 路径。非 4xx 错误（网络/超时/5xx）
 * 不允许回落——可能已广播，重发有双花风险，交给调用方原有的失败处理。
 */

import { PrivyClient, APIError } from '@privy-io/node';
import type { AuthorizationContext } from '@privy-io/node';
import { PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { TransactionInstruction } from '@solana/web3.js';
import type { Env } from '../index';

export const SOLANA_MAINNET_CAIP2 = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

/** sponsor 默认开启，仅 PRIVY_GAS_SPONSOR='false' 显式关闭 */
export function isPrivySponsorEnabled(env: Pick<Env, 'PRIVY_GAS_SPONSOR'>): boolean {
  return env.PRIVY_GAS_SPONSOR !== 'false';
}

/**
 * 判断 sponsor 路径的失败是否可以安全回落 faucet 路径：
 * 仅 Privy 明确 4xx 拒绝（请求根本没被接受，交易必然未广播）才允许重发。
 */
export function isSafeToFallback(err: unknown): boolean {
  return err instanceof APIError
    && typeof err.status === 'number'
    && err.status >= 400 && err.status < 500;
}

function getSponsorPrivyClient(env: Env): PrivyClient {
  return new PrivyClient({
    appId: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
  });
}

function getSponsorAuthContext(env: Env): AuthorizationContext {
  if (!env.SESSION_SIGNER_PRIVATE_KEY) throw new Error('SESSION_SIGNER_PRIVATE_KEY not configured');
  const privateKey = env.SESSION_SIGNER_PRIVATE_KEY.startsWith('wallet-auth:')
    ? env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
    : env.SESSION_SIGNER_PRIVATE_KEY;
  return { authorization_private_keys: [privateKey] };
}

/**
 * 用 Privy sponsor=true 签名并广播一笔 Solana 交易（gas 由 Privy fee payer 代付）。
 *
 * ⚠️ 指令里若含 create-ATA，payer 账户须填钱包自身（sponsor 模式下没有 faucet 签名者）；
 * 钱包无 SOL 且 Privy 不代付 rent 时该笔会被拒，由调用方回落 faucet 路径兜底。
 *
 * @param authContext 授权上下文覆盖（如 LB/LD 金库的 LB_LD_PRIVATE_KEY）；缺省用 session signer
 */
export async function sponsorSendSolanaInstructions(
  env: Env,
  walletId: string,
  walletAddress: string,
  instructions: TransactionInstruction[],
  authContext?: AuthorizationContext,
): Promise<string> {
  const message = new TransactionMessage({
    payerKey: new PublicKey(walletAddress),
    instructions,
    // 占位值：sponsor 模式下 Privy 替换 fee payer 时一并填入新鲜 blockhash
    recentBlockhash: '11111111111111111111111111111111',
  });
  const vtx = new VersionedTransaction(message.compileToV0Message());

  const privy = getSponsorPrivyClient(env);
  const result = await privy.wallets().solana().signAndSendTransaction(walletId, {
    caip2: SOLANA_MAINNET_CAIP2,
    transaction: Buffer.from(vtx.serialize()).toString('base64'),
    authorization_context: authContext ?? getSponsorAuthContext(env),
    sponsor: true,
  });
  if (!result.hash) throw new Error(`sponsored signAndSendTransaction returned no hash: ${JSON.stringify(result)}`);
  return result.hash;
}

/**
 * 尝试用 Privy 原生 sponsor 签发一笔 Solana 交易。
 * 返回 txHash；关闭（PRIVY_GAS_SPONSOR='false'）或被 Privy 明确 4xx 拒绝（必然未
 * 广播）返回 null，调用方回落 faucet fee-payer 老路径。其余错误（网络/5xx，可能
 * 已广播）直接抛出——回落重发有双花风险。
 */
export async function trySponsorSendSolana(
  env: Env,
  walletId: string,
  walletAddress: string,
  instructions: TransactionInstruction[],
  tag: string,
  authContext?: AuthorizationContext,
): Promise<string | null> {
  if (!isPrivySponsorEnabled(env)) return null;
  try {
    return await sponsorSendSolanaInstructions(env, walletId, walletAddress, instructions, authContext);
  } catch (e: any) {
    if (isSafeToFallback(e)) {
      console.warn(`[${tag}] Privy sponsor 被拒（${e.status}），回落 faucet fee payer: ${e.message}`);
      return null;
    }
    throw e;
  }
}
