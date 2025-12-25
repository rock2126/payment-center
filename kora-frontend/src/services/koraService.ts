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
  payerPubkey: string
}

interface TokenInfo {
  mint: string
  decimals: number
  symbol: string
}

interface SupportedTokensResult {
  tokens: TokenInfo[]
}

interface BlockhashResult {
  blockhash: string
  lastValidBlockHeight: number
  validUntil: string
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
    return result.payerPubkey
  },

  /**
   * 获取支持的代币列表 (可用于支付 gas)
   */
  async getSupportedTokens(): Promise<TokenInfo[]> {
    const result = await koraRpc<SupportedTokensResult>('getSupportedTokens')
    return result.tokens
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

export type { TokenInfo, BlockhashResult }
