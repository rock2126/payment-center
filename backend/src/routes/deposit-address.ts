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
import { SafeheronWalletService } from '../services/safeheron/wallet.service';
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
        iconUrl: 'https://s2.coinmarketcap.com/static/img/coins/64x64/825.png',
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
    requiresBridge: false,
    enabled: true,
    supportedTokens: [
      {
        symbol: 'USDT',
        contractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'Tether USD',
        iconUrl: 'https://s2.coinmarketcap.com/static/img/coins/64x64/825.png',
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
    requiresBridge: false,
    enabled: true,
    supportedTokens: [
      {
        symbol: 'USDT',
        contractAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'Tether USD',
        iconUrl: 'https://s2.coinmarketcap.com/static/img/coins/64x64/825.png',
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
// Auth helpers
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

// Safeheron coin keys per chain (used when creating Vault Account)
const CHAIN_COIN_KEYS: Record<string, string[]> = {
  SOL:  ['USDC_SPLTOKEN_SOLANA_MAINNET', 'USDT_SPLTOKEN_SOLANA_MAINNET'],
  ETH:  ['USDC_ERC20', 'USDT_ERC20'],
  TRON: ['USDC_TRC20', 'USDT_TRC20'],
};

// ================================================================
// 核心辅助 1：确保用户的 Safeheron Vault Account 存在（一次创建，包含所有链）
// 该函数对同一 userId 是幂等的：customerRefId=userId 让 Safeheron 不会重复创建。
// ================================================================
async function ensureSafeheronAccount(
  env: Env,
  tradeAccountId: string,
): Promise<{ accountKey: string; justCreated: boolean }> {
  const cacheKey = `safeheron:account:trade-account:${tradeAccountId}`;

  // 1. KV 缓存命中
  const cached = await env.KV?.get(cacheKey);
  if (cached) return { accountKey: cached, justCreated: false };

  // 2. 创建 Vault Account（包含所有链的代币）
  const allCoins = Object.values(CHAIN_COIN_KEYS).flat();
  const walletService = new SafeheronWalletService(env);
  const wallet = await walletService.createUserWallet({
    userId: tradeAccountId,
    coinKeyList: allCoins,
  });
  const accountKey = wallet.walletId;
  console.log(`[DepositAddress] Created Safeheron Vault Account: ${accountKey} for user ${tradeAccountId}`);

  // 3. 获取各链地址
  const addresses = await walletService.addCoinsAndGetAddresses({
    walletId: accountKey,
    coinKeyList: allCoins,
  });

  // 4. 写入 accountKey 缓存
  await env.KV?.put(cacheKey, accountKey);

  // 5. 为每条链写入地址映射
  for (const [cid, coins] of Object.entries(CHAIN_COIN_KEYS)) {
    const chainCfg = CHAIN_CONFIGS.find(c => c.chainId === cid);
    if (!chainCfg) continue;
    const addr = addresses.find(a => coins.includes(a.coin))?.address;
    if (!addr) continue;

    await Promise.all([
      // Safeheron 专用 key，避免覆盖 Privy 映射
      env.KV?.put(`safeheron:${chainCfg.kvPrefix}:wallet:trade-account:${tradeAccountId}`, accountKey),
      env.KV?.put(`safeheron:${chainCfg.kvPrefix}:wallet:address:${accountKey}`, addr),
      // 反向查询（webhook 用）
      env.KV?.put(`safeheron:address:by-address:${addr}`, tradeAccountId),
    ]);

    // SOL 额外写 D1 userDepositAddresses（Java 服务轮询用）
    if (cid === 'SOL' && env.D1_SAFEHERON_DATABASE) {
      try {
        const { drizzle } = await import('drizzle-orm/d1');
        const coboSchema = await import('../database/privy-schema');
        const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema: coboSchema });
        const now = new Date();
        await db.insert(coboSchema.userDepositAddresses).values({
          userId: String(tradeAccountId),
          chainId: 'SOL',
          address: addr,
          walletId: accountKey,
          addressIndex: 0,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        }).onConflictDoNothing();
        console.log('[DepositAddress] ✅ SOL address saved to D1');
      } catch (dbErr: any) {
        console.error('[DepositAddress] ⚠️ Failed to save SOL to D1:', dbErr.message);
      }
    }
  }

  return { accountKey, justCreated: true };
}

// ================================================================
// 核心辅助 2：返回某条链的地址（必须先调 ensureSafeheronAccount）
// ================================================================
async function ensureSafeheronChainWallet(
  env: Env,
  cfg: ChainConfig,
  tradeAccountId: string,
  accountKey: string,
  justCreated: boolean,
): Promise<{ walletId: string; address: string; justCreated: boolean }> {
  const { kvPrefix } = cfg;
  const address = (await env.KV?.get(`safeheron:${kvPrefix}:wallet:address:${accountKey}`)) ?? '';

  return { walletId: accountKey, address, justCreated };
}

async function ensurePrivyChainWallet(
  env: Env,
  cfg: ChainConfig,
  tradeAccountId: string,
): Promise<{ walletId: string; address: string; justCreated: boolean }> {
  const { kvPrefix, chainId } = cfg;
  let walletId = await env.KV?.get(`${kvPrefix}:wallet:trade-account:${tradeAccountId}`);
  let justCreated = false;

  if (!walletId) {
    const authKeyId = env.SESSION_SIGNER_ID;
    if (!authKeyId) throw new Error('SESSION_SIGNER_ID not configured');

    const privyChainType = kvPrefix === 'solana' ? 'solana' : kvPrefix === 'tron' ? 'tron' : 'ethereum';
    const wallet = await getPrivyNode(env).wallets().create({
      chain_type: privyChainType as any,
      owner_id: authKeyId,
    });

    console.log(`[DepositAddress] Created Privy ${chainId} wallet: ${wallet.address} (id=${wallet.id})`);

    await Promise.all([
      env.KV?.put(`${kvPrefix}:wallet:trade-account:${tradeAccountId}`, wallet.id),
      env.KV?.put(`${kvPrefix}:wallet:address:${wallet.id}`, wallet.address),
      env.KV?.put(`${kvPrefix}:wallet:owner:${wallet.id}`, tradeAccountId),
      env.KV?.put(`${kvPrefix}:wallet:by-address:${wallet.address}`, tradeAccountId),
    ]);

    // Save address to D1 userDepositAddresses so Java polling can find it.
    // SOL: always save. ETH/TRON: save when DEPOSIT_DEBRIDGE_ENABLED != 'true' (direct mode).
    const shouldSaveToD1 =
      kvPrefix === 'solana' ||
      ((kvPrefix === 'evm' || kvPrefix === 'tron') && env.DEPOSIT_DEBRIDGE_ENABLED !== 'true');
    if (shouldSaveToD1 && env.D1_SAFEHERON_DATABASE) {
      try {
        const { drizzle } = await import('drizzle-orm/d1');
        const coboSchema = await import('../database/privy-schema');
        const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema: coboSchema });
        const now = new Date();
        const d1ChainId = kvPrefix === 'solana' ? 'SOL' : kvPrefix === 'tron' ? 'TRON' : 'ETH';
        await db.insert(coboSchema.userDepositAddresses).values({
          userId: String(tradeAccountId),
          chainId: d1ChainId,
          address: wallet.address,
          walletId: wallet.id,
          addressIndex: 0,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        }).onConflictDoNothing();
        console.log(`[DepositAddress] ✅ ${d1ChainId} address saved to D1`);
      } catch (dbErr: any) {
        console.error('[DepositAddress] Failed to save address to D1:', dbErr.message);
      }
    }

    walletId = wallet.id;
    justCreated = true;
  }

  const address = (await env.KV?.get(`${kvPrefix}:wallet:address:${walletId}`)) ?? '';

  if (address) {
    // Direct mode (DEPOSIT_DEBRIDGE_ENABLED !== 'true'): use 24h TTL so deposits
    // made hours after viewing the address page are still detected by the cron.
    // DeBridge mode keeps 1h since bridges complete quickly.
    const hotTtl = env.DEPOSIT_DEBRIDGE_ENABLED !== 'true' ? 86400 : 3600;
    if (kvPrefix === 'evm') {
      await Promise.all([
        env.KV?.put(`deposit:hot:ethereum:${address}`, '1', { expirationTtl: hotTtl }),
        env.KV?.put(`deposit:hot:bsc:${address}`, '1', { expirationTtl: hotTtl }),
        env.KV?.delete(`scan:zero:ethereum:${address}:USDC`),
        env.KV?.delete(`scan:zero:ethereum:${address}:USDT`),
        env.KV?.delete(`scan:zero:bsc:${address}:USDC`),
        env.KV?.delete(`scan:zero:bsc:${address}:USDT`),
      ]);
    } else if (kvPrefix === 'tron') {
      await Promise.all([
        env.KV?.put(`deposit:hot:tron:${address}`, '1', { expirationTtl: hotTtl }),
        env.KV?.delete(`scan:zero:tron:${address}:USDC`),
        env.KV?.delete(`scan:zero:tron:${address}:USDT`),
      ]);
    } else {
      await env.KV?.put(`deposit:hot:${kvPrefix}:${address}`, '1', { expirationTtl: hotTtl });
    }

    // For existing ETH/TRON wallets in direct mode: ensure address is saved in D1 too
    if (!justCreated && (kvPrefix === 'evm' || kvPrefix === 'tron') && env.DEPOSIT_DEBRIDGE_ENABLED !== 'true' && env.D1_SAFEHERON_DATABASE) {
      try {
        const { drizzle } = await import('drizzle-orm/d1');
        const coboSchema = await import('../database/privy-schema');
        const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema: coboSchema });
        const now = new Date();
        const d1ChainId = kvPrefix === 'tron' ? 'TRON' : 'ETH';
        await db.insert(coboSchema.userDepositAddresses).values({
          userId: String(tradeAccountId),
          chainId: d1ChainId,
          address,
          walletId: walletId!,
          addressIndex: 0,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        }).onConflictDoNothing();
      } catch (_err: any) { /* silent - not critical */ }
    }
  }

  return { walletId: walletId!, address, justCreated };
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
// ================================================================
// GET /api/deposit/address
// ================================================================

/**
 * 获取用户存款地址（需要 Bearer token 认证）。
 * 无论是否传 chain，都会并行确保所有链的钱包存在（如不存在则自动创建）。
 *
 * 查询参数：
 *   chain          — 链 chainId（SOL / ETH / TRON）可选
 *                    传入时：只返回该链的数据（保持向后兼容）
 *                    不传时：返回所有链的数据数组
 *   tradeAccountId — 交易账户 ID  必填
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
    const chainIdRaw = c.req.query('chain');
    const chainId = chainIdRaw ? normalizeChainId(chainIdRaw) : null;
    const tradeAccountId = c.req.query('tradeAccountId');
    const walletProvider = (c.req.query('walletProvider') || c.req.query('provider') || 'privy').toLowerCase();

    if (!tradeAccountId) {
      return c.json({ error: 'Missing required query param: tradeAccountId' }, 400);
    }
    if (!['safeheron', 'privy'].includes(walletProvider)) {
      return c.json({ error: 'walletProvider must be safeheron or privy' }, 400);
    }

    // 如果指定了链，校验是否支持
    if (chainId) {
      const found = CHAIN_CONFIGS.find(cfg => cfg.chainId === chainId && cfg.enabled);
      if (!found) {
        return c.json({ error: `Unsupported or disabled chain: ${chainId}` }, 400);
      }
    }

    const enabledChains = CHAIN_CONFIGS.filter(cfg => cfg.enabled);
    let walletResults: PromiseSettledResult<{ walletId: string; address: string; justCreated: boolean }>[];

    if (walletProvider === 'safeheron') {
      const { accountKey, justCreated } = await ensureSafeheronAccount(c.env, tradeAccountId);
      walletResults = await Promise.allSettled(
        enabledChains.map(cfg => ensureSafeheronChainWallet(c.env, cfg, tradeAccountId, accountKey, justCreated))
      );
    } else {
      walletResults = await Promise.allSettled(
        enabledChains.map(cfg => ensurePrivyChainWallet(c.env, cfg, tradeAccountId))
      );
    }

    // 组装每条链结果
    const chainDataList = walletResults.map((result, i) => {
      const cfg = enabledChains[i]!;
      const tips: string[] = [];
      if (cfg.requiresBridge) {
        tips.push('Mullet只支持Solana链的USDC，转入非Solana链USDC资产Mullet会进行跨链桥交易/Swap交易');
      }
      tips.push(`最低充值${cfg.minDeposit} USD，低于${cfg.minDeposit} USD不上账`);
      tips.push('充值请勿转入不支持的币种，不支持的币种充值到该地址一律销毁处理');
      if (cfg.requiresBridge) {
        tips.push('跨链桥服务由多个桥服务商提供，Mullet会采用最优报价交易');
      }

      if (result.status === 'fulfilled') {
        const { walletId, address, justCreated } = result.value;
        return {
          chain: cfg.publicId,
          chainId: cfg.chainId,
          displayName: cfg.displayName,
          shortName: cfg.shortName,
          icon: cfg.icon,
          iconUrl: cfg.iconUrl,
          address,
          walletId,
          walletCreated: true,
          justCreated,
          walletProvider,
          nativeToken: cfg.nativeToken,
          supportedTokens: cfg.supportedTokens,
          requiresBridge: cfg.requiresBridge,
          minDeposit: cfg.minDeposit,
          estimatedTime: cfg.estimatedTime,
          tips,
        };
      } else {
        console.error(`[DepositAddress] Failed to ensure wallet for ${cfg.chainId}:`, result.reason);
        return {
          chain: cfg.publicId,
          chainId: cfg.chainId,
          displayName: cfg.displayName,
          shortName: cfg.shortName,
          icon: cfg.icon,
          iconUrl: cfg.iconUrl,
          address: null,
          walletId: null,
          walletCreated: false,
          error: result.reason?.message || 'Failed to create wallet',
          walletProvider,
          nativeToken: cfg.nativeToken,
          supportedTokens: cfg.supportedTokens,
          requiresBridge: cfg.requiresBridge,
          minDeposit: cfg.minDeposit,
          estimatedTime: cfg.estimatedTime,
          tips,
        };
      }
    });

    // ── 如果指定了链，返回单条（向后兼容） ──
    if (chainId) {
      const single = chainDataList.find(d => d.chainId === chainId);
      return c.json({ success: true, data: single });
    }

    // ── 未指定链，返回所有链 ──
    return c.json({ success: true, data: chainDataList });

  } catch (error: any) {
    console.error('[DepositAddress] address error:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({ success: false, error: error.message || 'Unknown error' }, 500);
  }
});

export default depositAddressRoutes;
