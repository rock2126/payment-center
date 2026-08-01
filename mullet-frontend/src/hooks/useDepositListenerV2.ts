import { useState, useEffect, useCallback, useRef } from 'react'
import { usePrivy } from '@privy-io/react-auth'
import { API_BASE_URL } from '@/constants/api'

interface DepositDetection {
  amount: string
  token: string
  chain: string
  txHash?: string
  rawAmount?: string
  address?: string
  timestamp?: string
  status?: 'pending' | 'confirming' | 'completed' | 'failed'
  confirmations?: number
  requiredConfirmations?: number
}

interface UseDepositListenerOptions {
  enabled?: boolean
  pollInterval?: number // 轮询间隔(ms)，默认 5 秒
  chain?: string // 监听的链
  address?: string // 钱包地址
}

/**
 * 监听用户钱包的充值 - 使用后端 API
 *
 * 后端会监控链上交易，检测余额变化
 * 前端只需要轮询后端 API 获取充值状态
 *
 * @example
 * ```tsx
 * const { deposit, isListening } = useDepositListener({
 *   enabled: true,
 *   chain: 'tron',
 *   address: 'TXxx...'
 * })
 *
 * useEffect(() => {
 *   if (deposit) {
 *     console.log('Detected deposit:', deposit)
 *     // 触发桥接流程
 *   }
 * }, [deposit])
 * ```
 */
export function useDepositListener(options: UseDepositListenerOptions = {}) {
  const { enabled = false, pollInterval = 10000, chain, address } = options

  const { getAccessToken } = usePrivy()
  const [deposit, setDeposit] = useState<DepositDetection | null>(null)
  const [deposits, setDeposits] = useState<DepositDetection[]>([]) // 所有检测到的充值
  const [isListening, setIsListening] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)

  // 调用后端 API 检查充值
  const checkDeposits = useCallback(async () => {
    if (!chain || !address) {
      return null
    }

    try {
      const accessToken = await getAccessToken()
      // 后端已对该接口加鉴权并校验地址归属，未登录/token 过期时不再发必然 401 的请求。
      if (!accessToken) {
        return null
      }

      const response = await fetch(`${API_BASE_URL}/api/deposit-monitor/check/${chain.toLowerCase()}/${address}`, {
        method: 'GET',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`
        },
        signal: abortControllerRef.current?.signal
      })

      if (!response.ok) {
        throw new Error(`API error: ${response.status}`)
      }

      const data = await response.json()

      if (data.deposits && data.deposits.length > 0) {
        // 返回最新的充值
        const latestDeposit = data.deposits[0]
        console.log('[DepositListener] ✅ Detected deposit via backend:', latestDeposit)
        return {
          amount: latestDeposit.amount,
          token: latestDeposit.token,
          chain: latestDeposit.chain,
          txHash: latestDeposit.txHash,
          rawAmount: latestDeposit.rawAmount,
          address: latestDeposit.address,
          timestamp: latestDeposit.timestamp,
          status: latestDeposit.status,
          confirmations: latestDeposit.confirmations,
          requiredConfirmations: latestDeposit.requiredConfirmations
        }
      }

      return null
    } catch (err: any) {
      if (err.name === 'AbortError') {
        return null
      }
      console.error('[DepositListener] API error:', err)
      setError(err.message)
      return null
    }
  }, [chain, address, getAccessToken])

  // 轮询检查
  useEffect(() => {
    if (!enabled || !chain || !address) {
      setIsListening(false)
      return
    }

    setIsListening(true)
    setError(null)
    abortControllerRef.current = new AbortController()

    const poll = async () => {
      const detectedDeposit = await checkDeposits()
      if (detectedDeposit) {
        setDeposit(detectedDeposit)
        // 添加到历史记录（避免重复）
        setDeposits((prev) => {
          const existingIndex = prev.findIndex((item) => item.txHash === detectedDeposit.txHash)
          if (existingIndex < 0) return [detectedDeposit, ...prev].slice(0, 10)
          const next = [...prev]
          next[existingIndex] = detectedDeposit
          return next
        })
      }
    }

    // 立即检查一次
    poll()

    // 定时轮询
    const interval = setInterval(poll, pollInterval)

    return () => {
      clearInterval(interval)
      abortControllerRef.current?.abort()
      setIsListening(false)
    }
  }, [enabled, chain, address, pollInterval, checkDeposits])

  // 清除检测到的充值
  const clearDeposit = useCallback(() => {
    setDeposit(null)
  }, [])

  // 重置所有检测状态
  const resetDetection = useCallback(() => {
    setDeposit(null)
    setDeposits([])
    setError(null)
    console.log('[DepositListener] 🔄 Detection state reset')
  }, [])

  return {
    deposit,
    deposits, // 充值历史
    isListening,
    error,
    clearDeposit,
    resetDetection
  }
}

/**
 * 获取充值历史
 */
export async function getDepositHistory(address: string, accessToken: string): Promise<DepositDetection[]> {
  try {
    // 后端已对该接口加鉴权并校验地址归属（此前任何人可用任意地址查他人入金历史），
    // 未登录状态下拿不到 token，直接返回空而不是发一个必然 401 的请求。
    if (!accessToken) {
      return []
    }

    const response = await fetch(`${API_BASE_URL}/api/deposit-monitor/history/${address}`, {
      headers: { Authorization: `Bearer ${accessToken}` }
    })

    if (!response.ok) {
      throw new Error(`API error: ${response.status}`)
    }

    const data = await response.json()
    return data.deposits || []
  } catch (err) {
    console.error('[DepositListener] Failed to get history:', err)
    return []
  }
}

/**
 * 手动触发全量充值扫描 —— 已废弃，前端不应持有这个能力。
 *
 * `POST /api/deposit-monitor/scan` 会对所有被监控地址跑一轮多链 RPC 扫描，是计费型
 * Ankr 调用的大头。它此前无鉴权，等于任何人都能替平台烧 RPC 额度；后端现已改为
 * 只接受服务端密钥（TRADE_SERVICE_API_KEY / ADMIN_API_KEY），而密钥不能下发到浏览器。
 *
 * 单个地址的检测走 useDepositListener 的 `/check/:chain/:address`（带用户 token、
 * 校验地址归属）；全量扫描由 Worker cron 和 trade-solana 定时触发，前端不需要。
 *
 * @deprecated 保留一个空实现只为不破坏现有 import；确认无调用点后应整体删除。
 */
export async function triggerDepositScan(): Promise<{ scanned: number; deposits: DepositDetection[] }> {
  console.warn(
    '[DepositListener] triggerDepositScan 已废弃：全量扫描改由服务端 cron 触发，前端调用会被后端拒绝。'
  )
  return { scanned: 0, deposits: [] }
}
