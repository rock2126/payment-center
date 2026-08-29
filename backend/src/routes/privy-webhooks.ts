/**
 * Privy Webhooks Handler
 * 
 * 处理来自 Privy 的所有 webhook 事件：
 * 
 * 用户事件:
 * - user.created: 用户创建
 * - user.authenticated: 用户登录
 * - user.linked_account: 用户关联新账户
 * - user.unlinked_account: 用户取消关联账户
 * - user.updated_account: 用户更新账户信息（邮箱/手机）
 * - user.transferred_account: 用户转移账户
 * - user.deleted: 用户删除
 * - user.session_revoked: 用户会话撤销
 * 
 * 钱包事件:
 * - user.wallet_created: 钱包创建（嵌入式或智能钱包）
 * - wallet.recovery_setup: 钱包恢复设置
 * - wallet.recovered: 钱包恢复成功
 * - wallet.delegated: 钱包委托
 * - wallet.revoked_delegation: 钱包撤销委托
 * - private_key.exported: 私钥导出
 * 
 * 资金事件（需在 Privy Dashboard > Webhooks > Asset watchlist 里配置监听的链/合约）:
 * - wallet.funds_deposited: 钱包收到入金 —— 验签后信任 txHash/recipient/mint/amount，
 *   直接注入 checkWalletDeposits() 加速 detected；链上最终性仍由 RPC/Cron 确认。
 * - wallet.funds_withdrawn: 钱包发生出金 —— 仅记录留痕，用于事后核对是否存在未经
 *   平台自身出金流程（transaction.* 事件）记录到的异常转出。
 * 
 * 安全事件:
 * - mfa.enabled: MFA启用
 * - mfa.disabled: MFA禁用
 * 
 * 测试事件:
 * - privy.test: 测试事件
 * 
 * 文档：https://docs.privy.io/user-management/users/webhooks/handling-events
 */

import { Hono } from 'hono';
import type { Env } from '../index';
import { checkWalletDeposits } from './deposit-monitor';

const app = new Hono<{ Bindings: Env }>();

/**
 * Webhook 事件类型 - 完整列表
 */
type WebhookEventType =
  // 用户事件
  | 'user.created'
  | 'user.authenticated'
  | 'user.linked_account'
  | 'user.unlinked_account'
  | 'user.updated_account'
  | 'user.transferred_account'
  | 'user.deleted'
  | 'user.session_revoked'
  // 钱包事件
  | 'user.wallet_created'
  | 'wallet.recovery_setup'
  | 'wallet.recovered'
  | 'wallet.delegated'
  | 'wallet.revoked_delegation'
  | 'wallet.private_key_export'
  | 'private_key.exported'
  // 资金事件
  | 'wallet.funds_deposited'
  | 'wallet.funds_withdrawn'
  // 交易事件
  | 'transaction.broadcasted'
  | 'transaction.confirmed'
  | 'transaction.execution_reverted'
  | 'transaction.failed'
  | 'transaction.provider_error'
  | 'transaction.replaced'
  | 'transaction.still_pending'
  // 安全事件
  | 'mfa.enabled'
  | 'mfa.disabled'
  // 测试事件
  | 'privy.test';

/**
 * Webhook Payload 结构
 * 
 * 注意：Solana 交易事件的结构是扁平的（顶层有 caip2, transaction_hash 等）
 * EVM 交易事件的结构是嵌套的（有 transaction 对象）
 */
interface WebhookPayload {
  type: WebhookEventType;
  user?: {
    id: string; // DID (e.g., "did:privy:cfbsvtqo2c22202mo08847jdux2z")
    created_at: number;
    linked_accounts: Array<{
      type: string; // 'email' | 'phone' | 'wallet' | 'google_oauth' | 'twitter_oauth' | etc.
      address?: string; // For wallet accounts
      email?: string; // For email accounts
      phone?: string; // For phone accounts
      verified_at?: number;
    }>;
  };
  account?: {
    type: string;
    address?: string;
  };
  // EVM Transaction 事件数据（嵌套结构）
  transaction?: {
    id: string;
    wallet_id: string;
    chain_type: string;
    caip2?: string;
    from_address?: string;
    to_address?: string;
    value?: string;
    input?: string;
    hash?: string;
    nonce?: number;
    status?: 'pending' | 'broadcasted' | 'confirmed' | 'failed' | 'reverted';
    block_number?: number;
    gas_used?: string;
    effective_gas_price?: string;
    error_message?: string;
    replaced_by_hash?: string;
  };
  // Solana Transaction 事件数据（扁平结构）
  caip2?: string; // e.g., "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
  transaction_hash?: string; // Solana transaction signature
  transaction_id?: string; // Privy internal transaction ID
  wallet_id?: string; // Privy wallet ID
  message?: string; // For test events
  // wallet.funds_deposited / wallet.funds_withdrawn 事件数据
  // 实测 payload（Solana，2026-07-23 Privy Dashboard 测试事件）为扁平结构：
  // { amount, asset: { mint, type }, block: { number, timestamp }, caip2,
  //   idempotency_key, recipient, sender, transaction_fee, transaction_hash,
  //   type, wallet_id }
  // recipient = 入金时收到资金的地址（本方 Privy 钱包）
  // sender    = 出金时发起转出的地址（本方 Privy 钱包）；入金时 sender 是外部来源地址
  // asset.mint 是 Solana SPL 的字段名，EVM/Tron 未实测，防御性地也接受 contract/address 命名。
  // 不直接拿 amount/asset 记账（真实记账仍由 checkWalletDeposits 现有管线负责）。
  amount?: string;
  asset?: {
    mint?: string; // Solana SPL
    contract?: string; // EVM/Tron（未实测，防御性支持）
    address?: string; // 备用命名
    type?: string; // 'spl' | 'native' | 'erc20' | 'trc20' 等
  };
  block?: {
    number?: number;
    timestamp?: number;
  };
  idempotency_key?: string;
  recipient?: string;
  sender?: string;
  transaction_fee?: string;
  // 兼容旧的防御性猜测字段（保留但不再是主要解析路径）
  address?: string;
  chain?: string;
  chain_type?: string;
  wallet?: {
    id?: string;
    address?: string;
    chain_type?: string;
  };
}

/**
 * 把 Privy webhook 里可能出现的各种链标识（caip2 / chain / chain_type）
 * 归一化成 deposit-monitor.ts TOKEN_CONFIG 用的 key：'tron' | 'ethereum' | 'bsc' | 'solana'。
 * 识别不出来就返回 null，调用方直接跳过（不影响现有轮询兜底）。
 */
function normalizePrivyChain(raw: string | undefined | null): 'tron' | 'ethereum' | 'bsc' | 'solana' | null {
  if (!raw) return null;
  const v = raw.toLowerCase();
  if (v.includes('solana')) return 'solana';
  if (v.includes('tron')) return 'tron';
  if (v.includes('bsc') || v.includes('binance') || v === 'eip155:56') return 'bsc';
  if (v.includes('ethereum') || v === 'eip155:1' || v.startsWith('eip155:')) return 'ethereum';
  return null;
}

function webhookAuditSummary(payload: WebhookPayload): Record<string, unknown> {
  return {
    type: payload.type,
    userId: payload.user?.id ?? null,
    walletId: payload.wallet_id ?? payload.wallet?.id ?? payload.transaction?.wallet_id ?? null,
    transactionId: payload.transaction_id ?? payload.transaction?.id ?? null,
    transactionHash: payload.transaction_hash ?? payload.transaction?.hash ?? null,
    caip2: payload.caip2 ?? payload.transaction?.caip2 ?? null,
  };
}

function transactionAuditRecord(tx: NonNullable<WebhookPayload['transaction']>): Record<string, unknown> {
  // 不持久化 input/calldata 或未知扩展字段；Webhook KV 只承担状态审计，不是原始报文仓库。
  return {
    id: tx.id,
    walletId: tx.wallet_id,
    chainType: tx.chain_type,
    caip2: tx.caip2 ?? null,
    fromAddress: tx.from_address ?? null,
    toAddress: tx.to_address ?? null,
    value: tx.value ?? null,
    hash: tx.hash ?? null,
    nonce: tx.nonce ?? null,
    status: tx.status ?? null,
    blockNumber: tx.block_number ?? null,
    gasUsed: tx.gas_used ?? null,
    effectiveGasPrice: tx.effective_gas_price ?? null,
    errorMessage: tx.error_message ?? null,
    replacedByHash: tx.replaced_by_hash ?? null,
  };
}

/**
 * 验证 webhook 签名
 * 
 * Privy 使用 Svix 进行 webhook 签名验证：
 * 1. 从 HTTP Headers 获取 svix-id, svix-timestamp, svix-signature
 * 2. 构建签名内容：${svix_id}.${svix_timestamp}.${body}
 * 3. 使用 HMAC-SHA256 计算签名（secret 需要去掉 whsec_ 前缀并 base64 解码）
 * 4. 对比签名是否一致
 * 
 * 文档：https://docs.svix.com/receiving/verifying-payloads/how-manual
 */
async function verifyWebhookSignature(
  request: Request,
  signingKey: string
): Promise<boolean> {
  try {
    // 1. 获取 Svix headers
    const svixId = request.headers.get('svix-id');
    const svixTimestamp = request.headers.get('svix-timestamp');
    const svixSignature = request.headers.get('svix-signature');

    if (!svixId || !svixTimestamp || !svixSignature) {
      console.warn('[verifyWebhookSignature] Missing Svix headers:', {
        svixId: !!svixId,
        svixTimestamp: !!svixTimestamp,
        svixSignature: !!svixSignature
      });
      return false;
    }

    // 1b. Reject stale webhooks (replay attack prevention: 5 minute window)
    const tsSeconds = parseInt(svixTimestamp, 10);
    if (!Number.isFinite(tsSeconds) || Math.abs(Date.now() / 1000 - tsSeconds) > 300) {
      console.warn('[verifyWebhookSignature] Timestamp too old or invalid:', svixTimestamp);
      return false;
    }

    // 2. 读取请求体
    const clonedRequest = request.clone();
    const body = await clonedRequest.text();

    // 3. 构建签名内容：${svix_id}.${svix_timestamp}.${body}
    const signedContent = `${svixId}.${svixTimestamp}.${body}`;

    // 4. 提取并解码 secret（去掉 whsec_ 前缀，base64 解码）
    const secretBase64 = signingKey.split('_')[1];
    if (!secretBase64) {
      console.error('[verifyWebhookSignature] Invalid signing key format (expected whsec_xxx)');
      return false;
    }

    // Base64 解码 secret
    const secretBytes = Uint8Array.from(atob(secretBase64), c => c.charCodeAt(0));

    // 5. 使用 HMAC-SHA256 计算签名
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      'raw',
      secretBytes,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );

    const hmac = await crypto.subtle.sign(
      'HMAC',
      key,
      encoder.encode(signedContent)
    );

    // 6. 转换为 base64
    const hmacBase64 = btoa(String.fromCharCode(...new Uint8Array(hmac)));

    // 7. 解析 svix-signature（格式：v1,<signature> v1,<signature>）
    const signatures = svixSignature.split(' ').map(sig => {
      const parts = sig.split(',');
      return parts.length === 2 ? parts[1] : null;
    }).filter(Boolean);

    // 8. 对比签名（任何一个匹配即可）— 使用 timingSafeEqual 防止时序攻击
    const hmacBytes = new TextEncoder().encode(hmacBase64);
    const isValid = signatures.some(sig => {
      if (!sig) return false;
      const sigBytes = new TextEncoder().encode(sig);
      if (sigBytes.length !== hmacBytes.length) return false;
      try {
        return crypto.subtle.timingSafeEqual(sigBytes, hmacBytes);
      } catch {
        return sig === hmacBase64; // fallback for environments without timingSafeEqual
      }
    });

    if (!isValid) {
      console.error('[verifyWebhookSignature] Signature mismatch:', {
        computed: hmacBase64,
        received: signatures
      });
    }

    return isValid;
  } catch (error) {
    console.error('[verifyWebhookSignature] Error:', error);
    return false;
  }
}

/**
 * 处理钱包创建事件
 * 
 * 自动为新创建的 Ethereum 钱包充值初始 gas fee
 * 其他链的充值仍使用按需模式（调用 /api/wallet-sponsor/sponsor）
 */
async function handleWalletCreated(
  payload: WebhookPayload,
  env: Env
): Promise<void> {
  console.log('[Privy Webhook] Wallet created:', {
    userId: payload.user?.id,
    accounts: payload.user?.linked_accounts?.filter(a => a.type === 'wallet')
  });

  if (!payload.user) {
    console.warn('[Privy Webhook] No user data in wallet_created event');
    return;
  }

  // 找到新创建的钱包账户
  const walletAccounts = payload.user.linked_accounts.filter(
    (account) => account.type === 'wallet' && account.address
  );

  if (walletAccounts.length === 0) {
    console.warn('[Privy Webhook] No wallet address found in event');
    return;
  }

  // 记录每个新钱包到 KV，并为 Ethereum 钱包自动充值
  for (const wallet of walletAccounts) {
    try {
      const address = wallet.address!;
      let chain = 'unknown';
      
      // 判断钱包类型
      if (address.startsWith('0x') && address.length === 42) {
        chain = 'ethereum';
      } else if (address.startsWith('T') && address.length === 34) {
        chain = 'tron';
      } else if (address.length >= 32 && address.length <= 44) {
        chain = 'solana';
      }

      // 记录到 KV
      const logKey = `wallet:created:${chain}:${Date.now()}`;
      await env.stateStore!.put(
        logKey,
        JSON.stringify({
          chain,
          address,
          privyUserId: payload.user.id,
          timestamp: new Date().toISOString(),
        }),
        { expirationTtl: 86400 * 30 } // 30天保留
      );

      console.log(`✅ Recorded ${chain} wallet creation: ${address}`);

      // � 新钱包自动充值已禁用 — gas 按需补充（桥接时触发）
      // if (chain === 'ethereum') { ... }

    } catch (error) {
      console.error('[Privy Webhook] Failed to process wallet:', error);
    }
  }
}

/**
 * 处理用户创建事件
 */
async function handleUserCreated(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;
  if (!userId) return;

  console.log('[Privy Webhook] 📝 New user created:', userId);

  // 记录用户创建到 KV
  await env.stateStore!.put(
    `user:created:${userId}`,
    JSON.stringify({
      userId,
      linkedAccounts: payload.user?.linked_accounts?.length || 0,
      createdAt: payload.user?.created_at,
      timestamp: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 } // 1年保留
  );

  // 初始化用户为 free tier
  const vipKey = `user:vip:${userId}`;
  const existingVip = await env.stateStore!.get(vipKey);
  if (!existingVip) {
    await env.stateStore!.put(vipKey, JSON.stringify({ tier: 'free', since: new Date().toISOString() }));
  }
}

/**
 * 处理用户登录事件
 */
async function handleUserAuthenticated(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;
  if (!userId) return;

  console.log('[Privy Webhook] 🔐 User authenticated:', userId);

  // 更新最后登录时间
  await env.stateStore!.put(
    `user:lastLogin:${userId}`,
    JSON.stringify({
      timestamp: new Date().toISOString(),
      linkedAccountsCount: payload.user?.linked_accounts?.length || 0,
    }),
    { expirationTtl: 86400 * 30 } // 30天保留
  );
}

/**
 * 处理账户关联事件
 */
async function handleLinkedAccount(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;
  const accountType = payload.account?.type;
  const address = payload.account?.address;

  console.log('[Privy Webhook] 🔗 Account linked:', { userId, accountType, address });

  if (!userId || !accountType) return;

  // 记录关联事件
  await env.stateStore!.put(
    `user:linked:${userId}:${accountType}:${Date.now()}`,
    JSON.stringify({
      type: accountType,
      address,
      timestamp: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 } // 1年保留
  );
}

/**
 * 处理账户取消关联事件
 */
async function handleUnlinkedAccount(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;
  const accountType = payload.account?.type;
  const address = payload.account?.address;

  console.log('[Privy Webhook] 🔓 Account unlinked:', { userId, accountType, address });

  if (!userId || !accountType) return;

  // 记录取消关联事件
  await env.stateStore!.put(
    `user:unlinked:${userId}:${accountType}:${Date.now()}`,
    JSON.stringify({
      type: accountType,
      address,
      timestamp: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 } // 1年保留
  );
}

/**
 * 处理账户更新事件（邮箱/手机验证）
 */
async function handleUpdatedAccount(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;
  const accountType = payload.account?.type;

  console.log('[Privy Webhook] ✏️ Account updated:', { userId, accountType });

  if (!userId || !accountType) return;

  // 记录更新事件
  await env.stateStore!.put(
    `user:updated:${userId}:${accountType}:${Date.now()}`,
    JSON.stringify({
      type: accountType,
      timestamp: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 90 } // 90天保留
  );
}

/**
 * 处理账户转移事件
 */
async function handleTransferredAccount(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;
  const accountType = payload.account?.type;

  console.log('[Privy Webhook] 📦 Account transferred:', { userId, accountType });

  if (!userId) return;

  // 记录转移事件（这是重要的安全事件）
  await env.stateStore!.put(
    `user:transferred:${userId}:${Date.now()}`,
    JSON.stringify({
      type: accountType,
      timestamp: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 } // 1年保留
  );
}

/**
 * 处理用户删除事件
 */
async function handleUserDeleted(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;

  console.log('[Privy Webhook] 🗑️ User deleted:', userId);

  if (!userId) return;

  // 记录删除事件
  await env.stateStore!.put(
    `user:deleted:${userId}`,
    JSON.stringify({
      deletedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 } // 1年保留（用于审计）
  );

  // 可选：清理用户相关数据
  // 注意：实际生产中可能需要保留某些数据用于合规
}

/**
 * 处理会话撤销事件
 */
async function handleSessionRevoked(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;

  console.log('[Privy Webhook] 🚫 User session revoked:', userId);

  if (!userId) return;

  // 记录会话撤销（安全事件）
  await env.stateStore!.put(
    `user:sessionRevoked:${userId}:${Date.now()}`,
    JSON.stringify({
      timestamp: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 30 } // 30天保留
  );
}

/**
 * 处理 MFA 启用事件
 */
async function handleMfaEnabled(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;

  console.log('[Privy Webhook] 🛡️ MFA enabled:', userId);

  if (!userId) return;

  // 记录 MFA 启用
  await env.stateStore!.put(
    `user:mfa:${userId}`,
    JSON.stringify({
      enabled: true,
      enabledAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 * 5 } // 5年保留
  );

  // 可以给用户发送通知或提升安全等级
}

/**
 * 处理 MFA 禁用事件
 */
async function handleMfaDisabled(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;

  console.log('[Privy Webhook] ⚠️ MFA disabled:', userId);

  if (!userId) return;

  // 记录 MFA 禁用（安全事件）
  await env.stateStore!.put(
    `user:mfa:${userId}`,
    JSON.stringify({
      enabled: false,
      disabledAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 * 5 } // 5年保留
  );

  // 重要：MFA 禁用是高风险事件，可能需要：
  // 1. 发送安全警告邮件
  // 2. 短时间内限制敏感操作
  // 3. 记录到安全日志
}

/**
 * 处理私钥导出事件
 */
async function handlePrivateKeyExported(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;

  console.log('[Privy Webhook] 🔑 Private key exported:', userId);

  if (!userId) return;

  // 记录私钥导出（高风险安全事件）
  await env.stateStore!.put(
    `user:keyExported:${userId}:${Date.now()}`,
    JSON.stringify({
      exportedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 * 5 } // 5年保留（合规需要）
  );

  // 重要：私钥导出后，该钱包不再由 Privy 独家控制
  // 可能需要：
  // 1. 发送安全警告
  // 2. 标记该钱包为"已导出"
  // 3. 调整风控策略
}

/**
 * 处理钱包恢复设置事件
 */
async function handleWalletRecoverySetup(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;

  console.log('[Privy Webhook] 🔧 Wallet recovery setup:', userId);

  if (!userId) return;

  // 记录恢复设置
  await env.stateStore!.put(
    `user:recoverySetup:${userId}`,
    JSON.stringify({
      setupAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 } // 1年保留
  );
}

/**
 * 处理钱包恢复成功事件
 */
async function handleWalletRecovered(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;

  console.log('[Privy Webhook] ♻️ Wallet recovered:', userId);

  if (!userId) return;

  // 记录钱包恢复（安全事件）
  await env.stateStore!.put(
    `user:walletRecovered:${userId}:${Date.now()}`,
    JSON.stringify({
      recoveredAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 } // 1年保留
  );

  // 重要：钱包恢复可能意味着用户丢失了原设备
  // 可能需要额外的身份验证步骤
}

/**
 * 处理钱包委托事件
 */
async function handleWalletDelegated(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;

  console.log('[Privy Webhook] 🤝 Wallet delegated:', userId);

  if (!userId) return;

  // 记录委托事件
  await env.stateStore!.put(
    `user:walletDelegated:${userId}:${Date.now()}`,
    JSON.stringify({
      delegatedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 } // 1年保留
  );
}

/**
 * 处理钱包撤销委托事件
 */
async function handleWalletRevokedDelegation(payload: WebhookPayload, env: Env): Promise<void> {
  const userId = payload.user?.id;

  console.log('[Privy Webhook] ❌ Wallet delegation revoked:', userId);

  if (!userId) return;

  // 记录撤销委托事件
  await env.stateStore!.put(
    `user:walletDelegationRevoked:${userId}:${Date.now()}`,
    JSON.stringify({
      revokedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 } // 1年保留
  );
}

// ===== 资金事件处理 =====

/**
 * 处理入金事件（wallet.funds_deposited）
 *
 * 签名验证由路由入口先完成；这里再校验钱包归属、受支持 token、正整数金额和 txHash，
 * 然后把可信转账直接注入 deposit-monitor 建档；webhook 本身不授予链上最终性，
 * MUSD 发放和余额更新必须等待 RPC/Cron 达到该链的确认阈值。
 * RPC 即时重试和 Cron 扫描继续兜底字段缺失、资产未配置或处理失败的事件；txHash 唯一键
 * 与既有 MUSD dedup key 保证 webhook 和 Cron 并发时不会重复入账或重复发放。
 */
async function handleFundsDeposited(payload: WebhookPayload, env: Env): Promise<void> {
  console.log('[Privy Webhook] 💰 Funds deposited:', webhookAuditSummary(payload));

  // 实测字段（2026-07-23 Solana 测试事件）：recipient = 收到这笔入金的本方 Privy 钱包地址
  const address = payload.recipient || payload.address || payload.wallet?.address || payload.account?.address;
  const chain = normalizePrivyChain(payload.caip2 || payload.chain || payload.chain_type || payload.wallet?.chain_type);

  if (!address || !chain) {
    console.warn('[Privy Webhook] funds_deposited: 无法从 payload 识别 chain/address，跳过即时触发，等待下一轮 Cron 轮询兜底', { address, chain });
    return;
  } 

  try {
    const d1 = env.D1_SAFEHERON_DATABASE;
    if (!d1) return;
    // EVM 地址不区分大小写（webhook 里实测是全小写，monitored_wallets 里存的可能是
    // Privy 返回的 checksum 大小写），用 LOWER() 两边比较避免大小写不一致查不到。
    // Solana/Tron 地址本身大小写敏感，但相同字符串 LOWER() 后仍相等，不会引入误匹配。
    const row = await d1
      .prepare('SELECT user_id as userId FROM monitored_wallets WHERE chain = ? AND LOWER(address) = LOWER(?) LIMIT 1')
      .bind(chain, address)
      .first<{ userId: string }>();

    if (!row?.userId) {
      console.warn(`[Privy Webhook] funds_deposited: monitored_wallets 未找到 ${chain}:${address}，跳过即时触发，等待 Cron 兜底`);
      return;
    }

    const assetAddress = payload.asset?.mint || payload.asset?.contract || payload.asset?.address;
    const rawAmount = payload.amount;
    const txHash = payload.transaction_hash;
    const trustedFieldsValid =
      !!assetAddress && assetAddress.length <= 128 &&
      !!rawAmount && /^\d{1,30}$/.test(rawAmount) && BigInt(rawAmount) > 0n &&
      !!txHash && txHash.length <= 256;

    if (trustedFieldsValid) {
      console.log(`[Privy Webhook] funds_deposited: 使用验签 payload 直接处理 tx=${txHash.slice(0, 12)}...`);
      const deposits = await checkWalletDeposits(env, chain, address, row.userId, {
        assetAddress,
        rawAmount,
        txHash,
        fromAddress: payload.sender,
      });
      if (deposits.length > 0) return;
      console.warn(`[Privy Webhook] funds_deposited: payload 资产未命中支持列表，回落 RPC 扫描 asset=${assetAddress}`);
    } else {
      console.warn('[Privy Webhook] funds_deposited: payload 可信字段不完整或格式非法，回落 RPC 扫描', {
        assetAddress,
        rawAmount,
        txHash,
      });
    }

    const retryDelaysMs = [0, 3_000, 7_000];
    for (let attempt = 0; attempt < retryDelaysMs.length; attempt++) {
      const delayMs = retryDelaysMs[attempt]!;
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      console.log(`[Privy Webhook] funds_deposited: 触发 checkWalletDeposits(${chain}, ${address.slice(0, 10)}...), attempt=${attempt + 1}`);
      const deposits = await checkWalletDeposits(env, chain, address, row.userId);
      if (deposits.length > 0) return;
    }

    console.warn(`[Privy Webhook] funds_deposited: 3 次即时扫描均未发现入金，等待 Cron 兜底 tx=${payload.transaction_hash ?? 'unknown'}`);
  } catch (error) {
    // 即时触发失败也不影响主流程——Cron 轮询会兜底处理这笔入金
    console.error('[Privy Webhook] funds_deposited: 即时触发失败（不影响 Cron 兜底）:', error);
  }
}

/**
 * 处理出金事件（wallet.funds_withdrawn）
 *
 * 平台自己发起的出金/归集转账已经通过 transaction.confirmed 等事件全程跟踪，
 * 这里只留痕记录，供事后核对是否存在没有经过平台出金流程的异常转出。
 */
async function handleFundsWithdrawn(payload: WebhookPayload, env: Env): Promise<void> {
  console.log('[Privy Webhook] 📤 Funds withdrawn:', webhookAuditSummary(payload));

  // 实测字段（2026-07-23 Solana 测试事件）：sender = 发起这笔出金的本方 Privy 钱包地址
  const address = payload.sender || payload.address || payload.wallet?.address || payload.account?.address;
  const walletId = payload.wallet_id || payload.wallet?.id;
  const asset = payload.asset?.mint || payload.asset?.contract || payload.asset?.address || payload.asset?.type;

  await env.stateStore!.put(
    `wallet:fundsWithdrawn:${walletId || address || 'unknown'}:${Date.now()}`,
    JSON.stringify({
      address,
      walletId,
      recipient: payload.recipient,
      amount: payload.amount,
      asset,
      transactionHash: payload.transaction_hash,
      recordedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 90 } // 90天保留，供事后核对
  );
}

// ===== 交易事件处理 =====

/**
 * 处理交易广播事件
 */
async function handleTransactionBroadcasted(payload: WebhookPayload, env: Env): Promise<void> {
  const tx = payload.transaction;
  if (!tx) return;

  console.log('[Privy Webhook] 📡 Transaction broadcasted:', webhookAuditSummary(payload));

  // 记录交易广播
  await env.stateStore!.put(
    `tx:broadcasted:${tx.id}`,
    JSON.stringify({
      ...transactionAuditRecord(tx),
      status: 'broadcasted',
      broadcastedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 30 } // 30天保留
  );
}

/**
 * 处理交易确认事件
 * 
 * Solana: payload 是扁平结构 { caip2, transaction_hash, transaction_id, wallet_id, type }
 * EVM: payload 有嵌套的 transaction 对象
 */
async function handleTransactionConfirmed(payload: WebhookPayload, env: Env): Promise<void> {
  // 检查是否是 Solana 交易（顶层有 caip2 和 transaction_hash）
  const isSolana = payload.caip2?.startsWith('solana:');
  
  if (isSolana) {
    // Solana 交易确认（扁平结构）
    const txHash = payload.transaction_hash;
    const txId = payload.transaction_id;
    const walletId = payload.wallet_id;
    const caip2 = payload.caip2;

    console.log('[Privy Webhook] ✅ Solana transaction confirmed:', {
      txHash,
      txId,
      walletId,
      caip2,
      explorerUrl: `https://solscan.io/tx/${txHash}`,
    });

    // 记录 Solana 交易确认
    await env.stateStore!.put(
      `tx:confirmed:solana:${txId}`,
      JSON.stringify({
        chain: 'solana',
        caip2,
        hash: txHash,
        transactionId: txId,
        walletId,
        status: 'confirmed',
        confirmedAt: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 90 } // 90天保留
    );

    // 更新交易状态
    await env.stateStore!.put(
      `tx:status:solana:${txHash}`,
      JSON.stringify({
        status: 'confirmed',
        confirmedAt: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 365 } // 1年保留
    );

    // 清除该钱包的 USDT 余额缓存，以便下次检测到 USDC
    if (walletId) {
      const walletAddress = await env.stateStore!.get(`solana:wallet:address:${walletId}`);
      if (walletAddress) {
        // 清除 USDT 余额缓存，强制重新检查
        await env.stateStore!.delete(`deposit:balance:solana:USDT:${walletAddress}`);
        console.log(`[Privy Webhook] Cleared USDT balance cache for ${walletAddress}`);
      }
    }

    return;
  }

  // EVM 交易确认（嵌套结构）
  const tx = payload.transaction;
  if (!tx) return;

  console.log('[Privy Webhook] ✅ EVM Transaction confirmed:', webhookAuditSummary(payload));

  // 记录交易确认
  await env.stateStore!.put(
    `tx:confirmed:${tx.id}`,
    JSON.stringify({
      ...transactionAuditRecord(tx),
      status: 'confirmed',
      confirmedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 90 } // 90天保留
  );

  // 更新交易状态
  await env.stateStore!.put(
    `tx:status:${tx.hash}`,
    JSON.stringify({
      status: 'confirmed',
      blockNumber: tx.block_number,
      gasUsed: tx.gas_used,
      effectiveGasPrice: tx.effective_gas_price,
      confirmedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 365 } // 1年保留
  );
}

/**
 * 处理交易执行回滚事件
 */
async function handleTransactionExecutionReverted(payload: WebhookPayload, env: Env): Promise<void> {
  const tx = payload.transaction;
  if (!tx) return;

  console.log('[Privy Webhook] ⏪ Transaction execution reverted:', {
    id: tx.id,
    hash: tx.hash,
    chain: tx.chain_type,
    error: tx.error_message
  });

  // 记录交易回滚
  await env.stateStore!.put(
    `tx:reverted:${tx.id}`,
    JSON.stringify({
      ...tx,
      status: 'reverted',
      revertedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 90 } // 90天保留
  );

  // 可能需要通知用户或触发重试逻辑
}

/**
 * 处理交易失败事件
 */
async function handleTransactionFailed(payload: WebhookPayload, env: Env): Promise<void> {
  const tx = payload.transaction;
  if (!tx) return;

  console.log('[Privy Webhook] ❌ Transaction failed:', {
    id: tx.id,
    hash: tx.hash,
    chain: tx.chain_type,
    error: tx.error_message
  });

  // 记录交易失败
  await env.stateStore!.put(
    `tx:failed:${tx.id}`,
    JSON.stringify({
      ...tx,
      status: 'failed',
      failedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 90 } // 90天保留
  );

  // 更新交易状态
  if (tx.hash) {
    await env.stateStore!.put(
      `tx:status:${tx.hash}`,
      JSON.stringify({
        status: 'failed',
        errorMessage: tx.error_message,
        failedAt: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 365 } // 1年保留
    );
  }
}

/**
 * 处理交易提供者错误事件
 */
async function handleTransactionProviderError(payload: WebhookPayload, env: Env): Promise<void> {
  const tx = payload.transaction;
  if (!tx) return;

  console.log('[Privy Webhook] ⚠️ Transaction provider error:', {
    id: tx.id,
    chain: tx.chain_type,
    error: tx.error_message
  });

  // 记录提供者错误
  await env.stateStore!.put(
    `tx:providerError:${tx.id}`,
    JSON.stringify({
      ...tx,
      status: 'provider_error',
      errorAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 30 } // 30天保留
  );

  // 提供者错误可能需要重试
}

/**
 * 处理交易替换事件（gas price bump 或 cancel）
 */
async function handleTransactionReplaced(payload: WebhookPayload, env: Env): Promise<void> {
  const tx = payload.transaction;
  if (!tx) return;

  console.log('[Privy Webhook] 🔄 Transaction replaced:', {
    id: tx.id,
    oldHash: tx.hash,
    newHash: tx.replaced_by_hash,
    chain: tx.chain_type
  });

  // 记录交易替换
  await env.stateStore!.put(
    `tx:replaced:${tx.id}`,
    JSON.stringify({
      ...tx,
      status: 'replaced',
      replacedByHash: tx.replaced_by_hash,
      replacedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 30 } // 30天保留
  );

  // 更新旧交易状态
  if (tx.hash) {
    await env.stateStore!.put(
      `tx:status:${tx.hash}`,
      JSON.stringify({
        status: 'replaced',
        replacedByHash: tx.replaced_by_hash,
        replacedAt: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 365 } // 1年保留
    );
  }
}

/**
 * 处理交易仍在等待事件
 */
async function handleTransactionStillPending(payload: WebhookPayload, env: Env): Promise<void> {
  const tx = payload.transaction;
  if (!tx) return;

  console.log('[Privy Webhook] ⏳ Transaction still pending:', {
    id: tx.id,
    hash: tx.hash,
    chain: tx.chain_type,
    nonce: tx.nonce
  });

  // 记录仍在等待状态
  await env.stateStore!.put(
    `tx:stillPending:${tx.id}`,
    JSON.stringify({
      ...tx,
      status: 'still_pending',
      lastCheckedAt: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 7 } // 7天保留
  );

  // 长时间 pending 的交易可能需要：
  // 1. 提高 gas price 重新发送
  // 2. 通知用户
  // 3. 自动取消
}

/**
 * POST /webhooks/privy
 * 
 * 接收来自 Privy 的 webhook 事件
 */
app.post('/privy', async (c) => {
  const env = c.env;

  try {
    // 1. 验证签名（fail-closed：未配置签名密钥时拒绝请求，不能把伪造 payload 当真事件处理）
    const signingKey = env.PRIVY_WEBHOOK_SIGNING_KEY;

    if (!signingKey) {
      console.error('[Privy Webhook] PRIVY_WEBHOOK_SIGNING_KEY not configured - rejecting request');
      return c.json({ error: 'Webhook signature verification not configured' }, 503);
    }

    const isValid = await verifyWebhookSignature(c.req.raw, signingKey);
    if (!isValid) {
      console.error('[Privy Webhook] Invalid signature - rejecting request');
      return c.json({ error: 'Invalid signature' }, 401);
    }

    // 2. 解析 payload
    const payload: WebhookPayload = await c.req.json();
    
    console.log('[Privy Webhook] 📨 Received event:', webhookAuditSummary(payload));

    // 3. 根据事件类型处理
    switch (payload.type) {
      // ===== 测试事件 =====
      case 'privy.test':
        console.log('[Privy Webhook] 🧪 Test event received:', payload.message);
        break;

      // ===== 用户事件 =====
      case 'user.created':
        await handleUserCreated(payload, env);
        break;

      case 'user.authenticated':
        await handleUserAuthenticated(payload, env);
        break;

      case 'user.linked_account':
        await handleLinkedAccount(payload, env);
        break;

      case 'user.unlinked_account':
        await handleUnlinkedAccount(payload, env);
        break;

      case 'user.updated_account':
        await handleUpdatedAccount(payload, env);
        break;

      case 'user.transferred_account':
        await handleTransferredAccount(payload, env);
        break;

      case 'user.deleted':
        await handleUserDeleted(payload, env);
        break;

      case 'user.session_revoked':
        await handleSessionRevoked(payload, env);
        break;

      // ===== 钱包事件 =====
      case 'user.wallet_created':
        await handleWalletCreated(payload, env);
        break;

      case 'wallet.recovery_setup':
        await handleWalletRecoverySetup(payload, env);
        break;

      case 'wallet.recovered':
        await handleWalletRecovered(payload, env);
        break;

      case 'wallet.delegated':
        await handleWalletDelegated(payload, env);
        break;

      case 'wallet.revoked_delegation':
        await handleWalletRevokedDelegation(payload, env);
        break;

      case 'private_key.exported':
        await handlePrivateKeyExported(payload, env);
        break;

      case 'wallet.private_key_export':
        await handlePrivateKeyExported(payload, env);
        break;

      // ===== 资金事件 =====
      case 'wallet.funds_deposited':
        c.executionCtx.waitUntil(handleFundsDeposited(payload, env));
        break;

      case 'wallet.funds_withdrawn':
        await handleFundsWithdrawn(payload, env);
        break;

      // ===== 交易事件 =====
      case 'transaction.broadcasted':
        await handleTransactionBroadcasted(payload, env);
        break;

      case 'transaction.confirmed':
        await handleTransactionConfirmed(payload, env);
        break;

      case 'transaction.execution_reverted':
        await handleTransactionExecutionReverted(payload, env);
        break;

      case 'transaction.failed':
        await handleTransactionFailed(payload, env);
        break;

      case 'transaction.provider_error':
        await handleTransactionProviderError(payload, env);
        break;

      case 'transaction.replaced':
        await handleTransactionReplaced(payload, env);
        break;

      case 'transaction.still_pending':
        await handleTransactionStillPending(payload, env);
        break;

      // ===== 安全事件 =====
      case 'mfa.enabled':
        await handleMfaEnabled(payload, env);
        break;

      case 'mfa.disabled':
        await handleMfaDisabled(payload, env);
        break;

      default:
        console.log('[Privy Webhook] ❓ Unknown event type:', payload.type);
    }

    // 4. 返回 200 确认收到
    return c.json({
      received: true,
      type: payload.type,
      timestamp: new Date().toISOString()
    });

  } catch (error: any) {
    console.error('[Privy Webhook] Error processing webhook:', error);
    
    // 返回 500 会触发 Privy 重试机制
    return c.json({
      error: 'Internal server error',
      message: error.message
    }, 500);
  }
});

/**
 * GET /webhooks/privy/test
 * 
 * 测试端点
 */
app.get('/privy/test', (c) => {
  return c.json({
    status: 'ok',
    message: 'Privy webhook endpoint is ready',
    timestamp: new Date().toISOString(),
    supportedEvents: {
      test: ['privy.test'],
      user: [
        'user.created',
        'user.authenticated',
        'user.linked_account',
        'user.unlinked_account',
        'user.updated_account',
        'user.transferred_account',
        'user.deleted',
        'user.session_revoked'
      ],
      wallet: [
        'user.wallet_created',
        'wallet.recovery_setup',
        'wallet.recovered',
        'wallet.delegated',
        'wallet.revoked_delegation',
        'wallet.private_key_export',
        'private_key.exported'
      ],
      funds: [
        'wallet.funds_deposited',
        'wallet.funds_withdrawn'
      ],
      transaction: [
        'transaction.broadcasted',
        'transaction.confirmed',
        'transaction.execution_reverted',
        'transaction.failed',
        'transaction.provider_error',
        'transaction.replaced',
        'transaction.still_pending'
      ],
      security: [
        'mfa.enabled',
        'mfa.disabled'
      ]
    }
  });
});

export default app;
