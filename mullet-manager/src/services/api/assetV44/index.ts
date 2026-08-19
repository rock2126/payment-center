import { request } from '@/utils/request'

export type AssetStatData = {
  summary: {
    realUReserve: string
    userMusdLiability: string
    pendingCollection: string
    reserveCoverageRate: string | null
    assetTotal: string
  }
  wallets: Array<{
    group: string
    walletId: string
    walletName: string | null
    custody: string
    address: string
    balances: Array<{ chainId: string; token: string; balance: number; source: string }>
    totalUsd: number
    error: string | null
  }>
  pendingCollection: {
    total: string
    addressCount: number
    assets: Array<{ chainId: string; token: string; amount: string; addressCount: number }>
  }
  musd: { userLiability: string; holderCount: number; unattributedHolderCount: number }
  distribution: Array<{ category: string; chainId: string; token: string; amountUsd: string; source: string }>
  trend: { available: boolean; days: number; records: Array<unknown> }
  dataSources: Record<string, { available: boolean; walletCount?: number; addressCount?: number; reason?: string; error?: string | null }>
  updatedAt: number
}

export type PendingCreditSummary = {
  total: {
    pendingAmount: string
    addressCount: number
    pendingCount: number
  }
  records: Array<{
    chainNetwork: string
    chainId: string
    token: string
    label: string
    pendingAmount: string
    pendingCount: number
    addressCount: number
  }>
}

export type PendingCollectionItem = {
  userId: string
  tradeAccountId: string
  address: string
  chainId: string
  token: string
  pendingAmount: string
  source: string
  lastDepositAt?: number | null
}

export type PendingCreditGroup = {
  address: string
  chainNetwork: string
  chainId: string
  token: string
  tradeAccountId: string | null
  pendingAmount: string
  minThreshold: number
  progressPercent: number
  differenceToMin: string
  orderCount: number
  lastUpdated: number
}

export type CollectionTaskDetail = {
  task: { taskId: string; chainId: string; token: string; status: string; source: string | null; createdAt: number; updatedAt: number; note: string | null; plannedAmount: string; actualAmount: string; gasAmount: string; gasCurrency: string | null }
  kpi: { totalWallets: number; successWallets: number; failWallets: number; totalAmount: string; successAmount: string; failAmount: string }
  transactions: { records: Array<Record<string, unknown>>; total: number; current: number; pageSize: number; pages: number }
}

export type CollectionTaskPage = {
  records: Array<{
    taskId: string
    totalWallets: number
    chainId: string
    token: string
    totalAmount: string
    plannedAmount: string
    actualAmount: string
    gasAmount: string
    gasCurrency: string | null
    successCount: number
    failCount: number
    status: string
    source: string | null
    createdAt: number
    updatedAt: number
    note: string | null
  }>
  total: number
  current: number
  pageSize: number
  pages: number
}

export type CollectionStrategy = {
  strategyId: string
  name: string
  chainId: string
  chainName: string
  token: string
  triggerAmount: string
  maxStorageAmount: string | null
  collectionMode: string
  maxWalletsPerTask: number
  intervalMinutes: number
  strategy: string
  maxGasFee: string | null
  status: string
  uiStatus: string
  enabled: boolean
  createdAt: number
  updatedAt: number
}

export type MusdStat = {
  walletAddress: string
  circulation: string
  totalMinted: string
  totalBurned: string
  pendingBurn: string
  holderCount: number
  agentRebate: string
  activityIssued: string
  settlement: { total: string; last7d: string; count: number; last7dCount: number; source: string }
  wallets: Array<{ type: string; walletName: string | null; address: string | null; balance: number | null; error: string | null; outflow7d: string; sharePercent: string | null }>
  safeheronStorage: string
  userWalletBalance: string
  unattributedBalance: string
  updatedAt: number
}

export type MusdHolder = {
  userId: string | null
  tradeAccountId: string | null
  walletAddress: string
  createdAt: number | null
  holdingAmount: string
  holdingPercent: string
  totalMinted: string
  totalBurned: string
}

export type MusdTask = {
  taskId: string
  ledgerFlowId: string | null
  relatedOrderId: string | null
  userId: string | null
  userAddress: string | null
  type: string
  uiType: string
  txHash: string | null
  executedAt: number | null
  amount: string
  status: string
  uiStatus: string
  createdAt: number
  updatedAt: number
}

export type GasMonitor = {
  accounts: Array<{ account: string; provider: string; balances: Array<{ coinKey: string; balance: string; metric?: string }>; error: string | null }>
  catfee: { balanceTrx: number | null; rechargeAddress: string | null; error: string | null }
  autoTopup: {
    global: boolean
    accounts: Array<{ accountKey: string; coinKey: string; override: boolean | null; topupAmount: string | null }>
  }
  rules: { available: boolean; reason?: string; records: Array<Record<string, unknown>> }
  alerts: { available: boolean; reason?: string; records: Array<Record<string, unknown>> }
  topups: { available: boolean; reason?: string; records: Array<Record<string, unknown>> }
  dataSources: Record<string, { available: boolean; error: string | null }>
  updatedAt: number
}

export type GasSpend = {
  range: { days: number; since: number; until: number }
  ownWallet: {
    total: string
    transactionCount: number
    byChain: Array<{ chainId: string; gasCurrency: string; amount: string; txCount: number }>
    byDay: Array<{ date: string; amount: string; txCount: number }>
    detailAvailable: boolean
  }
  serviceProvider: {
    todayUsd: string
    today: { privyGasSponsorshipUsd: string; catfeeUsd: string; tronsaveUsd: string }
    detailAvailable: boolean
    note: string
  }
  updatedAt: number
}

export async function getAssetStat() {
  return request<API.Response<AssetStatData>>('/api/trade-payment/paymentApi/assets/stat', { method: 'GET' })
}

export function exportAssetStat() {
  return request('/api/trade-payment/paymentApi/assets/stat/export', { method: 'GET', isExport: true })
}

export async function getPendingCreditSummary() {
  return request<API.Response<PendingCreditSummary>>('/api/trade-payment/paymentApi/pendingCredit/summary', { method: 'GET' })
}

export async function getPendingCreditGroups(params?: Record<string, unknown>) {
  return request<API.Response<{ records: PendingCreditGroup[]; total: number; current: number; pageSize: number; pages: number }>>('/api/trade-payment/paymentApi/pendingCredit/list', { method: 'GET', params })
}

export async function getPendingCreditDetail(params: { address: string; chainNetwork: string; token: string; current?: number; pageSize?: number }) {
  return request<API.Response<{ records?: Array<Record<string, unknown>> }>>('/api/trade-payment/paymentApi/pendingCredit/detail', { method: 'GET', params })
}

export function exportPendingCredit(params?: Record<string, unknown>) {
  return request('/api/trade-payment/paymentApi/pendingCredit/export', { method: 'GET', params, isExport: true })
}

export async function manualCredit(body: {
  tradeAccountId: string
  amount: string
  refTxHash: string
  tokenId: string
  chainId: string
  note?: string
}) {
  return request<API.Response>('/api/trade-payment/paymentApi/musd/manual-credit', { method: 'POST', data: body })
}

export async function getPendingCollections(params?: Record<string, unknown>) {
  return request<API.Response<{ records: PendingCollectionItem[]; total: number; current: number; pageSize: number; pages: number; scannedAt?: number }>>('/api/trade-payment/paymentApi/collection/pendingList', { method: 'GET', params })
}

export async function manualCollect(body: { rows: Array<{ address: string; chainId: string; token: string }> }) {
  return request<API.Response>('/api/trade-payment/paymentApi/collection/manualCollect', { method: 'POST', data: body })
}

export async function getCollectionTasks(params?: Record<string, unknown>) {
  return request<API.Response<CollectionTaskPage>>('/api/trade-payment/paymentApi/collection/taskList', { method: 'GET', params })
}

export async function getCollectionTaskDetail(params: { taskId: string; current?: number; pageSize?: number }) {
  return request<API.Response<CollectionTaskDetail>>('/api/trade-payment/paymentApi/collection/taskDetail', { method: 'GET', params })
}

export async function getCollectionStrategies() {
  return request<API.Response<{ records: CollectionStrategy[]; total: number }>>('/api/trade-payment/paymentApi/collection/strategy/list', { method: 'GET' })
}

export async function saveCollectionStrategy(body: Record<string, unknown>) {
  return request<API.Response<{ strategyId: string }>>('/api/trade-payment/paymentApi/collection/strategy/save', { method: 'POST', data: body })
}

export async function updateCollectionStrategy(body: Record<string, unknown>) {
  return request<API.Response>('/api/trade-payment/paymentApi/collection/strategy/update', { method: 'POST', data: body })
}

export async function toggleCollectionStrategy(body: { strategyId: string; action: 'enable' | 'disable' }) {
  return request<API.Response>('/api/trade-payment/paymentApi/collection/strategy/toggle', { method: 'POST', data: body })
}

export async function getMusdStat() {
  return request<API.Response<MusdStat>>('/api/trade-payment/paymentApi/assets/musd', { method: 'GET' })
}

export async function getMusdTransactions(params?: Record<string, unknown>) {
  return request<API.Response<{ records: Array<Record<string, unknown>>; total: number; current: number; pageSize: number; pages: number }>>('/api/trade-payment/paymentApi/assets/musd/transactions', { method: 'GET', params })
}

export async function getMusdHolders(params?: Record<string, unknown>) {
  return request<API.Response<{ records: MusdHolder[]; total: number; current: number; pageSize: number; pages: number }>>('/api/trade-payment/paymentApi/assets/musd/holders', { method: 'GET', params })
}

export async function getMusdTasks(params?: Record<string, unknown>) {
  return request<API.Response<{ records: MusdTask[]; total: number; current: number; pageSize: number; pages: number }>>('/api/trade-payment/paymentApi/musd/taskList', { method: 'GET', params })
}

export async function getGasMonitor() {
  return request<API.Response<GasMonitor>>('/api/trade-payment/paymentApi/gas/monitor', { method: 'GET' })
}

export async function saveGasMonitorRule(body: Record<string, unknown>) {
  return request<API.Response>('/api/trade-payment/paymentApi/gas/monitor/rule/save', { method: 'POST', data: body })
}

export async function saveAutoTopupSetting(body: {
  accountKey: 'activation' | 'catfee'
  coinKey: 'TRX'
  autoTopupEnabled: boolean
  topupAmount?: string
}) {
  return request<API.Response>('/api/trade-payment/paymentApi/gas/monitor/auto-topup/save', { method: 'POST', data: body })
}

export async function manualGasTopUp(body: {
  target: 'activation' | 'catfee'
  coinKey: 'TRX'
  amount: string
  note?: string
}, operatorToken: string, idempotencyKey: string) {
  return request<API.Response>('/api/trade-payment/paymentApi/gas/monitor/topup', {
    method: 'POST',
    data: body,
    headers: {
      'X-Operator-Token': operatorToken,
      'X-Idempotency-Key': idempotencyKey,
    },
  })
}

export async function getGasSpend(params?: { days?: number }) {
  return request<API.Response<GasSpend>>('/api/trade-payment/paymentApi/gas/spend', { method: 'GET', params })
}
