/**
 * Privy Webhooks Handler
 * 
 * 处理来自 Privy 的 webhook 事件，包括：
 * - user.created: 用户创建
 * - user.authenticated: 用户登录
 * - user.wallet_created: 钱包创建（记录事件）
 * - user.linked_account: 用户关联新账户
 * 
 * 注意：钱包充值功能已移至 wallet-sponsor.ts（按需充值）
 * 
 * 文档：https://docs.privy.io/user-management/users/webhooks/handling-events
 */

import { Hono } from 'hono';
import type { Env } from '../index';

const app = new Hono<{ Bindings: Env }>();

/**
 * Webhook 事件类型
 */
type WebhookEventType =
  | 'user.created'
  | 'user.authenticated'
  | 'user.linked_account'
  | 'user.unlinked_account'
  | 'user.updated_account'
  | 'user.transferred_account'
  | 'user.wallet_created'
  | 'mfa.enabled'
  | 'mfa.disabled'
  | 'private_key.exported'
  | 'wallet.recovery_setup'
  | 'wallet.recovered'
  | 'privy.test';

/**
 * Webhook Payload 结构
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
  message?: string; // For test events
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

    // 8. 对比签名（任何一个匹配即可）
    const isValid = signatures.some(sig => sig === hmacBase64);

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
      await env.KV.put(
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

      // 🔥 自动为 Ethereum 钱包充值
      if (chain === 'ethereum') {
        try {
          // 检查是否已经充值过（防重复）
          const sponsoredKey = `ethereum:sponsored:${address}`;
          const alreadySponsored = await env.KV.get(sponsoredKey);
          
          if (alreadySponsored) {
            console.log(`⏭️  Ethereum wallet already sponsored: ${address}`);
            continue;
          }

          // 🔥 每日限制：每个用户每天只能获得一次 ETH 资助
          const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
          const dailyLimitKey = `ethereum:funding:${payload.user.id}:${today}`;
          const existingCount = await env.KV.get(dailyLimitKey);
          const currentCount = existingCount ? parseInt(existingCount, 10) : 0;

          if (currentCount >= 1) {
            console.log(`⏭️  Daily ETH funding limit reached for user ${payload.user.id} (${currentCount}/1)`);
            continue;
          }

          // 获取用户 VIP 等级
          const vipKey = `user:vip:${payload.user.id}`;
          const vipData = await env.KV.get(vipKey);
          const vipTier = vipData ? JSON.parse(vipData).tier : 'free';
          
          // VIP 等级对应的充值金额（ETH）
          const fundingAmounts: Record<string, string> = {
            free: '0.0015',
            basic: '0.002',
            pro: '0.005',
            enterprise: '0.01'
          };
          const fundingAmount = fundingAmounts[vipTier] || '0.001';

          console.log(`💰 Auto-sponsoring Ethereum wallet: ${address} (${fundingAmount} ETH, VIP: ${vipTier})`);

          // 执行充值
          const { ethers } = await import('ethers');
          const rpcUrl = env.ETHEREUM_RPC_URL || 'https://rpc.ankr.com/eth/6399319de5985a2ee9496b8ae8590d7bba3988a6fb28d4fc80cb1fbf9f039fb3';
          const provider = new ethers.JsonRpcProvider(rpcUrl);
          const faucetPrivateKey = env.ETHEREUM_FAUCET_PRIVATE_KEY;
          
          if (!faucetPrivateKey) {
            console.error('❌ Ethereum faucet private key not configured');
            continue;
          }

          const faucetWallet = new ethers.Wallet(faucetPrivateKey, provider);
          const tx = await faucetWallet.sendTransaction({
            to: address,
            value: ethers.parseEther(fundingAmount)
          });

          console.log(`⏳ Ethereum transaction sent: ${tx.hash}`);
          await tx.wait();
          console.log(`✅ Ethereum wallet sponsored successfully: ${address}`);

          // 记录充值成功到钱包
          await env.KV.put(
            sponsoredKey,
            JSON.stringify({
              txHash: tx.hash,
              amount: fundingAmount,
              vipTier,
              privyUserId: payload.user.id,
              timestamp: new Date().toISOString(),
            }),
            { expirationTtl: 86400 * 365 } // 1年保留
          );

          // 记录每日充值次数
          await env.KV.put(
            dailyLimitKey,
            String(currentCount + 1),
            { expirationTtl: 86400 } // 24小时过期
          );

        } catch (error) {
          console.error(`❌ Failed to auto-sponsor Ethereum wallet ${address}:`, error);
          // 充值失败不影响其他流程，继续处理
        }
      }

    } catch (error) {
      console.error('[Privy Webhook] Failed to process wallet:', error);
    }
  }
}

/**
 * POST /webhooks/privy
 * 
 * 接收来自 Privy 的 webhook 事件
 */
app.post('/privy', async (c) => {
  const env = c.env;

  try {
    // 1. 验证签名（生产环境必须）
    const signingKey = env.PRIVY_WEBHOOK_SIGNING_KEY;
    
    if (signingKey) {
      const isValid = await verifyWebhookSignature(c.req.raw, signingKey);
      if (!isValid) {
        console.error('[Privy Webhook] Invalid signature - rejecting request');
        return c.json({ error: 'Invalid signature' }, 401);
      }
    } else {
      console.warn('[Privy Webhook] No signing key configured - skipping verification');
    }

    // 2. 解析 payload
    const payload: WebhookPayload = await c.req.json();
    
    console.log('[Privy Webhook] Received event:', {
      type: payload.type,
      userId: payload.user?.id,
      timestamp: new Date().toISOString()
    });

    // 3. 根据事件类型处理
    switch (payload.type) {
      case 'privy.test':
        // 测试事件
        console.log('[Privy Webhook] Test event received:', payload.message);
        break;

      case 'user.created':
        // 用户创建
        console.log('[Privy Webhook] New user created:', payload.user?.id);
        break;

      case 'user.authenticated':
        // 用户登录
        console.log('[Privy Webhook] User authenticated:', payload.user?.id);
        break;

      case 'user.wallet_created':
        // 钱包创建 - 只记录事件
        await handleWalletCreated(payload, env);
        break;

      case 'user.linked_account':
        // 关联新账户
        console.log('[Privy Webhook] Account linked:', {
          userId: payload.user?.id,
          accountType: payload.account?.type
        });
        break;

      case 'user.unlinked_account':
        // 取消关联账户
        console.log('[Privy Webhook] Account unlinked:', {
          userId: payload.user?.id,
          accountType: payload.account?.type
        });
        break;

      default:
        console.log('[Privy Webhook] Unhandled event type:', payload.type);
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
 * 测试端点（可选）
 */
app.get('/privy/test', (c) => {
  return c.json({
    status: 'ok',
    message: 'Privy webhook endpoint is ready',
    timestamp: new Date().toISOString(),
    supportedEvents: [
      'user.created',
      'user.authenticated',
      'user.wallet_created',
      'user.linked_account',
      'user.unlinked_account',
      'privy.test'
    ]
  });
});

export default app;
