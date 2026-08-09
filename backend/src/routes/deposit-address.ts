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
import { createServerWalletWithPolicy } from '../utils/wallet-policy';
import { PrivyClient as PrivyServerAuthClient } from '@privy-io/server-auth';
import { PrivyClient as PrivyNodeClient } from '@privy-io/node';
import type { Env } from '../index';
import { loadDepositWithdrawConfig, chainNetworkToId } from '../services/deposit-config';
import type { DepositWithdrawConfig } from '../database/privy-schema';
import { addMonitoredWalletForKvPrefix, markWalletsHotForUser } from './deposit-monitor';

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
    minDeposit: '1',
    estimatedTime: '约 1 分钟内',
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
        minDeposit: '1',
      },
      {
        symbol: 'USDT',
        contractAddress: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'Tether USD',
        iconUrl: 'https://s2.coinmarketcap.com/static/img/coins/64x64/825.png',
        minDeposit: '1',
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
    minDeposit: '1',
    estimatedTime: '约 7 分钟',
    requiresBridge: true,
    enabled: true,
    supportedTokens: [
      {
        symbol: 'USDT',
        contractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'Tether USD',
        iconUrl: 'https://s2.coinmarketcap.com/static/img/coins/64x64/825.png',
        minDeposit: '1',
      },
      {
        symbol: 'USDC',
        contractAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'USD Coin',
        iconUrl: 'https://assets.coingecko.com/coins/images/6319/standard/usdc.png',
        minDeposit: '1',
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
    minDeposit: '1',
    estimatedTime: '约 1 分钟',
    requiresBridge: true,
    enabled: true,
    supportedTokens: [
      {
        symbol: 'USDT',
        contractAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'Tether USD',
        iconUrl: 'https://s2.coinmarketcap.com/static/img/coins/64x64/825.png',
        minDeposit: '1',
      },
    ],
  },
];

/** 从静态 CHAIN_CONFIGS 提取「币种展示元数据」（按 symbol，跨链取首个） */
function tokenCosmeticMap(): Map<string, { displayName: string; iconUrl: string; displayDecimals: number }> {
  const m = new Map<string, { displayName: string; iconUrl: string; displayDecimals: number }>();
  for (const c of CHAIN_CONFIGS) {
    for (const t of c.supportedTokens) {
      if (!m.has(t.symbol)) m.set(t.symbol, { displayName: t.displayName, iconUrl: t.iconUrl, displayDecimals: t.displayDecimals });
    }
  }
  return m;
}

/**
 * 完全 DB 驱动（入金视角）：DB 决定有哪些 链×币种（deposit_status=1），
 * 合约/精度/最低额取自 DB；链与币种的展示元数据（icon/displayName/estimatedTime/requiresBridge 等）
 * 按 chainId / symbol 从静态配置取。静态无该链展示元数据则跳过（仅支持 SOL/ETH/TRON）。
 */
function overlayDepositChains(dbRows: DepositWithdrawConfig[]): ChainConfig[] {
  const staticByChain = new Map(CHAIN_CONFIGS.map(c => [c.chainId, c]));
  const cosmetics = tokenCosmeticMap();

  const byChain = new Map<string, DepositWithdrawConfig[]>();
  for (const r of dbRows) {
    const cid = chainNetworkToId(r.chainNetwork);
    // TRC20-USDC 已下线。配置表由外部 Java 服务同步，旧行可能被再次推送，
    // 因此必须在 API 展示层 fail-closed，而不能只依赖 deposit_status。
    if (cid === 'TRON' && r.currency.toUpperCase() === 'USDC') continue;
    if (!byChain.has(cid)) byChain.set(cid, []);
    byChain.get(cid)!.push(r);
  }

  const result: ChainConfig[] = [];
  for (const [cid, rows] of byChain) {
    const meta = staticByChain.get(cid);
    if (!meta) continue; // 未知链无展示元数据，跳过
    const tokens = rows
      .filter(r => r.depositStatus === 1)
      .map(r => {
        const sym = r.currency.toUpperCase();
        const cos = cosmetics.get(sym) ?? { displayName: sym, iconUrl: '', displayDecimals: r.displayDecimals };
        return {
          symbol:          sym,
          contractAddress: r.contractAddress,
          decimals:        r.contractDecimals,
          displayDecimals: r.displayDecimals ?? cos.displayDecimals,
          displayName:     cos.displayName,
          iconUrl:         cos.iconUrl,
          minDeposit:      r.minDepositAmount,
        };
      });
    if (!tokens.length) continue;
    const minDeposit = tokens.reduce((m, t) => Math.min(m, parseFloat(t.minDeposit || '0')), Infinity).toString();
    result.push({ ...meta, supportedTokens: tokens, minDeposit, enabled: true });
  }
  return result;
}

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

// V2.0（§4.1）：用户地址只能由 Privy 托管。原 Safeheron 用户 Vault Account
// 创建路径（ensureSafeheronAccount / ensureSafeheronChainWallet）已移除。

async function ensurePrivyChainWallet(
  env: Env,
  cfg: ChainConfig,
  tradeAccountId: string,
): Promise<{ walletId: string; address: string; justCreated: boolean }> {
  const { kvPrefix, chainId } = cfg;
  let walletId = await env.stateStore?.get(`${kvPrefix}:wallet:trade-account:${tradeAccountId}`);
  let justCreated = false;

  if (!walletId) {
    const authKeyId = env.SESSION_SIGNER_ID;
    if (!authKeyId) throw new Error('SESSION_SIGNER_ID not configured');

    const privyChainType = kvPrefix === 'solana' ? 'solana' : kvPrefix === 'tron' ? 'tron' : 'ethereum';
    // owner=Mullet-Owner + additional_signers=[server-sign] + 按链转账白名单 policy（单一真源 utils/wallet-policy.ts）
    const wallet = await createServerWalletWithPolicy(getPrivyNode(env), env, privyChainType);

    console.log(`[DepositAddress] Created Privy ${chainId} wallet: ${wallet.address} (id=${wallet.id})`);

    await Promise.all([
      env.stateStore?.put(`${kvPrefix}:wallet:trade-account:${tradeAccountId}`, wallet.id),
      env.stateStore?.put(`${kvPrefix}:wallet:address:${wallet.id}`, wallet.address),
      env.stateStore?.put(`${kvPrefix}:wallet:owner:${wallet.id}`, tradeAccountId),
      env.stateStore?.put(`${kvPrefix}:wallet:by-address:${wallet.address}`, tradeAccountId),
      addMonitoredWalletForKvPrefix(env, kvPrefix, wallet.address, tradeAccountId),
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
        console.error('[DepositAddress] Failed to save address to D1:', dbErr);
      }
    }

    walletId = wallet.id;
    justCreated = true;
  }

  const address = (await env.stateStore?.get(`${kvPrefix}:wallet:address:${walletId}`)) ?? '';

  if (address) {
    // 统一 24h TTL：用户查看充值页后数小时才打款的入金，cron 仍会主动扫描到。
    // （DeBridge 桥本身很快，但用户的打款窗口不一定，故不缩短为 1h，避免晚到入金落入零余额冷却而延迟检测）
    const hotTtl = 86400;
    if (kvPrefix === 'evm') {
      await Promise.all([
        env.stateStore?.put(`deposit:hot:ethereum:${address}`, '1', { expirationTtl: hotTtl }),
        env.stateStore?.put(`deposit:hot:bsc:${address}`, '1', { expirationTtl: hotTtl }),
        env.stateStore?.delete(`scan:zero:ethereum:${address}:USDC`),
        env.stateStore?.delete(`scan:zero:ethereum:${address}:USDT`),
        env.stateStore?.delete(`scan:zero:bsc:${address}:USDC`),
        env.stateStore?.delete(`scan:zero:bsc:${address}:USDT`),
      ]);
    } else if (kvPrefix === 'tron') {
      await Promise.all([
        env.stateStore?.put(`deposit:hot:tron:${address}`, '1', { expirationTtl: hotTtl }),
        env.stateStore?.delete(`scan:zero:tron:${address}:USDC`),
        env.stateStore?.delete(`scan:zero:tron:${address}:USDT`),
      ]);
    } else {
      await env.stateStore?.put(`deposit:hot:${kvPrefix}:${address}`, '1', { expirationTtl: hotTtl });
    }

    // For existing wallets: ensure address is saved in D1 too (self-heal — 原始创建时若 D1 写入
    // 瞬时失败，靠这里每次访问补插一次；onConflictDoNothing 幂等，代价可忽略).
    // 曾经这里只覆盖 evm/tron、故意排除 solana，导致 SOL 创建时那次 D1 写入若失败就永久卡死
    // （不像 ETH/TRON 有这条自愈路径兜底），地址永远进不了 userDepositAddresses → 归集/待归集列表看不到它。
    const shouldSelfHealD1 =
      kvPrefix === 'solana' ||
      ((kvPrefix === 'evm' || kvPrefix === 'tron') && env.DEPOSIT_DEBRIDGE_ENABLED !== 'true');
    if (!justCreated && shouldSelfHealD1 && env.D1_SAFEHERON_DATABASE) {
      try {
        const { drizzle } = await import('drizzle-orm/d1');
        const coboSchema = await import('../database/privy-schema');
        const db = drizzle(env.D1_SAFEHERON_DATABASE, { schema: coboSchema });
        const now = new Date();
        const d1ChainId = kvPrefix === 'solana' ? 'SOL' : kvPrefix === 'tron' ? 'TRON' : 'ETH';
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
      } catch (_err: any) { /* silent - not critical, 下次访问再试 */ }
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

    // DB 配置覆盖静态展示元数据：DB 决定「哪些链/币种开启入金」+ 限额/合约/精度；
    // 图标/展示名/预计时间/是否跨链 等展示字段仍来自静态 CHAIN_CONFIGS。DB 空则回退纯静态。
    const dbRows = await loadDepositWithdrawConfig(c.env);
    const effectiveChains = dbRows ? overlayDepositChains(dbRows) : CHAIN_CONFIGS;

    const result = effectiveChains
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
        requiresBridge: chain.requiresBridge && c.env.DEPOSIT_DEBRIDGE_ENABLED === 'true',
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

    // DB 覆盖（同 supportedChains）；DB 空回退静态
    const dbRows = await loadDepositWithdrawConfig(c.env);
    const effectiveChains = dbRows ? overlayDepositChains(dbRows) : CHAIN_CONFIGS;

    if (chainFilter) {
      // 返回该链上所有支持的币种
      const chain = effectiveChains.find(c => c.chainId === chainFilter && c.enabled);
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

    for (const chain of effectiveChains.filter(c => c.enabled)) {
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
 *       "最低累计转入5 USD，低于5 USD不上账"
 *     ]
 *   }
 * }
 *
// ================================================================
// 共享：构造用户三链充值地址
// ================================================================

/**
 * 只读：从 KV 查用户某链已有钱包地址，**不创建**（admin 查询用）。
 * 查不到返回空地址（address=''），由上层渲染成 address:null / walletCreated:false。
 */
async function readPrivyChainWallet(
  env: Env,
  cfg: ChainConfig,
  tradeAccountId: string,
): Promise<{ walletId: string; address: string; justCreated: boolean }> {
  const { kvPrefix } = cfg;
  const walletId = await env.stateStore?.get(`${kvPrefix}:wallet:trade-account:${tradeAccountId}`);
  if (!walletId) return { walletId: '', address: '', justCreated: false };
  const address = (await env.stateStore?.get(`${kvPrefix}:wallet:address:${walletId}`)) ?? '';
  return { walletId, address, justCreated: false };
}

/**
 * 构造用户在 SOL / ETH / TRON 上的充值地址。
 * 前端 GET /api/deposit/address 与 admin GET /user/assetSummary 共用本函数，
 * 确保两侧返回的地址结构与三链覆盖完全一致。
 *
 * @param chainIdRaw 传入则只返回该链单条（向后兼容）；不传返回全部启用链数组
 * @param opts.ensure true（默认，前端）：缺则经 Privy 自动创建；
 *                    false（admin 只读）：仅查已有地址，缺则返回 address:null，绝不创建钱包
 * @throws 链不支持/禁用时抛错
 */
export async function buildUserChainAddresses(
  env: Env,
  tradeAccountId: string,
  chainIdRaw?: string | null,
  opts?: { ensure?: boolean },
): Promise<any> {
  const ensure = opts?.ensure !== false; // 默认 true，保持前端原行为
  const chainId = chainIdRaw ? normalizeChainId(chainIdRaw) : null;
  if (chainId) {
    const found = CHAIN_CONFIGS.find(cfg => cfg.chainId === chainId && cfg.enabled);
    if (!found) {
      throw new Error(`Unsupported or disabled chain: ${chainId}`);
    }
  }

  const enabledChains = CHAIN_CONFIGS.filter(cfg => cfg.enabled);

  // 最低充值以 DB 渠道配置为准（与链列表端点一致），静态 CHAIN_CONFIGS.minDeposit 仅作回退。
  // 否则地址页 tips 会显示静态默认值(如 1)、与顶部「最低充值」(DB=5)不一致。
  const dbMinByChain = new Map<string, string>();
  try {
    const dbRows = await loadDepositWithdrawConfig(env);
    if (dbRows) for (const ov of overlayDepositChains(dbRows)) dbMinByChain.set(ov.chainId, ov.minDeposit);
  } catch (e) {
    console.warn('[DepositAddress] loadDepositWithdrawConfig 失败，最低额回退静态配置:', e);
  }

  // V2.0：用户三链子地址一律由 Privy 托管生成（§4.1）。ensure=false 时只读不创建。
  const walletResults: PromiseSettledResult<{ walletId: string; address: string; justCreated: boolean }>[] =
    await Promise.allSettled(
      enabledChains.map(cfg => ensure
        ? ensurePrivyChainWallet(env, cfg, tradeAccountId)
        : readPrivyChainWallet(env, cfg, tradeAccountId))
    );

  // 组装每条链结果
  const chainDataList = walletResults.map((result, i) => {
    const cfg = enabledChains[i]!;
    const effectiveMinDeposit = dbMinByChain.get(cfg.chainId) ?? cfg.minDeposit;
    const tips: string[] = [];
    tips.push(`最低累计转入${effectiveMinDeposit} USD，低于${effectiveMinDeposit} USD不上账`);
    tips.push('充值请勿转入不支持的币种，不支持的币种充值到该地址一律销毁处理');
    tips.push('充值后资金将直接到账，无需跨链桥接');

    if (result.status === 'fulfilled') {
      const { walletId, address, justCreated } = result.value;
      // ensure=true：完全复刻原 /api/deposit/address 行为（address 原样、walletCreated 恒 true）。
      // ensure=false（admin 只读）：缺地址时渲染成 null / walletCreated:false（该链尚未建钱包）。
      const hasAddr = !!address;
      return {
        chain: cfg.publicId,
        chainId: cfg.chainId,
        displayName: cfg.displayName,
        shortName: cfg.shortName,
        icon: cfg.icon,
        iconUrl: cfg.iconUrl,
        address: ensure ? address : (hasAddr ? address : null),
        walletId: ensure ? walletId : (hasAddr ? walletId : null),
        walletCreated: ensure ? true : hasAddr,
        justCreated,
        walletProvider: 'privy',
        nativeToken: cfg.nativeToken,
        supportedTokens: cfg.supportedTokens,
        requiresBridge: cfg.requiresBridge && env.DEPOSIT_DEBRIDGE_ENABLED === 'true',
        minDeposit: effectiveMinDeposit,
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
        walletProvider: 'privy',
        nativeToken: cfg.nativeToken,
        supportedTokens: cfg.supportedTokens,
        requiresBridge: cfg.requiresBridge && env.DEPOSIT_DEBRIDGE_ENABLED === 'true',
        minDeposit: effectiveMinDeposit,
        estimatedTime: cfg.estimatedTime,
        tips,
      };
    }
  });

  // 指定链返回单条，否则返回全部
  return chainId ? chainDataList.find(d => d.chainId === chainId) : chainDataList;
}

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
    const tradeAccountId = c.req.query('tradeAccountId');
    const walletProvider = (c.req.query('walletProvider') || c.req.query('provider') || 'privy').toLowerCase();

    if (!tradeAccountId) {
      return c.json({ error: 'Missing required query param: tradeAccountId' }, 400);
    }
    // V2.0 红线（§4.1）：用户子地址只能由 Privy 托管，Safeheron 不创建/不触碰用户地址。
    if (walletProvider === 'safeheron') {
      return c.json({
        error: 'walletProvider=safeheron 已废弃：V2.0 双托管架构下用户地址只能由 Privy 托管（§4.1）。请使用 walletProvider=privy。',
      }, 400);
    }
    if (walletProvider !== 'privy') {
      return c.json({ error: 'walletProvider must be privy' }, 400);
    }

    // 如果指定了链，校验是否支持（保持原 400 行为；buildUserChainAddresses 内部亦会再校验）
    if (chainIdRaw) {
      const chainId = normalizeChainId(chainIdRaw);
      const found = CHAIN_CONFIGS.find(cfg => cfg.chainId === chainId && cfg.enabled);
      if (!found) {
        return c.json({ error: `Unsupported or disabled chain: ${chainId}` }, 400);
      }
    }

    // 三链地址组装（与 admin /user/assetSummary 共用同一函数，保证两边一致）
    const data = await buildUserChainAddresses(c.env, tradeAccountId, chainIdRaw);
    // 查询充值地址 = App 活跃信号，把该用户名下所有链地址标记为热钱包
    c.executionCtx?.waitUntil(
      markWalletsHotForUser(c.env, tradeAccountId).catch(err =>
        console.error('[DepositAddress] markWalletsHotForUser failed:', err))
    );
    return c.json({ success: true, data });

  } catch (error: any) {
    console.error('[DepositAddress] address error:', error);
    if (isPrivyAuthError(error)) {
      return c.json({ error: 'Invalid or expired token' }, 401);
    }
    return c.json({ success: false, error: error.message || 'Unknown error' }, 500);
  }
});

export default depositAddressRoutes;
