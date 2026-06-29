/**
 * 出金链 & 币种配置 API
 *
 * 与入金配置（deposit-address.ts）完全独立，允许出入金分别控制支持的链和币种
 *
 *   GET /api/withdraw/supportedChains   — 支持的出金链列表（含展示配置）
 *   GET /api/withdraw/supportedTokens   — 支持的出金币种列表
 *
 * 支持出金链：Solana · Ethereum · Tron
 * 支持出金币种：USDC · USDT
 */

import { Hono } from 'hono';
import type { Env } from '../index';
import { loadDepositWithdrawConfig, chainNetworkToId } from '../services/deposit-config';
import type { DepositWithdrawConfig } from '../database/privy-schema';

const withdrawConfigRoutes = new Hono<{ Bindings: Env }>();

// ================================================================
// 出金链配置（独立于入金配置）
// ================================================================

interface WithdrawalTokenConfig {
  symbol: string;
  contractAddress: string;
  decimals: number;
  displayDecimals: number;
  displayName: string;
  iconUrl: string;
  /** 最低出金金额（USD） */
  minWithdraw: string;
  /** 是否启用 */
  enabled: boolean;
}

interface WithdrawalChainConfig {
  /** 链 ID（与出金接口参数一致） */
  chainId: string;
  /** 前端展示名称 */
  displayName: string;
  /** 前端展示简称 */
  shortName: string;
  /** 图标 slug */
  icon: string;
  /** 链图标 URL */
  iconUrl: string;
  /** 地址校验正则（字符串形式，前端可用 new RegExp() 构造） */
  addressRegex: string;
  /** 地址输入提示 */
  addressPlaceholder: string;
  /** 是否需要跨链桥（否则直接 Solana 链上转账） */
  requiresBridge: boolean;
  /** 预计到账时间描述 */
  estimatedTime: string;
  /** 支持的出金币种 */
  supportedTokens: WithdrawalTokenConfig[];
  /** 是否启用 */
  enabled: boolean;
}

const WITHDRAWAL_CHAIN_CONFIGS: WithdrawalChainConfig[] = [
  {
    chainId: 'Solana',
    displayName: 'Solana',
    shortName: 'SOL',
    icon: 'solana',
    iconUrl: 'https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png',
    addressRegex: '^[1-9A-HJ-NP-Za-km-z]{32,44}$',
    addressPlaceholder: '请输入 Solana 地址',
    requiresBridge: false,
    estimatedTime: '< 10s',
    enabled: true,
    supportedTokens: [
      {
        symbol: 'USDC',
        contractAddress: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'USD Coin',
        iconUrl: 'https://assets.coingecko.com/coins/images/6319/standard/usdc.png',
        minWithdraw: '10',
        enabled: true,
      },
      {
        symbol: 'USDT',
        contractAddress: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'Tether USD',
        iconUrl: 'https://assets.coingecko.com/coins/images/325/standard/Tether.png',
        minWithdraw: '10',
        enabled: true,
      },
    ],
  },
  {
    chainId: 'Ethereum',
    displayName: 'Ethereum',
    shortName: 'ETH',
    icon: 'ethereum',
    iconUrl: 'https://assets.coingecko.com/coins/images/279/standard/ethereum.png',
    addressRegex: '^0x[0-9a-fA-F]{40}$',
    addressPlaceholder: '请输入 Ethereum 地址 (0x...)',
    requiresBridge: false,
    estimatedTime: '~5 mins',
    enabled: true,
    supportedTokens: [
      {
        symbol: 'USDC',
        contractAddress: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'USD Coin',
        iconUrl: 'https://assets.coingecko.com/coins/images/6319/standard/usdc.png',
        minWithdraw: '20',
        enabled: true,
      },
      {
        symbol: 'USDT',
        contractAddress: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'Tether USD',
        iconUrl: 'https://assets.coingecko.com/coins/images/325/standard/Tether.png',
        minWithdraw: '20',
        enabled: true,
      },
    ],
  },
  {
    chainId: 'Tron',
    displayName: 'Tron',
    shortName: 'TRX',
    icon: 'tron',
    iconUrl: 'https://assets.coingecko.com/coins/images/1094/standard/tron-logo.png',
    addressRegex: '^T[1-9A-HJ-NP-Za-km-z]{33}$',
    addressPlaceholder: '请输入 Tron 地址 (T...)',
    requiresBridge: false,
    estimatedTime: '~3 mins',
    enabled: true,
    supportedTokens: [
      {
        symbol: 'USDT',
        contractAddress: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
        decimals: 6,
        displayDecimals: 2,
        displayName: 'Tether USD',
        iconUrl: 'https://assets.coingecko.com/coins/images/325/standard/Tether.png',
        minWithdraw: '10',
        enabled: true,
      },
    ],
  },
];

/** 币种展示元数据（按 symbol，从静态出金配置取） */
function withdrawTokenCosmetic(): Map<string, { displayName: string; iconUrl: string; displayDecimals: number }> {
  const m = new Map<string, { displayName: string; iconUrl: string; displayDecimals: number }>();
  for (const c of WITHDRAWAL_CHAIN_CONFIGS) {
    for (const t of c.supportedTokens) {
      if (!m.has(t.symbol)) m.set(t.symbol, { displayName: t.displayName, iconUrl: t.iconUrl, displayDecimals: t.displayDecimals });
    }
  }
  return m;
}

/**
 * 完全 DB 驱动（出金视角）：DB 决定有哪些 链×币种（withdraw_status=1），
 * 合约/精度/最低额/最高额/服务费率取自 DB；链与币种展示字段（icon/regex/estimatedTime 等）从静态取。
 * 静态无该链展示元数据则跳过（仅支持 Solana/Ethereum/Tron）。
 */
function overlayWithdrawChains(dbRows: DepositWithdrawConfig[]): WithdrawalChainConfig[] {
  const staticByCid = new Map(WITHDRAWAL_CHAIN_CONFIGS.map(c => [chainNetworkToId(c.chainId), c]));
  const cosmetics = withdrawTokenCosmetic();

  const byChain = new Map<string, DepositWithdrawConfig[]>();
  for (const r of dbRows) {
    const cid = chainNetworkToId(r.chainNetwork);
    if (!byChain.has(cid)) byChain.set(cid, []);
    byChain.get(cid)!.push(r);
  }

  const result: WithdrawalChainConfig[] = [];
  for (const [cid, rows] of byChain) {
    const meta = staticByCid.get(cid);
    if (!meta) continue;
    const tokens = rows
      .filter(r => r.withdrawStatus === 1)
      .map(r => {
        const sym = r.currency.toUpperCase();
        const cos = cosmetics.get(sym) ?? { displayName: sym, iconUrl: '', displayDecimals: r.displayDecimals };
        return {
          symbol:                 sym,
          contractAddress:        r.contractAddress,
          decimals:               r.contractDecimals,
          displayDecimals:        r.displayDecimals ?? cos.displayDecimals,
          displayName:            cos.displayName,
          iconUrl:                cos.iconUrl,
          minWithdraw:            r.minWithdrawAmount,
          maxWithdraw:            r.maxWithdrawAmount ?? '0',
          withdrawServiceFeeRate: r.withdrawServiceFeeRate ?? '0',
          enabled:                true,
        };
      });
    if (!tokens.length) continue;
    result.push({ ...meta, supportedTokens: tokens as any, enabled: true });
  }
  return result;
}

// ================================================================
// GET /api/withdraw/supportedChains
// ================================================================
/**
 * 返回所有启用的出金链配置（无需认证）
 *
 * 查询参数（可选）：
 *   token — 按币种过滤（USDC / USDT），不传则返回所有链
 *
 * 响应结构：
 * {
 *   "success": true,
 *   "data": [
 *     {
 *       "chainId": "Solana",
 *       "displayName": "Solana",
 *       "iconUrl": "...",
 *       "minWithdraw": "10",
 *       "requiresBridge": false,
 *       "estimatedTime": "< 10s",
 *       "supportedTokens": [ { symbol, iconUrl, minWithdraw, ... } ],
 *       "tips": [ "最低出金10 USD，低于10 USD不受理", "出金地址请仔细核对，转出至错误地址的资产无法找回", ... ]
 *     },
 *     ...
 *   ]
 * }
 */
withdrawConfigRoutes.get('/supportedChains', async (c) => {
  const tokenFilter = c.req.query('token')?.toUpperCase();

  const dbRows = await loadDepositWithdrawConfig(c.env);
  const baseChains = dbRows ? overlayWithdrawChains(dbRows) : WITHDRAWAL_CHAIN_CONFIGS;
  let chains = baseChains.filter((ch) => ch.enabled);

  if (tokenFilter) {
    chains = chains
      .map((ch) => ({
        ...ch,
        supportedTokens: ch.supportedTokens.filter(
          (t) => t.enabled && t.symbol === tokenFilter
        ),
      }))
      .filter((ch) => ch.supportedTokens.length > 0);
  } else {
    chains = chains.map((ch) => ({
      ...ch,
      supportedTokens: ch.supportedTokens.filter((t) => t.enabled),
    }));
  }

  const data = chains.map((ch) => {
    const minWithdraw = ch.supportedTokens[0]?.minWithdraw ?? '10';
    const tips: string[] = [
      `最低出金${minWithdraw} USD，低于${minWithdraw} USD不受理`,
      '出金地址请仔细核对，转出至错误地址的资产无法找回',
      '请勿出金至合约地址或不支持的地址类型，否则资产将永久丢失',
    ];
    if (ch.requiresBridge) {
      tips.push('出金跨链由多个桥服务商提供，Mullet会采用最优报价');
    }

    return {
      chainId: ch.chainId,
      displayName: ch.displayName,
      shortName: ch.shortName,
      icon: ch.icon,
      iconUrl: ch.iconUrl,
      addressRegex: ch.addressRegex,
      addressPlaceholder: ch.addressPlaceholder,
      requiresBridge: ch.requiresBridge,
      estimatedTime: ch.estimatedTime,
      minWithdraw,
      supportedTokens: ch.supportedTokens.map(({ enabled: _e, ...t }) => t),
      tips,
    };
  });

  return c.json({ success: true, data });
});

// ================================================================
// GET /api/withdraw/supportedTokens
// ================================================================
/**
 * 返回出金支持的币种（无需认证）
 *
 * 查询参数（可选）：
 *   chain — 按链过滤（Solana / Arbitrum / Ethereum / Tron / Base / Polygon）
 *
 * - 不传 chain：返回全局去重 token 列表，含 supportedChains[]
 * - 传 chain：返回该链支持的 token 列表，含 minWithdraw
 */
withdrawConfigRoutes.get('/supportedTokens', async (c) => {
  const chainFilter = c.req.query('chain');

  const dbRows = await loadDepositWithdrawConfig(c.env);
  const baseChains = dbRows ? overlayWithdrawChains(dbRows) : WITHDRAWAL_CHAIN_CONFIGS;

  if (chainFilter) {
    const chain = baseChains.find(
      (ch) => ch.enabled && ch.chainId.toLowerCase() === chainFilter.toLowerCase()
    );
    if (!chain) {
      return c.json({ success: true, data: [] });
    }
    const data = chain.supportedTokens
      .filter((t) => t.enabled)
      .map(({ enabled: _e, ...t }) => t);
    return c.json({ success: true, data });
  }

  // 全局去重：同一个 symbol 合并 supportedChains
  const tokenMap = new Map<string, { symbol: string; displayName: string; iconUrl: string; supportedChains: string[]; minWithdraw: string }>();

  for (const chain of baseChains.filter((c) => c.enabled)) {
    for (const token of chain.supportedTokens.filter((t) => t.enabled)) {
      if (!tokenMap.has(token.symbol)) {
        tokenMap.set(token.symbol, {
          symbol: token.symbol,
          displayName: token.displayName,
          iconUrl: token.iconUrl,
          supportedChains: [chain.chainId],
          minWithdraw: token.minWithdraw,
        });
      } else {
        tokenMap.get(token.symbol)!.supportedChains.push(chain.chainId);
      }
    }
  }

  return c.json({ success: true, data: Array.from(tokenMap.values()) });
});

export default withdrawConfigRoutes;
