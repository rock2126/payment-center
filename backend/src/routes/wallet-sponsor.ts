/**
 * Wallet Sponsorship Service
 * 
 * 按需充值机制：
 * - 只在用户实际使用某条链时才资助（例如：尝试发送交易时）
 * - VIP 用户可获得更多初始金额
 * - 监控 faucet 余额，低于阈值时告警
 * - 支持手动触发充值的 API 端点
 */

import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq, and } from 'drizzle-orm';
import type { Env } from '../index';
import { trackTransactionBroadcasted, trackTransactionConfirmed, trackTransactionFailed, type ChainType } from '../services/transaction-tracker';
import * as schema from '../database/privy-schema';
import { verifyServiceKey } from '../middleware/service-auth';

const app = new Hono<{ Bindings: Env }>();

const CHAIN_TO_COBO_CHAIN_ID: Record<'ethereum' | 'tron' | 'solana', string> = {
  ethereum: 'ETH',
  tron: 'TRON',
  solana: 'SOL',
};

/**
 * 校验 address 确实属于 privyUserId 名下的钱包，防止任意第三方地址被冒领薅空 faucet。
 */
async function isAddressOwnedByUser(
  privyUserId: string,
  chain: 'ethereum' | 'tron' | 'solana',
  address: string,
  env: Env
): Promise<boolean> {
  if (!env.D1_SAFEHERON_DATABASE) return false;
  const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema });
  const chainId = CHAIN_TO_COBO_CHAIN_ID[chain];

  const rows = await db
    .select({ address: schema.coboAddresses.address })
    .from(schema.coboAddresses)
    .innerJoin(schema.coboWallets, eq(schema.coboWallets.walletId, schema.coboAddresses.walletId))
    .where(
      and(
        eq(schema.coboWallets.userId, privyUserId),
        eq(schema.coboAddresses.chainId, chainId)
      )
    );

  return rows.some((r) => r.address.toLowerCase() === address.toLowerCase());
}

/**
 * VIP 等级配置
 */
const VIP_TIERS = {
  free: {
    ethereum: '0.001', // 0.001 ETH
    tron: '10', // 10 TRX
    solana: '0.01', // 0.01 SOL
  },
  basic: {
    ethereum: '0.002', // 0.002 ETH
    tron: '20', // 20 TRX
    solana: '0.02', // 0.02 SOL
  },
  pro: {
    ethereum: '0.005', // 0.005 ETH
    tron: '50', // 50 TRX
    solana: '0.05', // 0.05 SOL
  },
  enterprise: {
    ethereum: '0.01', // 0.01 ETH
    tron: '100', // 100 TRX
    solana: '0.1', // 0.1 SOL
  },
} as const;

/**
 * Faucet 余额告警阈值
 */
const FAUCET_BALANCE_THRESHOLDS = {
  ethereum: '0.1', // 0.1 ETH
  tron: '1000', // 1000 TRX
  solana: '1', // 1 SOL
} as const;

/**
 * 获取用户 VIP 等级
 */
async function getUserVipTier(privyUserId: string, env: Env): Promise<keyof typeof VIP_TIERS> {
  try {
    // 从 KV 中获取用户 VIP 等级
    const userTierData = await env.stateStore!.get(`user:vip:${privyUserId}`);
    if (userTierData) {
      const tier = JSON.parse(userTierData).tier;
      if (tier in VIP_TIERS) {
        return tier;
      }
    }
  } catch (error) {
    console.error('[getUserVipTier] Error fetching user tier:', error);
  }
  
  // 默认返回 free 等级
  return 'free';
}

/**
 * 检查 Faucet 余额
 */
async function checkFaucetBalance(chain: 'ethereum' | 'tron' | 'solana', env: Env): Promise<{
  balance: string;
  belowThreshold: boolean;
  threshold: string;
  address?: string; // 公开链上地址（非敏感），方便运维直接充值排查 rent/gas 不足问题
}> {
  let balance = '0';
  let belowThreshold = false;
  let address: string | undefined;
  const threshold = FAUCET_BALANCE_THRESHOLDS[chain];

  try {
    if (chain === 'ethereum') {
      const { ethers } = await import('ethers');
      const rpcUrl = env.ETHEREUM_RPC_URL || (env.ANKR_API_KEY ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}` : 'https://rpc.ankr.com/eth');
      const provider = new ethers.JsonRpcProvider(rpcUrl);
      const faucetPrivateKey = env.ETHEREUM_FAUCET_PRIVATE_KEY;
      
      if (!faucetPrivateKey) {
        throw new Error('Ethereum faucet private key not configured');
      }
      
      const faucetWallet = new ethers.Wallet(faucetPrivateKey, provider);
      address = faucetWallet.address;
      const balanceWei = await provider.getBalance(faucetWallet.address);
      balance = ethers.formatEther(balanceWei);
      belowThreshold = parseFloat(balance) < parseFloat(threshold);
    } else if (chain === 'tron') {
      const { TronWeb } = await import('tronweb');
      const faucetPrivateKey = env.TRON_OKX_FAUCET_PRIVATE_KEY;
      
      if (!faucetPrivateKey) {
        throw new Error('TRON faucet private key not configured');
      }
      
      // 使用 Ankr Premium RPC 或 fallback 到公共 RPC
      const ankrRpcUrl = env.ANKR_API_KEY 
        ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`
        : 'https://api.trongrid.io'; // Fallback to public TronGrid
      const tronWeb = new TronWeb({ fullHost: ankrRpcUrl, privateKey: faucetPrivateKey });
      const faucetAddress = tronWeb.address.fromPrivateKey(faucetPrivateKey);
      if (!faucetAddress) {
        throw new Error('Failed to derive TRON faucet address from private key');
      }
      address = faucetAddress;
      const balanceSun = await tronWeb.trx.getBalance(faucetAddress);
      balance = (balanceSun / 1_000_000).toString(); // Convert SUN to TRX
      belowThreshold = parseFloat(balance) < parseFloat(threshold);
    } else if (chain === 'solana') {
      const { Connection, Keypair } = await import('@solana/web3.js');
      const bs58 = (await import('bs58')).default;
      const faucetPrivateKey = env.SOLANA_FAUCET_PRIVATE_KEY;
      
      if (!faucetPrivateKey) {
        throw new Error('Solana faucet private key not configured');
      }
      
      const connection = new Connection(
        `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`
      );
      const faucetKeypair = Keypair.fromSecretKey(bs58.decode(faucetPrivateKey));
      address = faucetKeypair.publicKey.toBase58();
      const balanceLamports = await connection.getBalance(faucetKeypair.publicKey);
      balance = (balanceLamports / 1e9).toString(); // Convert lamports to SOL
      belowThreshold = parseFloat(balance) < parseFloat(threshold);
    }
  } catch (error) {
    console.error(`[checkFaucetBalance] Error checking ${chain} balance:`, error);
    throw error;
  }

  return { balance, belowThreshold, threshold, address };
}

/**
 * 发送告警通知
 */
async function sendFaucetAlert(chain: 'ethereum' | 'tron' | 'solana', balance: string, threshold: string, env: Env) {
  const alertKey = `faucet:alert:${chain}:${new Date().toISOString().split('T')[0]}`;
  
  // 检查今天是否已经发送过告警（避免重复告警）
  const alreadySent = await env.stateStore!.get(alertKey);
  if (alreadySent) {
    return;
  }

  // 记录告警到 KV（24小时过期）
  await env.stateStore!.put(
    alertKey,
    JSON.stringify({
      chain,
      balance,
      threshold,
      timestamp: new Date().toISOString(),
    }),
    { expirationTtl: 86400 }
  );

  // 记录到日志 KV
  const logKey = `faucet:alert:log:${chain}:${Date.now()}`;
  await env.stateStore!.put(
    logKey,
    JSON.stringify({
      chain,
      balance,
      threshold,
      message: `⚠️ ${chain.toUpperCase()} Faucet balance is LOW! Current: ${balance}, Threshold: ${threshold}`,
      timestamp: new Date().toISOString(),
    }),
    { expirationTtl: 86400 * 30 } // 30天保留
  );

  console.error(`🚨 FAUCET ALERT: ${chain.toUpperCase()} balance (${balance}) is below threshold (${threshold})`);
  
  // TODO: 可以在这里集成第三方告警服务（如 Slack、Email、PagerDuty 等）
  // 例如：await sendSlackAlert(...)
}

/**
 * 资助钱包（按需充值）
 */
async function sponsorWallet(
  chain: 'ethereum' | 'tron' | 'solana',
  address: string,
  privyUserId: string,
  env: Env
): Promise<{
  success: boolean;
  txHash?: string;
  amount?: string;
  message?: string;
  explorerUrl?: string;
}> {
  // 1. 检查是否已经充值过
  const sponsoredKey = `${chain}:sponsored:${address}`;
  const alreadySponsored = await env.stateStore!.get(sponsoredKey);
  if (alreadySponsored) {
    return {
      success: false,
      message: 'Wallet already sponsored',
    };
  }

  // 2. 获取用户 VIP 等级
  const vipTier = await getUserVipTier(privyUserId, env);
  const fundingAmount = VIP_TIERS[vipTier][chain];

  // 3. 检查 faucet 余额
  const { balance, belowThreshold, threshold } = await checkFaucetBalance(chain, env);
  if (belowThreshold) {
    // 发送告警
    await sendFaucetAlert(chain, balance, threshold, env);
    
    // 如果余额过低，仍然尝试充值（但可能会失败）
    console.warn(`⚠️ ${chain} faucet balance is low: ${balance} (threshold: ${threshold})`);
  }

  // 4. 执行充值
  try {
    let txHash: string | undefined;
    let explorerUrl: string | undefined;

    if (chain === 'ethereum') {
      const { ethers } = await import('ethers');
      const rpcUrl = env.ETHEREUM_RPC_URL || (env.ANKR_API_KEY ? `https://rpc.ankr.com/eth/${env.ANKR_API_KEY}` : 'https://rpc.ankr.com/eth');
      const provider = new ethers.JsonRpcProvider(rpcUrl);
      const faucetPrivateKey = env.ETHEREUM_FAUCET_PRIVATE_KEY;
      
      if (!faucetPrivateKey) {
        throw new Error('Ethereum faucet private key not configured');
      }
      
      const faucetWallet = new ethers.Wallet(faucetPrivateKey, provider);
      const tx = await faucetWallet.sendTransaction({
        to: address,
        value: ethers.parseEther(fundingAmount),
      });
      
      // 记录交易广播
      await trackTransactionBroadcasted(env, {
        chain: 'ethereum' as ChainType,
        txHash: tx.hash,
        fromAddress: faucetWallet.address,
        toAddress: address,
        value: fundingAmount,
        privyUserId,
        metadata: { type: 'gas_sponsorship', vipTier },
      });
      
      const receipt = await tx.wait();
      txHash = receipt?.hash;
      explorerUrl = `https://etherscan.io/tx/${txHash}`;
      
      // 记录交易确认
      await trackTransactionConfirmed(env, {
        chain: 'ethereum' as ChainType,
        txHash: txHash!,
        blockNumber: receipt?.blockNumber,
        gasUsed: receipt?.gasUsed?.toString(),
      });
    } else if (chain === 'tron') {
      const { TronWeb } = await import('tronweb');
      let faucetPrivateKey = env.TRON_OKX_FAUCET_PRIVATE_KEY;
      
      if (!faucetPrivateKey) {
        throw new Error('TRON faucet private key not configured');
      }
      
      // 兼容 0x 前缀（TronWeb 不需要 0x 前缀）
      if (faucetPrivateKey.startsWith('0x')) {
        faucetPrivateKey = faucetPrivateKey.substring(2);
      }
      
      // 使用 Ankr Premium RPC 或 fallback 到公共 RPC
      const ankrRpcUrl = env.ANKR_API_KEY 
        ? `https://rpc.ankr.com/premium-http/tron/${env.ANKR_API_KEY}`
        : 'https://api.trongrid.io'; // Fallback to public TronGrid
      const tronWeb = new TronWeb({ fullHost: ankrRpcUrl, privateKey: faucetPrivateKey });
      const faucetAddress = tronWeb.address.fromPrivateKey(faucetPrivateKey);
      if (!faucetAddress) {
        throw new Error('Invalid TRON_OKX_FAUCET_PRIVATE_KEY: fromPrivateKey() returned false');
      }

      const amountSun = parseFloat(fundingAmount) * 1_000_000;
      const transaction = await tronWeb.transactionBuilder.sendTrx(address, amountSun, faucetAddress);
      const signedTx = await tronWeb.trx.sign(transaction, faucetPrivateKey);
      const broadcast = await tronWeb.trx.sendRawTransaction(signedTx);
      
      txHash = broadcast.txid || broadcast.transaction?.txID;
      explorerUrl = `https://tronscan.org/#/transaction/${txHash}`;
      
      // 记录 TRON 交易（广播即确认）
      await trackTransactionBroadcasted(env, {
        chain: 'tron' as ChainType,
        txHash: txHash!,
        fromAddress: faucetAddress,
        toAddress: address,
        value: fundingAmount,
        privyUserId,
        metadata: { type: 'gas_sponsorship', vipTier },
      });
    } else if (chain === 'solana') {
      const { Connection, Keypair, Transaction, SystemProgram, sendAndConfirmTransaction, PublicKey } = await import('@solana/web3.js');
      const bs58 = (await import('bs58')).default;
      const faucetPrivateKey = env.SOLANA_FAUCET_PRIVATE_KEY;
      
      if (!faucetPrivateKey) {
        throw new Error('Solana faucet private key not configured');
      }
      
      const connection = new Connection(
        `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`
      );
      const faucetKeypair = Keypair.fromSecretKey(bs58.decode(faucetPrivateKey));
      const recipientPubkey = new PublicKey(address);
      
      const transaction = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: faucetKeypair.publicKey,
          toPubkey: recipientPubkey,
          lamports: parseFloat(fundingAmount) * 1e9, // Convert SOL to lamports
        })
      );
      
      txHash = await sendAndConfirmTransaction(connection, transaction, [faucetKeypair]);
      explorerUrl = `https://solscan.io/tx/${txHash}`;
      
      // 记录 Solana 交易（sendAndConfirmTransaction 已经确认）
      await trackTransactionConfirmed(env, {
        chain: 'solana' as ChainType,
        txHash: txHash!,
        metadata: { type: 'gas_sponsorship', vipTier, privyUserId },
      });
    }

    // 5. 记录充值成功到 KV
    await env.stateStore!.put(
      sponsoredKey,
      JSON.stringify({
        txHash,
        amount: fundingAmount,
        vipTier,
        privyUserId,
        timestamp: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 365 } // 1年保留
    );

    // 6. 记录日志
    const logKey = `${chain}:sponsor:log:${Date.now()}`;
    await env.stateStore!.put(
      logKey,
      JSON.stringify({
        chain,
        address,
        txHash,
        amount: fundingAmount,
        vipTier,
        privyUserId,
        explorerUrl,
        timestamp: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 30 } // 30天保留
    );

    console.log(`✅ Sponsored ${chain} wallet: ${address} with ${fundingAmount} (VIP: ${vipTier})`);

    return {
      success: true,
      txHash,
      amount: fundingAmount,
      explorerUrl,
    };
  } catch (error) {
    console.error(`[sponsorWallet] Error sponsoring ${chain} wallet:`, error);
    
    // 记录错误日志
    const errorKey = `${chain}:sponsor:error:${Date.now()}`;
    await env.stateStore!.put(
      errorKey,
      JSON.stringify({
        chain,
        address,
        vipTier,
        privyUserId,
        error: error instanceof Error ? error.message : 'Unknown error',
        timestamp: new Date().toISOString(),
      }),
      { expirationTtl: 86400 * 7 } // 7天保留
    );

    // 记录交易失败事件
    await trackTransactionFailed(env, {
      chain: chain as ChainType,
      txHash: `failed-${Date.now()}`,
      errorMessage: error instanceof Error ? error.message : 'Unknown error',
      metadata: { type: 'gas_sponsorship', address, vipTier, privyUserId },
    });

    throw error;
  }
}

/**
 * POST /wallet-sponsor/sponsor
 * 
 * 手动触发钱包充值（用户实际使用某条链时调用）
 * 
 * Body:
 * {
 *   "chain": "ethereum" | "tron" | "solana",
 *   "address": "0x...",
 *   "privyUserId": "did:privy:..."
 * }
 */
app.post('/sponsor', async (c) => {
  try {
    const body = await c.req.json();
    const { chain, address, privyUserId } = body;

    // 验证参数
    if (!chain || !['ethereum', 'tron', 'solana'].includes(chain)) {
      return c.json({ success: false, message: 'Invalid chain parameter' }, 400);
    }

    if (!address || typeof address !== 'string') {
      return c.json({ success: false, message: 'Invalid address parameter' }, 400);
    }

    if (!privyUserId || typeof privyUserId !== 'string') {
      return c.json({ success: false, message: 'Invalid privyUserId parameter' }, 400);
    }

    // 🔒 校验 address 确实属于 privyUserId，防止任意第三方地址被冒领薅空 faucet 热钱包
    const owned = await isAddressOwnedByUser(privyUserId, chain as 'ethereum' | 'tron' | 'solana', address, c.env)
      .catch(() => false);
    if (!owned) {
      return c.json({ success: false, message: 'Address does not belong to privyUserId' }, 403);
    }

    // 执行充值
    const result = await sponsorWallet(chain as any, address, privyUserId, c.env);

    return c.json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error('[POST /wallet-sponsor/sponsor] Error:', error);
    return c.json(
      {
        success: false,
        message: error instanceof Error ? error.message : 'Failed to sponsor wallet',
      },
      500
    );
  }
});

/**
 * GET /wallet-sponsor/balance/:chain
 * 
 * 检查 faucet 余额
 */
app.get('/balance/:chain', async (c) => {
  try {
    const chain = c.req.param('chain') as 'ethereum' | 'tron' | 'solana';

    if (!['ethereum', 'tron', 'solana'].includes(chain)) {
      return c.json({ success: false, message: 'Invalid chain parameter' }, 400);
    }

    const result = await checkFaucetBalance(chain, c.env);

    return c.json({
      success: true,
      data: result,
    });
  } catch (error) {
    console.error('[GET /wallet-sponsor/balance] Error:', error);
    return c.json(
      {
        success: false,
        message: error instanceof Error ? error.message : 'Failed to check balance',
      },
      500
    );
  }
});

/**
 * GET /wallet-sponsor/status/:chain/:address
 * 
 * 检查钱包是否已经被充值
 */
app.get('/status/:chain/:address', async (c) => {
  try {
    const chain = c.req.param('chain');
    const address = c.req.param('address');

    if (!['ethereum', 'tron', 'solana'].includes(chain)) {
      return c.json({ success: false, message: 'Invalid chain parameter' }, 400);
    }

    const sponsoredKey = `${chain}:sponsored:${address}`;
    const sponsorData = await c.env.stateStore!.get(sponsoredKey);

    if (sponsorData) {
      return c.json({
        success: true,
        data: {
          sponsored: true,
          ...JSON.parse(sponsorData),
        },
      });
    } else {
      return c.json({
        success: true,
        data: {
          sponsored: false,
        },
      });
    }
  } catch (error) {
    console.error('[GET /wallet-sponsor/status] Error:', error);
    return c.json(
      {
        success: false,
        message: error instanceof Error ? error.message : 'Failed to check status',
      },
      500
    );
  }
});

/**
 * POST /wallet-sponsor/set-vip
 * 
 * 设置用户 VIP 等级
 * 
 * Body:
 * {
 *   "privyUserId": "did:privy:...",
 *   "tier": "free" | "basic" | "pro" | "enterprise"
 * }
 */
app.post('/set-vip', async (c) => {
  // 🔒 设置 VIP 等级直接决定 faucet 单次放款上限，只能由运营/服务端调用，不能自助
  if (!(await verifyServiceKey(c))) {
    return c.json({ success: false, message: 'Unauthorized' }, 401);
  }
  try {
    const body = await c.req.json();
    const { privyUserId, tier } = body;

    if (!privyUserId || typeof privyUserId !== 'string') {
      return c.json({ success: false, message: 'Invalid privyUserId parameter' }, 400);
    }

    if (!tier || !['free', 'basic', 'pro', 'enterprise'].includes(tier)) {
      return c.json({ success: false, message: 'Invalid tier parameter' }, 400);
    }

    // 保存到 KV
    await c.env.stateStore!.put(
      `user:vip:${privyUserId}`,
      JSON.stringify({
        tier,
        updatedAt: new Date().toISOString(),
      })
    );

    console.log(`✅ Set VIP tier for user ${privyUserId}: ${tier}`);

    return c.json({
      success: true,
      data: {
        privyUserId,
        tier,
      },
    });
  } catch (error) {
    console.error('[POST /wallet-sponsor/set-vip] Error:', error);
    return c.json(
      {
        success: false,
        message: error instanceof Error ? error.message : 'Failed to set VIP tier',
      },
      500
    );
  }
});

/**
 * GET /wallet-sponsor/alerts
 * 
 * 获取最近的 faucet 告警记录
 */
app.get('/alerts', async (c) => {
  try {
    const alerts: any[] = [];

    // 获取所有链的今日告警
    for (const chain of ['ethereum', 'tron', 'solana']) {
      const alertKey = `faucet:alert:${chain}:${new Date().toISOString().split('T')[0]}`;
      const alertData = await c.env.stateStore!.get(alertKey);
      
      if (alertData) {
        alerts.push(JSON.parse(alertData));
      }
    }

    return c.json({
      success: true,
      data: alerts,
    });
  } catch (error) {
    console.error('[GET /wallet-sponsor/alerts] Error:', error);
    return c.json(
      {
        success: false,
        message: error instanceof Error ? error.message : 'Failed to get alerts',
      },
      500
    );
  }
});

export default app;
