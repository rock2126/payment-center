/**
 * DeBridge 后端服务
 * 
 * 功能：
 * 1. 跨链自动归集：将非 Solana 链的充值 → Solana USDC
 * 2. 跨链出金：将 Solana USDC → 用户指定的链和代币
 * 
 * 支持的链：
 * - TRON → BSC → Solana（两跳桥接，BSC gas费更低）
 * - Ethereum → Solana（一跳桥接）
 * - Arbitrum → Solana（一跳桥接）
 * - BSC → Solana（一跳桥接）
 * 
 * 架构说明：
 * - 由于 Cloudflare Workers 有 30 秒执行时间限制
 * - 跨链桥接通常需要 2-10 分钟完成
 * - 因此使用 Cron Trigger (每分钟) 轮询 DeBridge 订单状态
 */

// ==================== 常量定义 ====================

// DeBridge API 地址
export const DEBRIDGE_API_BASE = 'https://api.dln.trade/v1.0';

// 链 ID（DeBridge 格式）
export const DEBRIDGE_CHAIN_IDS = {
  TRON: 100000026,
  ETHEREUM: 1,
  SOLANA: 7565164,
  BSC: 56,
  ARBITRUM: 42161,
  POLYGON: 137,
  BASE: 8453,
} as const;

// 链名称到 Chain ID 的映射
export const CHAIN_NAME_TO_ID: Record<string, number> = {
  'TRON': DEBRIDGE_CHAIN_IDS.TRON,
  'ETH': DEBRIDGE_CHAIN_IDS.ETHEREUM,
  'Ethereum': DEBRIDGE_CHAIN_IDS.ETHEREUM,
  'SOL': DEBRIDGE_CHAIN_IDS.SOLANA,
  'Solana': DEBRIDGE_CHAIN_IDS.SOLANA,
  'BSC': DEBRIDGE_CHAIN_IDS.BSC,
  'BNB': DEBRIDGE_CHAIN_IDS.BSC,
  'ARB': DEBRIDGE_CHAIN_IDS.ARBITRUM,
  'Arbitrum': DEBRIDGE_CHAIN_IDS.ARBITRUM,
  'MATIC': DEBRIDGE_CHAIN_IDS.POLYGON,
  'Polygon': DEBRIDGE_CHAIN_IDS.POLYGON,
  'BASE': DEBRIDGE_CHAIN_IDS.BASE,
  'Base': DEBRIDGE_CHAIN_IDS.BASE,
};

// Token 地址映射
export const TOKEN_ADDRESSES: Record<string, Record<string, string>> = {
  // TRON
  TRON: {
    USDT: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
    USDC: 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8',
    TRX: '0x0000000000000000000000000000000000000000', // Native
  },
  // Ethereum
  ETH: {
    USDT: '0xdac17f958d2ee523a2206206994597c13d831ec7',
    USDC: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    ETH: '0x0000000000000000000000000000000000000000', // Native
  },
  // Solana
  SOL: {
    USDT: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
    USDC: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    SOL: 'So11111111111111111111111111111111111111112', // Wrapped SOL
  },
  // BSC
  BSC: {
    USDT: '0x55d398326f99059ff775485246999027b3197955',
    USDC: '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',
    BNB: '0x0000000000000000000000000000000000000000', // Native
  },
  // Arbitrum
  ARB: {
    USDT: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9',
    USDC: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', // Native USDC
    ETH: '0x0000000000000000000000000000000000000000', // Native
  },
  // Polygon
  MATIC: {
    USDT: '0xc2132d05d31c914a87c6611c10748aeb04b58e8f',
    USDC: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', // Native USDC
    MATIC: '0x0000000000000000000000000000000000000000', // Native
  },
  // Base
  BASE: {
    USDC: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', // Native USDC
    ETH: '0x0000000000000000000000000000000000000000', // Native
  },
};

// Token ID 到链和代币的映射
export const TOKEN_ID_MAP: Record<string, { chain: string; token: string }> = {
  'ETH_USDT': { chain: 'ETH', token: 'USDT' },
  'ETH_USDC': { chain: 'ETH', token: 'USDC' },
  'ETH_ETH': { chain: 'ETH', token: 'ETH' },
  'TRON_USDT': { chain: 'TRON', token: 'USDT' },
  'TRON_USDC': { chain: 'TRON', token: 'USDC' },
  'TRX_USDT': { chain: 'TRON', token: 'USDT' },
  'TRX_USDC': { chain: 'TRON', token: 'USDC' },
  'SOL_USDT': { chain: 'SOL', token: 'USDT' },
  'SOL_USDC': { chain: 'SOL', token: 'USDC' },
  'SOL_SOL': { chain: 'SOL', token: 'SOL' },
  'BSC_USDT': { chain: 'BSC', token: 'USDT' },
  'BSC_USDC': { chain: 'BSC', token: 'USDC' },
  'BNB_USDT': { chain: 'BSC', token: 'USDT' },
  'BNB_USDC': { chain: 'BSC', token: 'USDC' },
  'ARB_USDT': { chain: 'ARB', token: 'USDT' },
  'ARB_USDC': { chain: 'ARB', token: 'USDC' },
  'MATIC_USDT': { chain: 'MATIC', token: 'USDT' },
  'MATIC_USDC': { chain: 'MATIC', token: 'USDC' },
  'BASE_USDC': { chain: 'BASE', token: 'USDC' },
};

// 最小桥接金额（USD，以最小单位表示）
export const MIN_BRIDGE_AMOUNT = 10_000_000; // $10 USD (6 decimals)

// ==================== 类型定义 ====================

/**
 * DeBridge 报价结果
 */
export interface DeBridgeQuote {
  estimation: {
    srcChainTokenIn: {
      address: string;
      symbol: string;
      decimals: number;
      amount: string;
    };
    dstChainTokenOut: {
      address: string;
      symbol: string;
      decimals: number;
      amount: string;
      recommendedAmount: string;
    };
  };
  tx: {
    to?: string;
    data: string;
    value: string;
    allowanceTarget: string;
    allowanceValue: string;
  };
  order: {
    approximateFulfillmentDelay: number;
  };
  fixFee: string;
  orderId?: string;
}

/**
 * DeBridge 订单状态
 */
export interface DeBridgeOrderStatus {
  orderId: string;
  status: 'Created' | 'Fulfilled' | 'SentUnlock' | 'OrderCancelled' | 'ClaimedUnlock';
  orderStruct?: {
    giveOffer: {
      chainId: number;
      tokenAddress: string;
      amount: string;
    };
    takeOffer: {
      chainId: number;
      tokenAddress: string;
      amount: string;
    };
    receiverDst: string;
  };
  createdAt?: string;
  fulfilledAt?: string;
}

/**
 * 桥接订单（存储在 D1/KV 中）
 */
export interface BridgeOrder {
  orderId: string;                          // DeBridge 订单 ID
  userId: string;                           // 用户 ID
  sourceChain: string;                      // 源链 (ETH, TRON, etc.)
  sourceToken: string;                      // 源代币 (USDT, USDC)
  sourceAmount: string;                     // 源金额
  destinationChain: string;                 // 目标链 (SOL)
  destinationToken: string;                 // 目标代币 (USDC)
  destinationAddress: string;               // 目标地址 (Solana address)
  expectedAmount: string;                   // 预期收到金额
  type: 'consolidation' | 'withdrawal';     // 订单类型
  status: 'pending' | 'fulfilled' | 'failed';
  txHash?: string;                          // 链上交易哈希
  createdAt: number;
  updatedAt: number;
  retryCount: number;
  lastError?: string;
  // 关联的 Cobo 充值记录
  privyDepositId?: string;
  coboTransactionId?: string;
}

// ==================== API 函数 ====================

/**
 * 获取 DeBridge 跨链报价
 */
export async function getDeBridgeQuote(params: {
  srcChainId: number;
  srcChainTokenIn: string;
  srcChainTokenInAmount: string;
  dstChainId: number;
  dstChainTokenOut: string;
  dstChainTokenOutRecipient: string;
  srcChainOrderAuthorityAddress?: string;
  dstChainOrderAuthorityAddress?: string;
}): Promise<DeBridgeQuote> {
  const {
    srcChainId,
    srcChainTokenIn,
    srcChainTokenInAmount,
    dstChainId,
    dstChainTokenOut,
    dstChainTokenOutRecipient,
    srcChainOrderAuthorityAddress,
    dstChainOrderAuthorityAddress,
  } = params;

  console.log('[DeBridge Service] Getting quote:', {
    srcChainId,
    srcChainTokenIn,
    srcChainTokenInAmount,
    dstChainId,
    dstChainTokenOut,
  });

  const url = new URL(`${DEBRIDGE_API_BASE}/dln/order/quote`);
  url.searchParams.append('srcChainId', srcChainId.toString());
  url.searchParams.append('srcChainTokenIn', srcChainTokenIn);
  url.searchParams.append('srcChainTokenInAmount', srcChainTokenInAmount);
  url.searchParams.append('dstChainId', dstChainId.toString());
  url.searchParams.append('dstChainTokenOut', dstChainTokenOut);
  url.searchParams.append('dstChainTokenOutRecipient', dstChainTokenOutRecipient);

  if (srcChainOrderAuthorityAddress) {
    url.searchParams.append('srcChainOrderAuthorityAddress', srcChainOrderAuthorityAddress);
  }
  if (dstChainOrderAuthorityAddress) {
    url.searchParams.append('dstChainOrderAuthorityAddress', dstChainOrderAuthorityAddress);
  }

  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`DeBridge API error: ${response.status} ${errorText}`);
  }

  const result: DeBridgeQuote = await response.json();

  console.log('[DeBridge Service] Quote received:', {
    srcAmount: result.estimation.srcChainTokenIn.amount,
    dstAmount: result.estimation.dstChainTokenOut.recommendedAmount,
    delay: result.order.approximateFulfillmentDelay,
  });

  return result;
}

/**
 * 获取 DeBridge 创建交易 (用于后端发起桥接)
 * 
 * @param srcSlippage - 源链 swap 滑点容忍度 (0-100)，默认 5%。
 *                       这个参数影响 strictlySwapAndCall 中的 srcTokenExpectedAmountOut。
 *                       如果实际 swap 输出低于预期超过此百分比，交易将 revert。
 */
export async function getDeBridgeCreateTx(params: {
  srcChainId: number;
  srcChainTokenIn: string;
  srcChainTokenInAmount: string;
  dstChainId: number;
  dstChainTokenOut: string;
  dstChainTokenOutRecipient: string;
  srcChainOrderAuthorityAddress: string;
  dstChainOrderAuthorityAddress: string;
  prependOperatingExpenses?: boolean;
  srcSlippage?: number; // 源链 swap 滑点容忍度，0-100，默认 5
}): Promise<{
  tx: {
    to: string;
    data: string;
    value: string;
    allowanceTarget: string;
    allowanceValue: string;
  };
  orderId: string;
  estimation: DeBridgeQuote['estimation'];
}> {
  const {
    srcChainId,
    srcChainTokenIn,
    srcChainTokenInAmount,
    dstChainId,
    dstChainTokenOut,
    dstChainTokenOutRecipient,
    srcChainOrderAuthorityAddress,
    dstChainOrderAuthorityAddress,
    prependOperatingExpenses = false,
    srcSlippage = 5, // 默认 5% 滑点容忍度
  } = params;

  console.log('[DeBridge Service] Creating transaction:', {
    srcChainId,
    srcChainTokenIn,
    srcChainTokenInAmount,
    dstChainId,
    dstChainTokenOut,
  });

  const url = new URL(`${DEBRIDGE_API_BASE}/dln/order/create-tx`);
  url.searchParams.append('srcChainId', srcChainId.toString());
  url.searchParams.append('srcChainTokenIn', srcChainTokenIn);
  url.searchParams.append('srcChainTokenInAmount', srcChainTokenInAmount);
  url.searchParams.append('dstChainId', dstChainId.toString());
  url.searchParams.append('dstChainTokenOut', dstChainTokenOut);
  url.searchParams.append('dstChainTokenOutRecipient', dstChainTokenOutRecipient);
  url.searchParams.append('srcChainOrderAuthorityAddress', srcChainOrderAuthorityAddress);
  url.searchParams.append('dstChainOrderAuthorityAddress', dstChainOrderAuthorityAddress);
  url.searchParams.append('prependOperatingExpenses', prependOperatingExpenses.toString());
  // 添加滑点容忍度参数，防止 strictlySwapAndCall 因价格波动而 revert
  url.searchParams.append('srcSlippage', srcSlippage.toString());

  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    },
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`DeBridge API error: ${response.status} ${errorText}`);
  }

  const result = await response.json() as {
    tx: {
      to: string;
      data: string;
      value: string;
      allowanceTarget: string;
      allowanceValue: string;
    };
    orderId: string;
    estimation: DeBridgeQuote['estimation'];
  };

  console.log('[DeBridge Service] Create-tx response:', {
    orderId: result.orderId,
    txTo: result.tx?.to,
  });

  return result;
}

/**
 * 查询 DeBridge 订单状态
 */
export async function getDeBridgeOrderStatus(orderId: string): Promise<DeBridgeOrderStatus | null> {
  try {
    console.log('[DeBridge Service] Getting order status:', orderId);

    const response = await fetch(`${DEBRIDGE_API_BASE}/dln/order/${orderId}`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
    });

    if (!response.ok) {
      console.error(`[DeBridge Service] API error: ${response.status}`);
      return null;
    }

    const result: DeBridgeOrderStatus = await response.json();

    console.log('[DeBridge Service] Order status:', {
      orderId: result.orderId,
      status: result.status,
    });

    return result;
  } catch (error: any) {
    console.error('[DeBridge Service] Failed to get order status:', error);
    return null;
  }
}

// ==================== 工具函数 ====================

/**
 * 解析 Token ID 获取链和代币信息
 */
export function parseTokenId(tokenId: string): { chain: string; token: string } | null {
  // 直接映射
  if (TOKEN_ID_MAP[tokenId]) {
    return TOKEN_ID_MAP[tokenId];
  }

  // 尝试解析 CHAIN_TOKEN 格式
  const parts = tokenId.split('_');
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { chain: parts[0], token: parts[1] };
  }

  return null;
}

/**
 * 获取 Token 地址
 */
export function getTokenAddress(chain: string, token: string): string | null {
  const chainTokens = TOKEN_ADDRESSES[chain];
  if (!chainTokens) return null;
  return chainTokens[token] || null;
}

/**
 * 获取链 ID
 */
export function getChainId(chainName: string): number | null {
  return CHAIN_NAME_TO_ID[chainName] || null;
}

/**
 * 检查是否需要两跳桥接（TRON 不能直接到 Solana）
 */
export function needsTwoHopBridge(srcChain: string, dstChain: string): boolean {
  // TRON → Solana 需要先到 BSC，再到 Solana（BSC gas费更低）
  if (srcChain === 'TRON' && dstChain === 'SOL') {
    return true;
  }
  return false;
}

/**
 * 检查金额是否满足最小桥接要求
 */
export function isAmountSufficient(amount: string, decimals: number = 6): boolean {
  const amountNum = BigInt(amount);
  // 转换为 6 位小数标准
  const standardizedAmount = decimals === 6 
    ? amountNum 
    : (amountNum * BigInt(10 ** 6)) / BigInt(10 ** decimals);
  return standardizedAmount >= BigInt(MIN_BRIDGE_AMOUNT);
}

/**
 * 格式化金额用于显示
 */
export function formatAmount(amount: string, decimals: number = 6): string {
  const amountNum = parseFloat(amount) / (10 ** decimals);
  return amountNum.toFixed(2);
}

// ==================== 桥接逻辑 ====================

/**
 * 创建归集桥接订单（非 Solana → Solana USDC）
 * 
 * 注意：这个函数只是获取报价和交易数据
 * 实际的交易发送需要通过 Cobo API 完成
 */
export async function createConsolidationBridgeOrder(params: {
  userId: string;
  sourceChain: string;          // ETH, TRON, BSC, ARB, etc.
  sourceToken: string;          // USDT, USDC
  sourceAmount: string;         // 最小单位
  sourceAddress: string;        // 源地址 (Cobo 托管地址)
  destinationAddress: string;   // Solana USDC 接收地址
  intermediateAddress?: string; // 中转地址（两跳时使用用户的 BSC 地址）
  privyDepositId?: string;
  coboTransactionId?: string;
}): Promise<{
  quote: DeBridgeQuote | null;
  order: BridgeOrder;
  requiresTwoHop: boolean;
}> {
  const {
    userId,
    sourceChain,
    sourceToken,
    sourceAmount,
    sourceAddress,
    destinationAddress,
    intermediateAddress,
    privyDepositId,
    coboTransactionId,
  } = params;

  console.log('[DeBridge Service] Creating consolidation bridge order:', {
    userId,
    sourceChain,
    sourceToken,
    sourceAmount,
    destinationAddress,
  });

  const requiresTwoHop = needsTwoHopBridge(sourceChain, 'SOL');
  
  // 获取源链和目标链的 Token 地址
  const srcTokenAddress = getTokenAddress(sourceChain, sourceToken);
  const dstTokenAddress = getTokenAddress('SOL', 'USDC'); // 统一归集到 Solana USDC
  const srcChainId = getChainId(sourceChain);
  const dstChainId = DEBRIDGE_CHAIN_IDS.SOLANA;

  if (!srcTokenAddress || !srcChainId) {
    throw new Error(`Unsupported source chain or token: ${sourceChain}/${sourceToken}`);
  }

  if (!dstTokenAddress) {
    throw new Error('Failed to get Solana USDC address');
  }

  // 检查最小金额
  if (!isAmountSufficient(sourceAmount)) {
    console.warn('[DeBridge Service] Amount too small for bridge:', {
      amount: sourceAmount,
      minimum: MIN_BRIDGE_AMOUNT,
    });
    
    // 创建一个跳过的订单记录
    const skipOrder: BridgeOrder = {
      orderId: `SKIP-${Date.now()}-${userId.substring(0, 8)}`,
      userId,
      sourceChain,
      sourceToken,
      sourceAmount,
      destinationChain: 'SOL',
      destinationToken: 'USDC',
      destinationAddress,
      expectedAmount: '0',
      type: 'consolidation',
      status: 'failed',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      retryCount: 0,
      lastError: `Amount too small: ${formatAmount(sourceAmount)} < $10 minimum`,
      privyDepositId,
      coboTransactionId,
    };

    return {
      quote: null,
      order: skipOrder,
      requiresTwoHop,
    };
  }

  let quote: DeBridgeQuote;

  if (requiresTwoHop) {
    // TRON → BSC → Solana (两跳，BSC gas费更低)
    // 第一跳：TRON → BSC
    console.log('[DeBridge Service] Two-hop bridge: TRON → BSC → SOL');
    
    // 使用用户的 BSC 地址作为中转地址
    if (!intermediateAddress) {
      throw new Error('Two-hop bridge requires intermediateAddress (user BSC address)');
    }
    
    console.log('[DeBridge Service] Intermediate BSC address:', intermediateAddress);
    
    const bscTokenAddress = getTokenAddress('BSC', sourceToken === 'USDT' ? 'USDT' : 'USDC');
    
    quote = await getDeBridgeQuote({
      srcChainId: srcChainId,
      srcChainTokenIn: srcTokenAddress,
      srcChainTokenInAmount: sourceAmount,
      dstChainId: DEBRIDGE_CHAIN_IDS.BSC,
      dstChainTokenOut: bscTokenAddress!,
      dstChainTokenOutRecipient: intermediateAddress, // 使用用户的 BSC 地址
      srcChainOrderAuthorityAddress: sourceAddress,
      dstChainOrderAuthorityAddress: intermediateAddress,
    });
    
    // 注意：第二跳（BSC → SOL）需要在第一跳完成后单独处理
  } else {
    // 一跳桥接（ETH/BSC/ARB → Solana）
    quote = await getDeBridgeQuote({
      srcChainId: srcChainId,
      srcChainTokenIn: srcTokenAddress,
      srcChainTokenInAmount: sourceAmount,
      dstChainId: dstChainId,
      dstChainTokenOut: dstTokenAddress,
      dstChainTokenOutRecipient: destinationAddress,
      srcChainOrderAuthorityAddress: sourceAddress,
      dstChainOrderAuthorityAddress: destinationAddress,
    });
  }

  const order: BridgeOrder = {
    orderId: quote.orderId || `PENDING-${Date.now()}-${userId.substring(0, 8)}`,
    userId,
    sourceChain,
    sourceToken,
    sourceAmount,
    destinationChain: requiresTwoHop ? 'BSC' : 'SOL', // 两跳时第一跳目标是 BSC（gas费更低）
    destinationToken: requiresTwoHop ? sourceToken : 'USDC',
    destinationAddress: requiresTwoHop ? (intermediateAddress || sourceAddress) : destinationAddress,
    expectedAmount: quote.estimation.dstChainTokenOut.recommendedAmount,
    type: 'consolidation',
    status: 'pending',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    retryCount: 0,
    privyDepositId,
    coboTransactionId,
  };

  return {
    quote,
    order,
    requiresTwoHop,
  };
}

/**
 * 创建出金桥接订单（Solana USDC → 目标链）
 */
export async function createWithdrawalBridgeOrder(params: {
  userId: string;
  destinationChain: string;     // ETH, TRON, BSC, ARB, etc.
  destinationToken: string;     // USDT, USDC
  destinationAddress: string;   // 用户出金地址
  amount: string;               // Solana USDC 金额（最小单位）
  sourceAddress: string;        // Solana 源地址（Cobo 托管地址）
  intermediateAddress?: string; // 中转地址（两跳时使用用户的 BSC 地址）
}): Promise<{
  quote: DeBridgeQuote | null;
  order: BridgeOrder;
  requiresTwoHop: boolean;
}> {
  const {
    userId,
    destinationChain,
    destinationToken,
    destinationAddress,
    amount,
    sourceAddress,
    intermediateAddress,
  } = params;

  console.log('[DeBridge Service] Creating withdrawal bridge order:', {
    userId,
    destinationChain,
    destinationToken,
    amount,
    destinationAddress,
  });

  const requiresTwoHop = needsTwoHopBridge('SOL', destinationChain);
  
  // 获取目标链的 Token 地址
  const dstTokenAddress = getTokenAddress(destinationChain, destinationToken);
  const srcTokenAddress = getTokenAddress('SOL', 'USDC');
  const dstChainId = getChainId(destinationChain);
  const srcChainId = DEBRIDGE_CHAIN_IDS.SOLANA;

  if (!dstTokenAddress || !dstChainId) {
    throw new Error(`Unsupported destination chain or token: ${destinationChain}/${destinationToken}`);
  }

  if (!srcTokenAddress) {
    throw new Error('Failed to get Solana USDC address');
  }

  // 检查最小金额
  if (!isAmountSufficient(amount)) {
    console.warn('[DeBridge Service] Amount too small for bridge:', {
      amount,
      minimum: MIN_BRIDGE_AMOUNT,
    });
    
    const skipOrder: BridgeOrder = {
      orderId: `SKIP-${Date.now()}-${userId.substring(0, 8)}`,
      userId,
      sourceChain: 'SOL',
      sourceToken: 'USDC',
      sourceAmount: amount,
      destinationChain,
      destinationToken,
      destinationAddress,
      expectedAmount: '0',
      type: 'withdrawal',
      status: 'failed',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      retryCount: 0,
      lastError: `Amount too small: ${formatAmount(amount)} < $10 minimum`,
    };

    return {
      quote: null,
      order: skipOrder,
      requiresTwoHop,
    };
  }

  let quote: DeBridgeQuote;

  if (requiresTwoHop) {
    // Solana → BSC → TRON (两跳，BSC gas费更低)
    console.log('[DeBridge Service] Two-hop bridge: SOL → BSC → TRON');
    
    // 使用用户的 BSC 地址作为中转地址
    if (!intermediateAddress) {
      throw new Error('Two-hop bridge requires intermediateAddress (user BSC address)');
    }
    
    console.log('[DeBridge Service] Intermediate BSC address:', intermediateAddress);
    
    const bscTokenAddress = getTokenAddress('BSC', destinationToken === 'USDT' ? 'USDT' : 'USDC');
    
    // 第一跳：Solana → BSC（到用户的 BSC 地址）
    quote = await getDeBridgeQuote({
      srcChainId: srcChainId,
      srcChainTokenIn: srcTokenAddress,
      srcChainTokenInAmount: amount,
      dstChainId: DEBRIDGE_CHAIN_IDS.BSC,
      dstChainTokenOut: bscTokenAddress!,
      dstChainTokenOutRecipient: intermediateAddress, // 使用用户的 BSC 地址
      srcChainOrderAuthorityAddress: sourceAddress,
      dstChainOrderAuthorityAddress: intermediateAddress,
    });
  } else {
    // 一跳桥接（Solana → ETH/BSC/ARB 等）
    quote = await getDeBridgeQuote({
      srcChainId: srcChainId,
      srcChainTokenIn: srcTokenAddress,
      srcChainTokenInAmount: amount,
      dstChainId: dstChainId,
      dstChainTokenOut: dstTokenAddress,
      dstChainTokenOutRecipient: destinationAddress,
      srcChainOrderAuthorityAddress: sourceAddress,
      dstChainOrderAuthorityAddress: destinationAddress,
    });
  }

  const order: BridgeOrder = {
    orderId: quote.orderId || `PENDING-${Date.now()}-${userId.substring(0, 8)}`,
    userId,
    sourceChain: 'SOL',
    sourceToken: 'USDC',
    sourceAmount: amount,
    destinationChain: requiresTwoHop ? 'BSC' : destinationChain,
    destinationToken: requiresTwoHop ? destinationToken : destinationToken,
    destinationAddress,
    expectedAmount: quote.estimation.dstChainTokenOut.recommendedAmount,
    type: 'withdrawal',
    status: 'pending',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    retryCount: 0,
  };

  return {
    quote,
    order,
    requiresTwoHop,
  };
}

/**
 * 获取支持的链列表
 */
export function getSupportedChains(): { chainId: string; chainName: string; tokens: string[] }[] {
  return [
    { chainId: 'ETH', chainName: 'Ethereum', tokens: ['USDT', 'USDC', 'ETH'] },
    { chainId: 'TRON', chainName: 'TRON', tokens: ['USDT', 'USDC'] },
    { chainId: 'BSC', chainName: 'BNB Chain', tokens: ['USDT', 'USDC'] },
    { chainId: 'ARB', chainName: 'Arbitrum', tokens: ['USDT', 'USDC'] },
    { chainId: 'BASE', chainName: 'Base', tokens: ['USDC'] },
    { chainId: 'SOL', chainName: 'Solana', tokens: ['USDT', 'USDC'] },
  ];
}

/**
 * 预估桥接费用和时间
 */
export async function estimateBridgeFee(params: {
  sourceChain: string;
  sourceToken: string;
  sourceAmount: string;
  destinationChain: string;
  destinationToken: string;
  destinationAddress: string;
  sourceAddress: string;
}): Promise<{
  estimatedFee: string;
  estimatedTime: number;
  estimatedReceiveAmount: string;
  feePercentage: number;
}> {
  const {
    sourceChain,
    sourceToken,
    sourceAmount,
    destinationChain,
    destinationToken,
    destinationAddress,
    sourceAddress,
  } = params;

  const srcTokenAddress = getTokenAddress(sourceChain, sourceToken);
  const dstTokenAddress = getTokenAddress(destinationChain, destinationToken);
  const srcChainId = getChainId(sourceChain);
  const dstChainId = getChainId(destinationChain);

  if (!srcTokenAddress || !dstTokenAddress || !srcChainId || !dstChainId) {
    throw new Error('Invalid chain or token');
  }

  const quote = await getDeBridgeQuote({
    srcChainId,
    srcChainTokenIn: srcTokenAddress,
    srcChainTokenInAmount: sourceAmount,
    dstChainId,
    dstChainTokenOut: dstTokenAddress,
    dstChainTokenOutRecipient: destinationAddress,
    srcChainOrderAuthorityAddress: sourceAddress,
  });

  const srcAmount = BigInt(sourceAmount);
  const dstAmount = BigInt(quote.estimation.dstChainTokenOut.recommendedAmount);
  const fee = srcAmount - dstAmount;
  const feePercentage = Number((fee * BigInt(10000)) / srcAmount) / 100;

  return {
    estimatedFee: fee.toString(),
    estimatedTime: quote.order.approximateFulfillmentDelay,
    estimatedReceiveAmount: quote.estimation.dstChainTokenOut.recommendedAmount,
    feePercentage,
  };
}
