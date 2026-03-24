/**
 * 存款地址 & 支持链/币种配置 API
 *
 * 为前端「扫码转入」页面提供三个接口：
 *   GET /api/deposit/supportedChains   — 支持的链列表（含展示配置）
 *   GET /api/deposit/supportedTokens   — 指定链上支持的币种列表
 *   GET /api/deposit/address           — 获取用户在指定链上的存款地址（需 Bearer token）
 *
 * 支持的链：Solana · Ethereum · TRON
 * 支持的币种：USDC · USDT
 */

import { Hono } from 'hono';
import { isPrivyAuthError } from '../utils/privy-error';
import { PrivyClient as PrivyServerAuthClient } from '@privy-io/server-auth';
import { PrivyClient as PrivyNodeClient } from '@privy-io/node';
import type { Env } from '../index';

const depositAddressRoutes = new Hono<{ Bindings: Env }>();

// ================================================================
// 静态链配置
// ================================================================

interface ChainConfig {
  /** 前端展示用chainId（与 userDepositAddresses.chainId 一致） */
  chainId: string;
  /** 对外统一 chainId（Solana / Ethereum / Tron） */
  publicId: string;
  /** KV存储前缀，用于查询钱包地址 */
  kvPrefix: 'solana' | 'tron' | 'evm';
  /** 前端展示名称 */
  displayName: string;
  /** 前端展示简称（下拉标签） */
  shortName: string;
  /** 图标 slug（前端自行匹配） */
  icon: string;
  /** 链图标 URL */
  iconUrl: string;
  /** 该链原生代币（用于显示 Gas 费） */
  nativeToken: string;
  /** 最低充值金额（USDC/USDT 以 USD 计）*/
  minDeposit: string;
  /** 预计到账时间描述 */
  estimatedTime: string;
  /** 是否需要 Bridge/Swap 才能到达 Solana 平台账户 */
  requiresBridge: boolean;
  /** 支持的币种 */
  supportedTokens: TokenConfig[];
  /** 是否启用 */
  enabled: boolean;
}

interface TokenConfig {
  symbol: string;
  /** 合约地址（Solana 为 mint address） */
  contractAddress: string;
  /** 链上原始精度（如 6 表示 1 USDC = 1_000_000） */
  decimals: number;
  /** 前端展示保留小数位数（如 2 表示显示 $125.50） */
  displayDecimals: number;
  /** 展示名称 */
  displayName: string;
  /** 代币图标 URL */
  iconUrl: string;
  /** 该链上该代币的最低充值（USD，继承自链配置） */
  minDeposit: string;
}

/** 将前端传入的链名统一映射到内部 chainId（SOL/ETH/TRON） */
function normalizeChainId(raw: string): string {
  const map: Record<string, string> = {
    SOLANA: 'SOL', SOL: 'SOL',
    ETHEREUM: 'ETH', ETH: 'ETH',
    TRON: 'TRON', TRX: 'TRON',
  };
  return map[raw.toUpperCase()] ?? raw.toUpperCase();
}

const CHAIN_CONFIGS: ChainConfig[] = [
  {
    chainId: 'SOL',
    publicId: 'solana',
    kvPrefix: 'solana',
    displayName: 'Solana',
    shortName: 'Solana',
    icon: 'solana',
    iconUrl: 'https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png',
    nativeToken: 'SOL',
    minDeposit: '10',
    estimatedTime: '< 10s',
    requiresBridge: false,
    enabled: true,
    supportedTokens: [
      {
        symbol: 'USDC',
        contractAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'USD Coin',
        iconUrl: 'https://assets.coingecko.com/coins/images/6319/standard/usdc.png',
        minDeposit: '10',
      },
      {
        symbol: 'USDT',
        contractAddress: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'Tether USD',
        iconUrl: 'https://assets.coingecko.com/coins/images/325/standard/Tether.png',
        minDeposit: '10',
      },
    ],
  },
  {
    chainId: 'ETH',
    publicId: 'ethereum',
    kvPrefix: 'evm',
    displayName: 'Ethereum',
    shortName: 'ETH',
    icon: 'ethereum',
    iconUrl: 'https://assets.coingecko.com/coins/images/279/standard/ethereum.png',
    nativeToken: 'ETH',
    minDeposit: '10',
    estimatedTime: '3-10 分钟',
    requiresBridge: true,
    enabled: true,
    supportedTokens: [
      {
        symbol: 'USDT',
        contractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'Tether USD',
        iconUrl: 'https://assets.coingecko.com/coins/images/325/standard/Tether.png',
        minDeposit: '10',
      },
      {
        symbol: 'USDC',
        contractAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'USD Coin',
        iconUrl: 'https://assets.coingecko.com/coins/images/6319/standard/usdc.png',
        minDeposit: '10',
      },
    ],
  },
  {
    chainId: 'TRON',
    publicId: 'tron',
    kvPrefix: 'tron',
    displayName: 'TRON',
    shortName: 'TRON',
    icon: 'tron',
    iconUrl: 'https://assets.coingecko.com/coins/images/1094/standard/tron-logo.png',
    nativeToken: 'TRX',
    minDeposit: '20',
    estimatedTime: '3-5 分钟',
    requiresBridge: true,
    enabled: true,
    supportedTokens: [
      {
        symbol: 'USDT',
        contractAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'Tether USD',
        iconUrl: 'https://assets.coingecko.com/coins/images/325/standard/Tether.png',
        minDeposit: '20',
      },
      {
        symbol: 'USDC',
        contractAddress: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'USD Coin',
        iconUrl: 'https://assets.coingecko.com/coins/images/6319/standard/usdc.png',
        minDeposit: '20',
      },
    ],
  },
];

// ================================================================
// Privy helpers
// ================================================================
function getPrivyAuth(env: Env) {
  return new PrivyServerAuthClient(
    env.PRIVY_APP_ID || '',
    env.PRIVY_APP_SECRET || ''
  );
}

function getPrivyNode(env: Env) {
  return new PrivyNodeClient({
    appId: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
  });
}

// ================================================================
// GET /api/deposit/supportedChains
// ================================================================

/**
 * 返回所有启用的充值链配置（无需认证）。
 *
 * 查询参数（可选）：
 *   token — 按币种过滤（USDC / USDT），不传则返回所有链
 *
 * 响应结构：
 * {
 *   "success": true,
 *   "data": [
 *     {
 *       "chainId": "SOL",
 *       "displayName": "Solana",
 *       "shortName": "Solana",
 *       "icon": "solana",
 *       "nativeToken": "SOL",
 *       "minDeposit": "10",
 *       "estimatedTime": "< 10s",
 *       "requiresBridge": false,
 *       "supportedTokens": [
 *         { "symbol": "USDC", "contractAddress": "EPjF...", "decimals": 6, "displayName": "USD Coin" }
 *       ]
 *     }
 *   ]
 * }
 */
depositAddressRoutes.get('/supportedChains', async (c) => {
  try {
    const tokenFilter = c.req.query('token')?.toUpperCase();

    const result = CHAIN_CONFIGS
      .filter(chain => chain.enabled)
      .filter(chain => {
        if (!tokenFilter) return true;
        return chain.supportedTokens.some(t => t.symbol === tokenFilter);
      })
      .map(chain => ({
        chainId: chain.publicId,
        displayName: chain.displayName,
        shortName: chain.shortName,
        icon: chain.icon,
        iconUrl: chain.iconUrl,
        nativeToken: chain.nativeToken,
        minDeposit: chain.minDeposit,
        estimatedTime: chain.estimatedTime,
        requiresBridge: chain.requiresBridge,
        supportedTokens: tokenFilter
          ? chain.supportedTokens.filter(t => t.symbol === tokenFilter)
          : chain.supportedTokens,
      }));

    return c.json({ success: true, data: result });
  } catch (error: any) {
    console.error('[DepositAddress] supportedChains error:', error);
    return c.json({ success: false, error: error.message }, 500);
  }
});

// ================================================================
// GET /api/deposit/supportedTokens
// ================================================================

/**
 * 返回指定链上支持的币种列表（无需认证）。
 *
 * 查询参数：
 *   chain — 链 chainId（SOL / ETH / TRON），不传则返回全部链的所有币种（去重）
 *
 * 响应结构：
 * {
 *   "success": true,
 *   "data": [
 *     { "symbol": "USDC", "contractAddress": "...", "decimals": 6, "displayName": "USD Coin",
 *       "supportedChains": ["SOL", "ETH", "TRON"] }
 *   ]
 * }
 */
depositAddressRoutes.get('/supportedTokens', async (c) => {
  try {
    const chainFilter = c.req.query('chain') ? normalizeChainId(c.req.query('chain')!) : undefined;

    if (chainFilter) {
      // 返回该链上所有支持的币种
      const chain = CHAIN_CONFIGS.find(c => c.chainId === chainFilter && c.enabled);
      if (!chain) {
        return c.json({ success: false, error: `Unsupported or disabled chain: ${chainFilter}` }, 400);
      }
      return c.json({ success: true, data: chain.supportedTokens });
    }

    // 全部链、去重、附上每个 token 支持的链列表
    const tokenMap = new Map<string, {
      symbol: string;
      contractAddress: string;
      decimals: number;
      displayDecimals: number;
      displayName: string;
      iconUrl: string;
      supportedChains: string[];
    }>();

    for (const chain of CHAIN_CONFIGS.filter(c => c.enabled)) {
      for (const token of chain.supportedTokens) {
        if (!tokenMap.has(token.symbol)) {
          tokenMap.set(token.symbol, {
            symbol: token.symbol,
            // contractAddress / decimals 取 Solana 链（首选）或首次出现的链
            contractAddress: token.contractAddress,
            decimals: token.decimals,
            displayDecimals: token.displayDecimals,
            displayName: token.displayName,
            iconUrl: token.iconUrl,
            supportedChains: [],
          });
        }
        tokenMap.get(token.symbol)!.supportedChains.push(chain.publicId);
      }
    }

    return c.json({ success: true, data: Array.from(tokenMap.values()) });
  } catch (error: any) {
    console.error('[DepositAddress] supportedTokens error:', error);
    return c.json({ success: false, error: error.message }, 500);
  }
});

// ================================================================
// GET /api/deposit/address
// ================================================================

/**
 * 获取用户在指定链上的存款地址（需要 Bearer token 认证）。
 *
 * 查询参数：
 *   chain          — 链 chainId（SOL / ETH / TRON）  必填
 *   tradeAccountId — 交易账户 ID  必填
 *
 * 响应（已有钱包）：
 * {
 *   "success": true,
 *   "data": {
 *     "chain": "TRON",
 *     "displayName": "TRON",
 *     "address": "TYxxx...",
 *     "walletId": "privy-wallet-xxx",
 *     "supportedTokens": [ { "symbol": "USDT", ... }, { "symbol": "USDC", ... } ],
 *     "requiresBridge": true,
 *     "minDeposit": "5",
 *     "estimatedTime": "3-5 分钟",
 *     "tips": [
 *       "Mullet只支持Solana链的USDC，转入非Solana链USDC资产Mullet会进行跨链桥交易/Swap交易",
 *       "最低充值5 USD，低于5 USD不上账"
 *     ]
 *   }
 * }
 *
 * 响应（未创建钱包）：
 * {
 *   "success": true,
 *   "data": {
 *     "chain": "TRON",
 *     "address": null,
 *     "walletCreated": false,
 *     "message": "请先调用 /api/tron-wallet/create 创建该链钱包"
 *   }
 * }
 */
depositAddressRoutes.get('/address', async (c) => {
  try {
    // ── 认证 ──
    const authHeader = c.req.header('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: 'Missing or invalid authorization header' }, 401);
    }
    const accessToken = authHeader.substring(7);
    const privy = getPrivyAuth(c.env);
    await privy.verifyAuthToken(accessToken);

    // ── 参数 ──
    const chainId = c.req.query('chain') ? normalizeChainId(c.req.query('chain')!) : '';
    const tradeAccountId = c.req.query('tradeAccountId');

    if (!chainId) {
      return c.json({ error: 'Missing required query param: chain' }, 400);
    }
    if (!tradeAccountId) {
      return c.json({ error: 'Missing required query param: tradeAccountId' }, 400);
    }

    // ── 查链配置 ──
    const chainCfg = CHAIN_CONFIGS.find(c => c.chainId === chainId && c.enabled);
    if (!chainCfg) {
      return c.json({ error: `Unsupported or disabled chain: ${chainId}` }, 400);
    }

    const kvPrefix = chainCfg.kvPrefix;

    // ── Step 1: 从 KV 查现有钱包 ──
    let walletId = await c.env.KV?.get(`${kvPrefix}:wallet:trade-account:${tradeAccountId}`);
    let justCreated = false;

    // ── Step 2: 不存在则自动创建 ──
    if (!walletId) {
      console.log(`[DepositAddress] No wallet found for chain=${chainId} tradeAccountId=${tradeAccountId}, creating...`);

      const authKeyId = c.env.SESSION_SIGNER_ID;
      if (!authKeyId) {
        throw new Error('SESSION_SIGNER_ID not configured - cannot create server-owned wallet');
      }

      const privyNode = getPrivyNode(c.env);

      // 根据链类型选择 Privy chain_type
      let privyChainType: string;
      if (kvPrefix === 'solana') {
        privyChainType = 'solana';
      } else if (kvPrefix === 'tron') {
        privyChainType = 'tron';
      } else {
        // evm
        privyChainType = 'ethereum';
      }

      const wallet = await privyNode.wallets().create({
        chain_type: privyChainType as any,
        owner_id: authKeyId,
      });

      console.log(`[DepositAddress] Created ${chainId} wallet: ${wallet.address} (id=${wallet.id})`);

      // 写 KV（与各独立 create 端点一致）
      await c.env.KV?.put(`${kvPrefix}:wallet:trade-account:${tradeAccountId}`, wallet.id);
      await c.env.KV?.put(`${kvPrefix}:wallet:address:${wallet.id}`, wallet.address);
      await c.env.KV?.put(`${kvPrefix}:wallet:owner:${wallet.id}`, tradeAccountId);
      await c.env.KV?.put(`${kvPrefix}:wallet:by-address:${wallet.address}`, tradeAccountId);

      // SOL 额外写 D1 userDepositAddresses（供 Java 轮询使用）
      if (kvPrefix === 'solana') {
        const d1 = c.env.D1_COBO_DATABASE;
        if (d1) {
          try {
            const { drizzle } = await import('drizzle-orm/d1');
            const coboSchema = await import('../database/privy-schema');
            const db = drizzle(d1, { schema: coboSchema });
            const now = new Date();
            await db.insert(coboSchema.userDepositAddresses).values({
              userId: String(tradeAccountId),
              chainId: 'SOL',
              address: wallet.address,
              walletId: wallet.id,
              addressIndex: 0,
              status: 'active',
              createdAt: now,
              updatedAt: now,
            });
            console.log('[DepositAddress] ✅ SOL address saved to D1 userDepositAddresses');
          } catch (dbError: any) {
            console.error('[DepositAddress] ⚠️ Failed to save SOL to D1:', dbError.message);
          }
        }
      }

      walletId = wallet.id;
      justCreated = true;
    }

    // ── Step 3: 读地址 ──
    const address = await c.env.KV?.get(`${kvPrefix}:wallet:address:${walletId}`);

    // ── 组装 tips ──
    const tips: string[] = [];
    if (chainCfg.requiresBridge) {
      tips.push('Mullet只支持Solana链的USDC，转入非Solana链USDC资产Mullet会进行跨链桥交易/Swap交易');
    }
    tips.push(`最低充值${chainCfg.minDeposit} USD，低于${chainCfg.minDeposit} USD不上账`);
    tips.push('充值请勿转入不支持的币种，不支持的币种充值到该地址一律销毁处理');
    if (chainCfg.requiresBridge) {
      tips.push('跨链桥服务由多个桥服务商提供，Mullet会采用最优报价交易');
    }

    // ── 标记热钱包（30 分钟内 cron 优先扫描） ──
    if (address) {
      const hotTtl = 1800;
      if (kvPrefix === 'evm') {
        await Promise.all([
          c.env.KV?.put(`deposit:hot:ethereum:${address}`, '1', { expirationTtl: hotTtl }),
          c.env.KV?.put(`deposit:hot:bsc:${address}`, '1', { expirationTtl: hotTtl }),
        ]);
      } else {
        await c.env.KV?.put(`deposit:hot:${kvPrefix}:${address}`, '1', { expirationTtl: hotTtl });
      }
    }

    return c.json({
      success: true,
      data: {
        chain: chainCfg.publicId,
        displayName: chainCfg.displayName,
        shortName: chainCfg.shortName,
        icon: chainCfg.icon,
        iconUrl: chainCfg.iconUrl,
        address,
        walletId,
        walletCreated: true,
        justCreated,
        nativeToken: chainCfg.nativeToken,
        supportedTokens: chainCfg.supportedTokens,
        requiresBridge: chainCfg.requiresBridge,
        minDeposit: chainCfg.minDeposit,
        estimatedTime: chainCfg.estimatedTime,
        tips,
      },
    });
  } catch (error: any) {
    console.error('[DepositAddress] address error:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({ success: false, error: error.message || 'Unknown error' }, 500);
  }
});

export default depositAddressRoutes;
