/**
 * Kora API Service
 * 与 Kora Gasless 服务交互的客户端
 */

const KORA_RPC_URL = 'https://kora.mulletfinance.xyz'
const KORA_API_KEY = 'kora_mullet_7726674d697f8cf8623a8520fc3d3305'

interface KoraResponse<T> {
  jsonrpc: string
  id: string
  result?: T
  error?: {
    code: number
    message: string
  }
}

interface PayerSignerResult {
  signer_address: string
  payment_address: string
}

export interface TokenInfo {
  mint: string
  symbol: string
  decimals: number
}

interface SupportedTokensResult {
  tokens: string[]  // Kora 返回的是 mint 地址数组
}

// 已知代币信息映射
const KNOWN_TOKENS: Record<string, Omit<TokenInfo, 'mint'>> = {
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': { symbol: 'USDC', decimals: 6 },
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': { symbol: 'USDT', decimals: 6 },
  'So11111111111111111111111111111111111111112': { symbol: 'wSOL', decimals: 9 },
}

export interface BlockhashResult {
  blockhash: string
  lastValidBlockHeight?: number
  validUntil?: string
}

interface SignResult {
  signature: string
}

interface SignAndSendResult {
  signature: string
}

async function koraRpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await fetch(KORA_RPC_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': KORA_API_KEY,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: crypto.randomUUID(),
      method,
      params,
    }),
  })

  const data: KoraResponse<T> = await response.json()

  if (data.error) {
    throw new Error(`Kora RPC Error: ${data.error.message}`)
  }

  return data.result!
}

export const koraService = {
  /**
   * 获取 Fee Payer 公钥
   */
  async getPayerSigner(): Promise<string> {
    const result = await koraRpc<PayerSignerResult>('getPayerSigner')
    return result.signer_address
  },

  /**
   * 获取支持的代币列表 (可用于支付 gas)
   */
  async getSupportedTokens(): Promise<TokenInfo[]> {
    const result = await koraRpc<SupportedTokensResult>('getSupportedTokens')
    // 将 mint 地址数组转换为 TokenInfo 数组
    return result.tokens.map((mint) => {
      const known = KNOWN_TOKENS[mint]
      return {
        mint,
        symbol: known?.symbol || mint.slice(0, 4) + '...',
        decimals: known?.decimals || 9,
      }
    })
  },

  /**
   * 获取最新的 blockhash
   */
  async getBlockhash(): Promise<BlockhashResult> {
    const result = await koraRpc<BlockhashResult>('getBlockhash')
    return result
  },

  /**
   * 签名交易 (仅签名，不广播)
   * @param transaction - base64 编码的序列化交易
   */
  async sign(transaction: string): Promise<string> {
    const result = await koraRpc<SignResult>('sign', { transaction })
    return result.signature
  },

  /**
   * 签名并发送交易
   * @param transaction - base64 编码的序列化交易
   */
  async signAndSend(transaction: string): Promise<string> {
    const result = await koraRpc<SignAndSendResult>('signAndSend', { transaction })
    return result.signature
  },
}
