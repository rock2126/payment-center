/**
 * Environment Configuration
 * 
 * 统一环境变量管理，替代 wrangler.toml
 */

export interface ServerEnv {
  // Server Configuration
  NODE_ENV: string
  PORT: number
  
  // Database
  DATABASE_URL: string
  PRIVY_DATABASE_URL: string
  
  // Cache
  REDIS_URL: string
  
  // API Keys & Secrets
  KEY: string
  PRIVY_APP_SECRET: string
  SESSION_SIGNER_PRIVATE_KEY: string
  TRON_OKX_SPONSOR_PRIVATE_KEY: string
  TRON_FAUCET_PRIVATE_KEY: string
  
  // Logging
  LOG_LEVEL: string
  ENABLE_CONSOLE_LOGS: string
  ENABLE_STRUCTURED_LOGS: string
  
  // GraphQL
  SUBGRAPH_URL: string
  SUBGRAPH_HEALTH_URL: string
  
  // Jupiter API
  JUPITER_API_BASE_URL: string
  JUPITER_LITE_API_BASE_URL: string
  JUPITER_LEND_API_BASE_URL: string
  
  // Network RPC URLs
  SOLANA_RPC_URL: string
  SOLANA_DEVNET_RPC_URL: string
  SOLANA_CLUSTER: string
  BSC_MAINNET_RPC_URL: string
  BSC_TESTNET_RPC_URL: string
  ETHEREUM_RPC_URL?: string
  ARBITRUM_RPC_URL?: string
  
  // Privy Configuration
  PRIVY_APP_ID: string
  PRIVY_CLIENT_ID: string
  SESSION_SIGNER_ID: string
  PRIVY_WEBHOOK_SIGNING_KEY: string
  
  // TRON Configuration
  TRONGRID_API_KEY: string
  ANKR_API_KEY: string
  TRON_INITIAL_FUNDING: string
  TRON_BRIDGE_FEE_LIMIT: string
  
  // deBridge
  DEBRIDGE_SLIPPAGE: string
  
  // LB/LD Wallet
  LB_LD_WALLET_ADDRESS: string
  LB_LD_WALLET_PRIVATE_KEY: string
  
  // Cobo
  COBO_APP_KEY: string
  COBO_APP_SECRET: string
  COBO_ORG_ID: string
  COBO_VAULT_ID: string
  
  // AWS KMS (Multi-Signer)
  AWS_KMS_REGION?: string
  AWS_KMS_KEY_ID?: string
  AWS_ACCESS_KEY_ID?: string
  AWS_SECRET_ACCESS_KEY?: string
  MULTI_SIGNER_MODE?: string
  MULTI_SIGNER_ENABLED?: string
  MULTI_SIGNER_THRESHOLD?: string
}

/**
 * 加载并验证环境变量
 */
export function loadEnv(): ServerEnv {
  const env = {
    // Server
    NODE_ENV: process.env.NODE_ENV || 'production',
    PORT: parseInt(process.env.PORT || '3000', 10),
    
    // Database
    DATABASE_URL: process.env.DATABASE_URL || '',
    PRIVY_DATABASE_URL: process.env.PRIVY_DATABASE_URL || process.env.DATABASE_URL || '',
    
    // Cache
    REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
    
    // API Keys
    KEY: process.env.KEY || '',
    PRIVY_APP_SECRET: process.env.PRIVY_APP_SECRET || '',
    SESSION_SIGNER_PRIVATE_KEY: process.env.SESSION_SIGNER_PRIVATE_KEY || '',
    TRON_OKX_SPONSOR_PRIVATE_KEY: process.env.TRON_OKX_SPONSOR_PRIVATE_KEY || '',
    TRON_FAUCET_PRIVATE_KEY: process.env.TRON_FAUCET_PRIVATE_KEY || '',
    
    // Logging
    LOG_LEVEL: process.env.LOG_LEVEL || 'info',
    ENABLE_CONSOLE_LOGS: process.env.ENABLE_CONSOLE_LOGS || 'true',
    ENABLE_STRUCTURED_LOGS: process.env.ENABLE_STRUCTURED_LOGS || 'true',
    
    // GraphQL
    SUBGRAPH_URL: process.env.SUBGRAPH_URL || '',
    SUBGRAPH_HEALTH_URL: process.env.SUBGRAPH_HEALTH_URL || '',
    
    // Jupiter
    JUPITER_API_BASE_URL: process.env.JUPITER_API_BASE_URL || 'https://api.jup.ag/ultra',
    JUPITER_LITE_API_BASE_URL: process.env.JUPITER_LITE_API_BASE_URL || 'https://lite-api.jup.ag',
    JUPITER_LEND_API_BASE_URL: process.env.JUPITER_LEND_API_BASE_URL || 'https://dev.jup.ag',
    
    // RPC URLs
    SOLANA_RPC_URL: process.env.SOLANA_RPC_URL || '',
    SOLANA_DEVNET_RPC_URL: process.env.SOLANA_DEVNET_RPC_URL || '',
    SOLANA_CLUSTER: process.env.SOLANA_CLUSTER || 'mainnet-beta',
    BSC_MAINNET_RPC_URL: process.env.BSC_MAINNET_RPC_URL || '',
    BSC_TESTNET_RPC_URL: process.env.BSC_TESTNET_RPC_URL || '',
    ETHEREUM_RPC_URL: process.env.ETHEREUM_RPC_URL,
    ARBITRUM_RPC_URL: process.env.ARBITRUM_RPC_URL,
    
    // Privy
    PRIVY_APP_ID: process.env.PRIVY_APP_ID || '',
    PRIVY_CLIENT_ID: process.env.PRIVY_CLIENT_ID || '',
    SESSION_SIGNER_ID: process.env.SESSION_SIGNER_ID || '',
    PRIVY_WEBHOOK_SIGNING_KEY: process.env.PRIVY_WEBHOOK_SIGNING_KEY || '',
    
    // TRON
    TRONGRID_API_KEY: process.env.TRONGRID_API_KEY || '',
    ANKR_API_KEY: process.env.ANKR_API_KEY || '',
    TRON_INITIAL_FUNDING: process.env.TRON_INITIAL_FUNDING || '30',
    TRON_BRIDGE_FEE_LIMIT: process.env.TRON_BRIDGE_FEE_LIMIT || '30',
    
    // deBridge
    DEBRIDGE_SLIPPAGE: process.env.DEBRIDGE_SLIPPAGE || '5',
    
    // LB/LD Wallet
    LB_LD_WALLET_ADDRESS: process.env.LB_LD_WALLET_ADDRESS || '',
    LB_LD_WALLET_PRIVATE_KEY: process.env.LB_LD_WALLET_PRIVATE_KEY || '',
    
    // Cobo
    COBO_APP_KEY: process.env.COBO_APP_KEY || '',
    COBO_APP_SECRET: process.env.COBO_APP_SECRET || '',
    COBO_ORG_ID: process.env.COBO_ORG_ID || '',
    COBO_VAULT_ID: process.env.COBO_VAULT_ID || '',
    
    // AWS KMS (Multi-Signer)
    AWS_KMS_REGION: process.env.AWS_KMS_REGION || 'ap-east-1',
    AWS_KMS_KEY_ID: process.env.AWS_KMS_KEY_ID,
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    MULTI_SIGNER_MODE: process.env.MULTI_SIGNER_MODE || 'single',
    MULTI_SIGNER_ENABLED: process.env.MULTI_SIGNER_ENABLED || 'privy,kms',
    MULTI_SIGNER_THRESHOLD: process.env.MULTI_SIGNER_THRESHOLD,
  }

  // 验证必需的环境变量
  const required = ['DATABASE_URL', 'KEY']
  const missing = required.filter(key => !env[key as keyof ServerEnv])
  
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`)
  }

  return env
}
