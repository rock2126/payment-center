import { useState, useEffect } from 'react'
import { koraService, TokenInfo, BlockhashResult } from './services/koraService'

function App() {
  const [feePayer, setFeePayer] = useState<string>('')
  const [tokens, setTokens] = useState<TokenInfo[]>([])
  const [blockhash, setBlockhash] = useState<BlockhashResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>('')
  const [copied, setCopied] = useState(false)

  const copyToClipboard = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Fallback for older browsers
      const textarea = document.createElement('textarea')
      textarea.value = text
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  // 初始化加载数据
  useEffect(() => {
    loadKoraData()
  }, [])

  const loadKoraData = async () => {
    setLoading(true)
    setError('')
    try {
      const [payerPubkey, supportedTokens, latestBlockhash] = await Promise.all([
        koraService.getPayerSigner(),
        koraService.getSupportedTokens(),
        koraService.getBlockhash(),
      ])
      setFeePayer(payerPubkey)
      setTokens(supportedTokens)
      setBlockhash(latestBlockhash)
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }

  const refreshBlockhash = async () => {
    try {
      const latestBlockhash = await koraService.getBlockhash()
      setBlockhash(latestBlockhash)
    } catch (err) {
      setError(err instanceof Error ? err.message : '刷新失败')
    }
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-gray-900 via-purple-900 to-gray-900">
      {/* Header */}
      <header className="border-b border-gray-800 bg-black/30 backdrop-blur-sm">
        <div className="max-w-6xl mx-auto px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-gradient-to-r from-purple-500 to-pink-500 rounded-lg flex items-center justify-center">
              <span className="text-xl font-bold">K</span>
            </div>
            <div>
              <h1 className="text-xl font-bold">Kora Gasless Demo</h1>
              <p className="text-xs text-gray-400">Powered by Mullet Finance</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <code className="text-xs text-gray-500 bg-gray-800/50 px-2 py-1 rounded">
              https://kora.mulletfinance.xyz
            </code>
            <button
              onClick={() => copyToClipboard('https://kora.mulletfinance.xyz')}
              className="p-1.5 text-purple-400 hover:text-purple-300 hover:bg-purple-500/20 rounded transition"
              title="复制 API 端点"
            >
              {copied ? (
                <svg className="w-4 h-4 text-green-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              ) : (
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                </svg>
              )}
            </button>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-6 py-12">
        {/* Hero Section */}
        <div className="text-center mb-12">
          <h2 className="text-4xl font-bold mb-4 bg-gradient-to-r from-purple-400 via-pink-400 to-purple-400 bg-clip-text text-transparent">
            Solana Gasless Transactions
          </h2>
          <p className="text-gray-400 text-lg max-w-2xl mx-auto">
            让用户无需持有 SOL 即可进行交易，使用 USDC 等稳定币支付 gas 费用
          </p>
        </div>

        {error && (
          <div className="bg-red-500/10 border border-red-500/50 rounded-lg p-4 mb-8 text-red-400">
            {error}
          </div>
        )}

        {/* Stats Cards */}
        <div className="grid md:grid-cols-3 gap-6 mb-12">
          {/* Fee Payer Card */}
          <div className="bg-gray-800/50 backdrop-blur-sm rounded-xl p-6 border border-gray-700">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 bg-green-500/20 rounded-lg flex items-center justify-center">
                <svg className="w-5 h-5 text-green-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </div>
              <h3 className="text-lg font-semibold">Fee Payer</h3>
            </div>
            {loading ? (
              <div className="animate-pulse bg-gray-700 h-6 rounded w-full"></div>
            ) : (
              <div className="font-mono text-sm text-gray-300 break-all">
                {feePayer || 'N/A'}
              </div>
            )}
            <p className="text-xs text-gray-500 mt-2">
              此公钥将代付所有 gas 费用
            </p>
          </div>

          {/* Blockhash Card */}
          <div className="bg-gray-800/50 backdrop-blur-sm rounded-xl p-6 border border-gray-700">
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-blue-500/20 rounded-lg flex items-center justify-center">
                  <svg className="w-5 h-5 text-blue-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z" />
                  </svg>
                </div>
                <h3 className="text-lg font-semibold">Blockhash</h3>
              </div>
              <button
                onClick={refreshBlockhash}
                className="text-xs text-blue-400 hover:text-blue-300 transition"
              >
                刷新
              </button>
            </div>
            {loading ? (
              <div className="animate-pulse bg-gray-700 h-6 rounded w-full"></div>
            ) : (
              <div className="font-mono text-sm text-gray-300 break-all">
                {blockhash?.blockhash?.slice(0, 20)}...
              </div>
            )}
            <p className="text-xs text-gray-500 mt-2">
              用于构建交易
            </p>
          </div>

          {/* API Status Card */}
          <div className="bg-gray-800/50 backdrop-blur-sm rounded-xl p-6 border border-gray-700">
            <div className="flex items-center gap-3 mb-4">
              <div className="w-10 h-10 bg-purple-500/20 rounded-lg flex items-center justify-center">
                <svg className="w-5 h-5 text-purple-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
              </div>
              <h3 className="text-lg font-semibold">API Status</h3>
            </div>
            <div className="flex items-center gap-2">
              <span className={`w-3 h-3 rounded-full ${feePayer ? 'bg-green-500' : 'bg-red-500'} animate-pulse`}></span>
              <span className={feePayer ? 'text-green-400' : 'text-red-400'}>
                {feePayer ? '在线' : '离线'}
              </span>
            </div>
            <p className="text-xs text-gray-500 mt-2">
              kora.mulletfinance.xyz
            </p>
          </div>
        </div>

        {/* Supported Tokens */}
        <div className="bg-gray-800/50 backdrop-blur-sm rounded-xl p-8 border border-gray-700 mb-12">
          <h3 className="text-xl font-bold mb-6 flex items-center gap-3">
            <div className="w-8 h-8 bg-yellow-500/20 rounded-lg flex items-center justify-center">
              <svg className="w-4 h-4 text-yellow-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </div>
            支持的 Gas Token
          </h3>
          
          {loading ? (
            <div className="space-y-3">
              {[1, 2, 3].map(i => (
                <div key={i} className="animate-pulse bg-gray-700 h-16 rounded-lg"></div>
              ))}
            </div>
          ) : tokens.length > 0 ? (
            <div className="grid gap-4">
              {tokens.map((token, index) => (
                <div 
                  key={token.mint}
                  className="bg-gray-900/50 rounded-lg p-4 flex items-center justify-between hover:bg-gray-900/70 transition"
                >
                  <div className="flex items-center gap-4">
                    <div className="w-12 h-12 bg-gradient-to-r from-purple-500 to-pink-500 rounded-full flex items-center justify-center font-bold">
                      {token.symbol?.slice(0, 2) || (index + 1)}
                    </div>
                    <div>
                      <div className="font-semibold">{token.symbol || `Token ${index + 1}`}</div>
                      <div className="text-xs text-gray-500 font-mono">
                        {token.mint.slice(0, 8)}...{token.mint.slice(-8)}
                      </div>
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-sm text-gray-400">Decimals</div>
                    <div className="font-bold">{token.decimals}</div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-center text-gray-500 py-8">
              暂无支持的代币
            </div>
          )}
        </div>

        {/* How It Works */}
        <div className="bg-gray-800/50 backdrop-blur-sm rounded-xl p-8 border border-gray-700 mb-12">
          <h3 className="text-xl font-bold mb-6">工作流程</h3>
          <div className="grid md:grid-cols-4 gap-6">
            {[
              { step: 1, title: '创建交易', desc: '用户构建 Solana 交易，设置 feePayer 为 Kora 公钥' },
              { step: 2, title: '用户签名', desc: '用户使用自己的钱包签名交易' },
              { step: 3, title: 'Kora 代付', desc: 'Kora 添加 feePayer 签名并支付 gas' },
              { step: 4, title: '广播上链', desc: '交易被广播到 Solana 网络' },
            ].map(item => (
              <div key={item.step} className="text-center">
                <div className="w-12 h-12 bg-purple-500/20 rounded-full flex items-center justify-center mx-auto mb-4 text-purple-400 font-bold text-lg">
                  {item.step}
                </div>
                <h4 className="font-semibold mb-2">{item.title}</h4>
                <p className="text-sm text-gray-400">{item.desc}</p>
              </div>
            ))}
          </div>
        </div>

        {/* API Reference */}
        <div className="bg-gray-800/50 backdrop-blur-sm rounded-xl p-8 border border-gray-700">
          <h3 className="text-xl font-bold mb-6">API 参考</h3>
          <div className="space-y-4">
            <div className="bg-gray-900/50 rounded-lg p-4">
              <div className="flex items-center justify-between mb-2">
                <code className="text-purple-400 font-semibold">getPayerSigner</code>
                <span className="text-xs bg-green-500/20 text-green-400 px-2 py-1 rounded">GET</span>
              </div>
              <p className="text-sm text-gray-400">获取 Fee Payer 公钥，用于构建交易</p>
            </div>
            
            <div className="bg-gray-900/50 rounded-lg p-4">
              <div className="flex items-center justify-between mb-2">
                <code className="text-purple-400 font-semibold">getSupportedTokens</code>
                <span className="text-xs bg-green-500/20 text-green-400 px-2 py-1 rounded">GET</span>
              </div>
              <p className="text-sm text-gray-400">获取支持用于支付 gas 的代币列表</p>
            </div>
            
            <div className="bg-gray-900/50 rounded-lg p-4">
              <div className="flex items-center justify-between mb-2">
                <code className="text-purple-400 font-semibold">getBlockhash</code>
                <span className="text-xs bg-green-500/20 text-green-400 px-2 py-1 rounded">GET</span>
              </div>
              <p className="text-sm text-gray-400">获取最新的 blockhash 用于构建交易</p>
            </div>
            
            <div className="bg-gray-900/50 rounded-lg p-4">
              <div className="flex items-center justify-between mb-2">
                <code className="text-purple-400 font-semibold">signAndSend</code>
                <span className="text-xs bg-yellow-500/20 text-yellow-400 px-2 py-1 rounded">POST</span>
              </div>
              <p className="text-sm text-gray-400">签名并发送交易，返回交易签名</p>
            </div>
          </div>
          
          <div className="mt-6 p-4 bg-black/30 rounded-lg">
            <p className="text-sm text-gray-400 mb-2">示例请求:</p>
            <pre className="text-xs text-gray-300 overflow-x-auto">
{`curl -X POST https://kora.mulletfinance.xyz \\
  -H "Content-Type: application/json" \\
  -H "x-api-key: YOUR_API_KEY" \\
  -d '{"jsonrpc":"2.0","id":"1","method":"getPayerSigner"}'`}
            </pre>
          </div>
        </div>
      </main>

      {/* Footer */}
      <footer className="border-t border-gray-800 mt-12 py-8 text-center text-gray-500 text-sm">
        <p>© 2025 Mullet Finance. Powered by Kora.</p>
      </footer>
    </div>
  )
}

export default App
