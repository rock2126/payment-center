// 不区分平台的配置变量

import { STORAGE_GET_REGISTER_CODE } from '@/utils/storage'

// 默认租户ID
export const DEFAULT_TENANT_ID = '999999'

// 配置文件地址
export const CONFIG_URL = '/platform/config.js'

// https://dashboard.privy.io 聚合钱包配置
// 正式
export const PRIVY_APP_ID = 'cmbzwhjss024vl80oyqt6ege9'
export const PRIVY_CLIENT_ID = 'client-WY6ME6viJ5LPg8qjzwjdh7MzPpZWJfPv1yBeGEmz9o1Qk'
// Session Signer ID for server-side TRON transaction signing
export const PRIVY_SESSION_SIGNER_ID = 'fdfl30hvw9b8uybjukk3nawh'

export const getAppRegisterCode = () => {
  const code = STORAGE_GET_REGISTER_CODE()

  return code || '123456'
}

// Solana RPC 配置 —— 全部走 Ankr 免 key 公共端点，避免把付费 key 打进前端构建产物。
// 不要在这里放 ANKR_API_KEY：客户端 bundle 是公开的，任何嵌入的付费 key 都会像之前的
// Helius key 一样被扒出来。WS 走 Solana 官方公共端点（Ankr 免费层未确认支持 WSS）。
export const SOLANA_MAINNET_RPC_URL = 'https://rpc.ankr.com/solana'
export const SOLANA_MAINNET_WS_URL = 'wss://api.mainnet-beta.solana.com'
export const SOLANA_DEVNET_RPC_URL = 'https://rpc.ankr.com/solana_devnet'
export const SOLANA_DEVNET_WS_URL = 'wss://api.devnet.solana.com'
