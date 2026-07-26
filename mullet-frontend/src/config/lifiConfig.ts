/**
 * LiFi SDK Configuration
 * Centralized configuration for all LiFi integrators and RPC URLs
 * 用于支持多链跨链桥接功能
 */

import { ChainId } from '@lifi/sdk'

// ⚠️ 2026-07-26 安全审计：这里原本硬编码了 10 把 LI.FI integrator API key，会被打进
//    浏览器 bundle 公开发布，同时也提交进了 git。经核查全前端**没有任何模块**引用
//    LIFI_INTEGRATORS / getIntegrator（只用到本文件的 SUPPORTED_TOKENS 等常量），
//    即死代码带着活凭证，因此整段删除。
//
//    如果将来前端真的需要调 LI.FI：key 必须留在服务端，由 Worker
//    （api.mulletfinance.xyz）代理请求，不要再放回客户端 —— 客户端 bundle 是公开的，
//    任何嵌进去的付费 key 都等同于公开。后端侧见 backend/src/config/lifiConfig.ts，
//    已改为只从 wrangler secret LIFI_API_KEYS 读取。

// Custom RPC URLs for the 3 supported chains (RPC calls go through backend)
export const CUSTOM_RPC_URLS = {
  // Ethereum Mainnet
  ethereum: `https://rpc.ankr.com/eth/${process.env.ANKR_API_KEY}`,

  // Solana Mainnet
  solana: `https://rpc.ankr.com/solana/${process.env.ANKR_API_KEY}`,

  // TRON Mainnet
  tron: `https://rpc.ankr.com/premium-http/tron/${process.env.ANKR_API_KEY}`
}

// LiFi configuration defaults
export const LIFI_CONFIG = {
  fee: 0.0025, // 0.25% integrator fee
  feePercent: 0.25, // 0.25% for display
  slippage: 0.03, // 3% slippage tolerance
  order: 'FASTEST' as const, // Route ordering preference
  rpcUrls: CUSTOM_RPC_URLS // RPC URLs for chains
}

// Supported chains for cross-chain bridging
export const SUPPORTED_BRIDGE_CHAINS = [
  {
    id: 'tron', // 小写，匹配 Privy chainType
    name: 'Tron',
    color: '#c62828',
    minDeposit: 20,
    type: 'privy' as const, // 使用 Privy Server Wallet
    displayName: 'Tron',
    iconUrl: 'https://assets.coingecko.com/coins/images/1094/standard/tron-logo.png'
  },
  {
    id: 'ethereum', // 小写，匹配 Privy chainType
    name: 'Ethereum',
    color: '#627EEA',
    minDeposit: 10,
    type: 'privy' as const, // 使用 Privy Server Wallet
    displayName: 'Ethereum',
    iconUrl: 'https://assets.coingecko.com/coins/images/279/standard/ethereum.png'
  },
  {
    id: 'solana', // 小写，匹配 Privy chainType
    name: 'Solana',
    color: '#14F195',
    minDeposit: 10,
    type: 'privy' as const, // 使用 Privy Server Wallet
    displayName: 'Solana',
    iconUrl: 'https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png'
  }
] as const

// ================================================================
// 出金链配置（独立于入金 SUPPORTED_BRIDGE_CHAINS）
// 可独立控制哪些链/币种支持出金，与入金配置互不影响
// ================================================================
export const WITHDRAWAL_CHAINS = [
  {
    id: 'Solana',
    name: 'Solana',
    displayName: 'Solana',
    iconUrl: 'https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png',
    addressRegex: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
    addressPlaceholder: '请输入 Solana 地址',
    requiresBridge: false,
    estimatedTime: '< 10s',
    supportedTokens: [
      { symbol: 'USDC', displayName: 'USD Coin', minWithdraw: 200, iconUrl: 'https://assets.coingecko.com/coins/images/6319/standard/usdc.png' },
      { symbol: 'USDT', displayName: 'Tether USD', minWithdraw: 200, iconUrl: 'https://assets.coingecko.com/coins/images/325/standard/Tether.png' },
    ],
  },
] as const

// Supported tokens for each chain
export const SUPPORTED_TOKENS = {
  tron: [
    {
      symbol: 'USDT',
      name: 'Tether USD',
      address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
      decimals: 6
    },
    {
      symbol: 'USDC',
      name: 'USD Coin',
      address: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8',
      decimals: 6
    }
  ],
  ethereum: [
    {
      symbol: 'USDT',
      name: 'Tether USD',
      address: '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      decimals: 6
    },
    {
      symbol: 'USDC',
      name: 'USD Coin',
      address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
      decimals: 6
    }
  ],
  solana: [
    {
      symbol: 'USDC',
      name: 'USD Coin',
      address: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      decimals: 6
    },
    {
      symbol: 'USDT',
      name: 'Tether USD',
      address: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
      decimals: 6
    }
  ],
  arbitrum: [
    {
      symbol: 'USDT',
      name: 'Tether USD',
      address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
      decimals: 6
    },
    {
      symbol: 'USDC',
      name: 'USD Coin',
      address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      decimals: 6
    }
  ],
  base: [
    {
      symbol: 'USDC',
      name: 'USD Coin',
      address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      decimals: 6
    },
    {
      symbol: 'USDT',
      name: 'Tether USD',
      address: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2',
      decimals: 6
    }
  ],
  polygon: [
    {
      symbol: 'USDT',
      name: 'Tether USD',
      address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F',
      decimals: 6
    },
    {
      symbol: 'USDC',
      name: 'USD Coin',
      address: '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359',
      decimals: 6
    }
  ],
  bsc: [
    {
      symbol: 'USDT',
      name: 'Tether USD',
      address: '0x55d398326f99059fF775485246999027B3197955',
      decimals: 18
    },
    {
      symbol: 'USDC',
      name: 'USD Coin',
      address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
      decimals: 18
    }
  ],
  hyperevm: [
    {
      symbol: 'USDC',
      name: 'USD Coin',
      address: '0xe7b4270d8710d1c62e37628f7e85b238b75cf97d',
      decimals: 6
    }
  ]
}

// Chain ID constants from LiFi SDK
export const ETHEREUM_CHAIN_ID = ChainId.ETH
export const SOLANA_CHAIN_ID = ChainId.SOL
