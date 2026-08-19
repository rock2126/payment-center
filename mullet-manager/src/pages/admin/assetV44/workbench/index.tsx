import { ProCard, StatisticCard } from '@ant-design/pro-components'
import { useRequest } from 'ahooks'
import { Alert, Button, Form, Input, InputNumber, Modal, Space, Table, Tag, Tabs, Typography, message } from 'antd'
import { useMemo, useState } from 'react'

import PageContainer from '@/components/Admin/PageContainer'
import {
  getAssetStat,
  exportAssetStat,
  getCollectionStrategies,
  getCollectionTaskDetail,
  getCollectionTasks,
  getGasMonitor,
  getGasSpend,
  getMusdStat,
  getMusdHolders,
  getMusdTasks,
  getMusdTransactions,
  exportPendingCredit,
  getPendingCollections,
  getPendingCreditDetail,
  getPendingCreditGroups,
  getPendingCreditSummary,
  manualGasTopUp,
  manualCredit,
  manualCollect,
  saveAutoTopupSetting,
  saveGasMonitorRule,
  saveCollectionStrategy,
  toggleCollectionStrategy,
  updateCollectionStrategy,
  type AssetStatData,
  type CollectionStrategy,
  type GasMonitor,
  type GasSpend,
  type MusdStat
} from '@/services/api/assetV44'

const money = (value?: string | number | null) => (value == null ? '--' : `${value} USD`)
const time = (value?: number | null) => (value ? new Date(value).toLocaleString() : '--')

function AssetOverview() {
  const { data, loading, run } = useRequest(getAssetStat)
  const stat = data?.data as AssetStatData | undefined
  const sourceWarnings = useMemo(
    () => Object.entries(stat?.dataSources || {}).filter(([, source]) => source.available === false),
    [stat]
  )

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      {sourceWarnings.length > 0 && (
        <Alert
          type="warning"
          showIcon
          message="部分资产来源尚未接入"
          description={sourceWarnings.map(([name, source]) => `${name}: ${source.reason || source.error || 'unavailable'}`).join('；')}
        />
      )}
      <ProCard loading={loading} gutter={16} wrap>
        <StatisticCard statistic={{ title: '真实 U 储备', value: money(stat?.summary.realUReserve) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
        <StatisticCard statistic={{ title: '用户持有 MUSD', value: money(stat?.summary.userMusdLiability) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
        <StatisticCard statistic={{ title: '待归集', value: money(stat?.summary.pendingCollection) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
        <StatisticCard statistic={{ title: '储备覆盖率', value: stat?.summary.reserveCoverageRate || '--' }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
      </ProCard>
      <ProCard title="钱包资产明细" extra={<Space><Button onClick={() => run()}>刷新</Button><Button onClick={() => exportAssetStat()}>导出趋势 CSV</Button></Space>} loading={loading}>
        <Table
          rowKey="walletId"
          pagination={false}
          dataSource={stat?.wallets || []}
          columns={[
            { title: '分组', dataIndex: 'group', render: (value) => value === 'collection' ? '归集钱包' : '出金热钱包' },
            { title: '钱包', dataIndex: 'walletName', render: (value, row) => <Space direction="vertical" size={0}><span>{value || row.walletId}</span><Typography.Text type="secondary">{row.address}</Typography.Text></Space> },
            { title: '托管方', dataIndex: 'custody' },
            { title: '持仓明细', dataIndex: 'balances', render: (balances: AssetStatData['wallets'][number]['balances']) => balances.length ? balances.map((item) => <Tag key={`${item.chainId}-${item.token}`}>{item.chainId} {item.token}: {item.balance}</Tag>) : '--' },
            { title: '折合 USD', dataIndex: 'totalUsd', render: (value) => money(value.toFixed(4)) },
            { title: '状态', dataIndex: 'error', render: (value) => value ? <Tag color="warning">查询失败</Tag> : <Tag color="success">已同步</Tag> }
          ]}
        />
      </ProCard>
      <ProCard title="按链 + 币种分布" loading={loading}>
        <Table
          rowKey={(row) => `${row.category}-${row.chainId}-${row.token}`}
          pagination={false}
          dataSource={stat?.distribution || []}
          columns={[{ title: '分类', dataIndex: 'category' }, { title: '链', dataIndex: 'chainId' }, { title: '币种', dataIndex: 'token' }, { title: '金额 USD', dataIndex: 'amountUsd', render: money }, { title: '来源', dataIndex: 'source' }]}
        />
      </ProCard>
      <ProCard title="近 14 日资产趋势" loading={loading}>
        {stat?.trend.available ? <Table rowKey="date" pagination={false} dataSource={stat.trend.records as Array<Record<string, string>>} columns={[{ title: '日期', dataIndex: 'date' }, { title: '真实 U 储备', dataIndex: 'realUReserve', render: money }, { title: '待归集', dataIndex: 'pendingCollection', render: money }, { title: '用户 MUSD', dataIndex: 'userMusdLiability', render: money }, { title: '覆盖率', dataIndex: 'reserveCoverageRate', render: (value) => value ? `${value}%` : '--' }]} /> : <Alert type="info" showIcon message="暂无 14 日快照，首次接入后按日积累真实数据。" />}
      </ProCard>
    </Space>
  )
}

function CollectionView() {
  const pendingRequest = useRequest(() => getPendingCollections({ current: 1, pageSize: 100, refresh: 1 }))
  const taskRequest = useRequest(() => getCollectionTasks({ current: 1, pageSize: 50 }))
  const strategyRequest = useRequest(getCollectionStrategies)
  const taskDetailRequest = useRequest(getCollectionTaskDetail, { manual: true })
  const [selectedRows, setSelectedRows] = useState<Array<{ address: string; chainId: string; token: string }>>([])
  const [taskDetailOpen, setTaskDetailOpen] = useState(false)
  const [strategyOpen, setStrategyOpen] = useState(false)
  const [editingStrategy, setEditingStrategy] = useState<CollectionStrategy | null>(null)
  const [strategyForm] = Form.useForm()
  const strategies = (strategyRequest.data?.data?.records || []) as CollectionStrategy[]
  const tasks = taskRequest.data?.data?.records || []
  const pending = pendingRequest.data?.data?.records || []

  const toggle = async (strategy: CollectionStrategy) => {
    await toggleCollectionStrategy({ strategyId: strategy.strategyId, action: strategy.enabled ? 'disable' : 'enable' })
    message.success(strategy.enabled ? '策略已禁用' : '策略已启用')
    strategyRequest.run()
  }

  const runManualCollect = async () => {
    if (!selectedRows.length) return
    const result = await manualCollect({ rows: selectedRows })
    if (result.success === false) return
    message.success('归集任务已创建')
    setSelectedRows([])
    pendingRequest.run()
    taskRequest.run()
  }

  const openStrategy = (strategy?: CollectionStrategy) => {
    setEditingStrategy(strategy || null)
    strategyForm.setFieldsValue(strategy ? {
      ...strategy,
      triggerAmount: Number(strategy.triggerAmount),
      maxStorageAmount: strategy.maxStorageAmount == null ? undefined : Number(strategy.maxStorageAmount),
      maxGasFee: strategy.maxGasFee == null ? undefined : Number(strategy.maxGasFee),
    } : { collectionMode: 'single', maxWalletsPerTask: 20, intervalMinutes: 3, enabled: true })
    setStrategyOpen(true)
  }

  const saveStrategy = async () => {
    const values = await strategyForm.validateFields()
    const result = editingStrategy
      ? await updateCollectionStrategy({ ...values, strategyId: editingStrategy.strategyId })
      : await saveCollectionStrategy(values)
    if (result.success === false) return
    message.success(editingStrategy ? '策略已更新' : '策略已创建')
    setStrategyOpen(false)
    strategyRequest.run()
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <ProCard title="待归集地址" extra={<Space><Button onClick={() => pendingRequest.run()}>刷新</Button><Button type="primary" disabled={!selectedRows.length} onClick={runManualCollect}>手动归集 ({selectedRows.length})</Button></Space>} loading={pendingRequest.loading}>
        <Table
          rowKey={(row) => `${row.address}-${row.chainId}-${row.token}`}
          rowSelection={{
            selectedRowKeys: selectedRows.map((row) => `${row.address}-${row.chainId}-${row.token}`),
            onChange: (_, rows) => setSelectedRows(rows.map((row) => ({ address: row.address, chainId: row.chainId, token: row.token })))
          }}
          pagination={false}
          dataSource={pending}
          columns={[
            { title: '用户 / 账户', render: (_, row) => `${row.userId} / ${row.tradeAccountId}` },
            { title: '收款地址', dataIndex: 'address', ellipsis: true },
            { title: '链 / 币种', render: (_, row) => `${row.chainId} / ${row.token}` },
            { title: '待归集余额', dataIndex: 'pendingAmount' },
            { title: '来源', dataIndex: 'source' },
            { title: '最近入账', dataIndex: 'lastDepositAt', render: time }
          ]}
        />
      </ProCard>
      <ProCard title="归集策略" extra={<Button type="primary" onClick={() => openStrategy()}>新建策略</Button>} loading={strategyRequest.loading}>
        <Table rowKey="strategyId" pagination={false} dataSource={strategies} columns={[
          { title: '策略名称', dataIndex: 'name' },
          { title: '链 / 币种', render: (_, row) => `${row.chainId} / ${row.token}` },
          { title: '归集阈值', dataIndex: 'triggerAmount' },
          { title: '单地址最高存储值', dataIndex: 'maxStorageAmount', render: (value) => value || '不启用立即归集' },
          { title: '任务周期', dataIndex: 'intervalMinutes', render: (value) => `${value} 分钟` },
          { title: 'Gas 上限', dataIndex: 'maxGasFee', render: (value) => value || '--' },
          { title: '状态', dataIndex: 'uiStatus', render: (value, row) => <Tag color={row.enabled ? 'success' : 'default'}>{value}</Tag> },
          { title: '操作', render: (_, row) => <Space><Button size="small" onClick={() => openStrategy(row)}>编辑</Button><Button size="small" onClick={() => toggle(row)}>{row.enabled ? '禁用' : '启用'}</Button></Space> }
        ]} />
      </ProCard>
      <Modal title={editingStrategy ? '编辑归集策略' : '新建归集策略'} open={strategyOpen} onCancel={() => setStrategyOpen(false)} onOk={saveStrategy} destroyOnClose>
        <Form form={strategyForm} layout="vertical">
          <Form.Item name="name" label="策略名称" rules={[{ required: true }]}><Input /></Form.Item>
          <Space style={{ display: 'flex' }}>
            <Form.Item name="chainId" label="链" rules={[{ required: true }]}><Input placeholder="SOL / ETH / BSC / TRON" /></Form.Item>
            <Form.Item name="token" label="币种" rules={[{ required: true }]}><Input placeholder="USDC / USDT" /></Form.Item>
          </Space>
          <Space style={{ display: 'flex' }}>
            <Form.Item name="triggerAmount" label="归集阈值"><InputNumber min={0} /></Form.Item>
            <Form.Item name="maxStorageAmount" label="单地址最高存储值"><InputNumber min={0} /></Form.Item>
          </Space>
          <Space style={{ display: 'flex' }}>
            <Form.Item name="maxWalletsPerTask" label="单批最大钱包数"><InputNumber min={1} /></Form.Item>
            <Form.Item name="intervalMinutes" label="周期（分钟）"><InputNumber min={1} /></Form.Item>
            <Form.Item name="maxGasFee" label="Gas 上限"><InputNumber min={0} /></Form.Item>
          </Space>
        </Form>
      </Modal>
      <ProCard title="归集批次" loading={taskRequest.loading}>
        <Table rowKey="taskId" pagination={false} dataSource={tasks} columns={[
          { title: '批次号', dataIndex: 'taskId' },
          { title: '链 / 币种', render: (_, row) => `${row.chainId} / ${row.token}` },
          { title: '钱包数', dataIndex: 'totalWallets' },
          { title: '成功 / 失败', render: (_, row) => `${row.successCount} / ${row.failCount}` },
          { title: '计划金额', dataIndex: 'plannedAmount' },
          { title: '实际金额', dataIndex: 'actualAmount' },
          { title: 'Gas 成本', render: (_, row) => `${row.gasAmount} ${row.gasCurrency || ''}` },
          { title: '状态', dataIndex: 'status' },
          { title: '计划时间', dataIndex: 'createdAt', render: time },
          { title: '备注', dataIndex: 'note', render: (value) => value || '--' },
          { title: '详情', render: (_, row) => <Button size="small" onClick={() => { taskDetailRequest.run({ taskId: row.taskId, current: 1, pageSize: 50 }); setTaskDetailOpen(true) }}>查看</Button> }
        ]} />
      </ProCard>
      <Modal title="归集任务详情" open={taskDetailOpen} width={1000} onCancel={() => setTaskDetailOpen(false)} footer={null}>
        <Table
          loading={taskDetailRequest.loading}
          rowKey={(row) => String(row.txId || row.txHash)}
          pagination={false}
          dataSource={taskDetailRequest.data?.data?.transactions?.records || []}
          columns={[{ title: 'TxHash', dataIndex: 'txHash' }, { title: '来源地址', dataIndex: 'fromAddress' }, { title: '金额', dataIndex: 'amount' }, { title: 'Gas', dataIndex: 'gasFee' }, { title: '状态', dataIndex: 'uiStatus' }]}
        />
      </Modal>
    </Space>
  )
}

function PendingCreditView() {
  const { data, loading, run } = useRequest(getPendingCreditSummary)
  const groupRequest = useRequest(() => getPendingCreditGroups({ current: 1, pageSize: 100 }))
  const detailRequest = useRequest(getPendingCreditDetail, { manual: true })
  const [detailOpen, setDetailOpen] = useState(false)
  const [crediting, setCrediting] = useState<string | null>(null)
  const records = data?.data?.records || []
  const groups = groupRequest.data?.data?.records || []
  const runManualCredit = async (row: Record<string, unknown>) => {
    const depositTxHash = String(row.depositTxHash || '')
    const tradeAccountId = String(row.tradeAccountId || '')
    const amount = Number.parseFloat(String(row.amount || '0'))
    if (!depositTxHash || !tradeAccountId || !(amount > 0)) return
    setCrediting(depositTxHash)
    try {
      const result = await manualCredit({
        tradeAccountId,
        amount: String(Math.round(amount * 1_000_000)),
        refTxHash: depositTxHash,
        tokenId: String(row.coinKey || `${row.chainNetwork}_${row.token || 'USDC'}`),
        chainId: String(row.chainId || row.chainNetwork || 'SOL'),
        note: 'V4.4 待上账明细手动上账'
      })
      if (result.success !== false) {
        message.success('manual-credit 已提交')
        detailRequest.run({ address: String(row.toAddress || row.address || ''), chainNetwork: String(row.chainNetwork || ''), token: String(row.token || ''), current: 1, pageSize: 50 })
      }
    } finally {
      setCrediting(null)
    }
  }
  const total = data?.data?.total
  return <ProCard title="待上账明细" extra={<Space><Button onClick={() => { run(); groupRequest.run() }}>刷新</Button><Button onClick={() => exportPendingCredit()}>导出</Button></Space>} loading={loading || groupRequest.loading}>
    <Alert type="info" showIcon message="低于链 + 币种最低上账额的入金暂不计入用户余额，累计达标后自动上账。" style={{ marginBottom: 16 }} />
    {total && <ProCard gutter={16} wrap style={{ marginBottom: 16 }}>
      <StatisticCard statistic={{ title: '待上账额（USD）', value: money(total.pendingAmount) }} colSpan={{ xs: 24, sm: 8 }} />
      <StatisticCard statistic={{ title: '收款地址数', value: total.addressCount }} colSpan={{ xs: 24, sm: 8 }} />
      <StatisticCard statistic={{ title: '关联链上订单', value: total.pendingCount }} colSpan={{ xs: 24, sm: 8 }} />
    </ProCard>}
    <Table rowKey="label" pagination={false} dataSource={records} columns={[
      { title: '链网络', dataIndex: 'chainNetwork' },
      { title: '币种', dataIndex: 'token' },
      { title: '待上账金额', dataIndex: 'pendingAmount', render: money },
      { title: '收款地址数', dataIndex: 'addressCount' },
      { title: '关联订单数', dataIndex: 'pendingCount' }
    ]} />
    <Typography.Title level={5} style={{ marginTop: 24 }}>收款地址分组</Typography.Title>
    <Table rowKey={(row) => `${row.address}-${row.chainNetwork}-${row.token}`} pagination={false} dataSource={groups} columns={[
      { title: '交易账户ID', dataIndex: 'tradeAccountId' },
      { title: '收款地址', dataIndex: 'address', ellipsis: true },
      { title: '链网络', dataIndex: 'chainNetwork' },
      { title: '币种', dataIndex: 'token' },
      { title: '待上账金额', dataIndex: 'pendingAmount', render: money },
      { title: '进度', render: (_, row) => row.minThreshold > 0 ? `${row.progressPercent}% · 差 ${row.differenceToMin}` : '--' },
      { title: '订单数', dataIndex: 'orderCount' },
      { title: '最后更新时间', dataIndex: 'lastUpdated', render: time },
      { title: '详情', render: (_, row) => <Button size="small" onClick={() => { detailRequest.run({ address: row.address, chainNetwork: row.chainNetwork, token: row.token, current: 1, pageSize: 50 }); setDetailOpen(true) }}>查看</Button> }
    ]} />
    <Modal title="待上账关联明细" open={detailOpen} width={1000} onCancel={() => setDetailOpen(false)} footer={null}>
      <Table loading={detailRequest.loading} rowKey={(row) => String(row.id || row.depositTxHash)} pagination={false} dataSource={detailRequest.data?.data?.records || []} columns={[{ title: '入金 TxHash', dataIndex: 'depositTxHash' }, { title: 'MUSD TxHash', dataIndex: 'musdTxHash' }, { title: '账户', dataIndex: 'tradeAccountId' }, { title: '金额', dataIndex: 'amount' }, { title: '状态', dataIndex: 'uiStatus' }, { title: '操作', render: (_, row) => <Button size="small" type="primary" loading={crediting === row.depositTxHash} disabled={row.musdIssued === 0 || !row.depositTxHash || !row.tradeAccountId} onClick={() => runManualCredit(row)}>手动上账</Button> }]} />
    </Modal>
  </ProCard>
}

function MusdView() {
  const statRequest = useRequest(getMusdStat)
  const txRequest = useRequest(() => getMusdTransactions({ current: 1, pageSize: 50 }))
  const holderRequest = useRequest(() => getMusdHolders({ current: 1, pageSize: 100 }))
  const taskRequest = useRequest(() => getMusdTasks({ current: 1, pageSize: 100 }))
  const stat = statRequest.data?.data as MusdStat | undefined
  const txData = txRequest.data?.data as { records?: Array<Record<string, unknown>> } | undefined
  return <Space direction="vertical" size={16} style={{ width: '100%' }}>
    <ProCard loading={statRequest.loading} gutter={16} wrap>
      <StatisticCard statistic={{ title: '流通量', value: money(stat?.circulation) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
      <StatisticCard statistic={{ title: 'Safeheron 存量', value: money(stat?.safeheronStorage) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
      <StatisticCard statistic={{ title: '用户持有', value: money(stat?.userWalletBalance) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
      <StatisticCard statistic={{ title: '交易结算累计', value: money(stat?.settlement.total) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
    </ProCard>
    <ProCard title="MUSD 钱包明细" loading={statRequest.loading}>
      <Table rowKey="type" pagination={false} dataSource={stat?.wallets || []} columns={[{ title: '钱包', dataIndex: 'walletName' }, { title: '用途', dataIndex: 'type' }, { title: '余额', dataIndex: 'balance', render: money }, { title: '占 Safeheron 存储', dataIndex: 'sharePercent', render: (value) => value != null ? `${value}%` : '--' }, { title: '近 7 日出账', dataIndex: 'outflow7d', render: money }, { title: '状态', dataIndex: 'error', render: (value) => value || '已同步' }]} />
    </ProCard>
    <Tabs items={[
      { key: 'transactions', label: '交易明细', children: <ProCard loading={txRequest.loading}><Table rowKey={(row) => String(row.signature)} pagination={false} dataSource={txData?.records || []} columns={[{ title: 'TxHash', dataIndex: 'signature' }, { title: '类型', dataIndex: 'uiType' }, { title: '数量', dataIndex: 'amount', render: money }, { title: 'Memo', dataIndex: 'memo', ellipsis: true }, { title: '状态', dataIndex: 'uiStatus' }, { title: '时间', dataIndex: 'tradedAt', render: time }]} /></ProCard> },
      { key: 'holders', label: '持有列表', children: <ProCard loading={holderRequest.loading}><Table rowKey="walletAddress" pagination={false} dataSource={holderRequest.data?.data?.records || []} columns={[{ title: '用户', dataIndex: 'userId', render: (value) => value || <Tag color="warning">未归属</Tag> }, { title: '钱包地址', dataIndex: 'walletAddress', ellipsis: true }, { title: '持仓量', dataIndex: 'holdingAmount', render: money }, { title: '占比', dataIndex: 'holdingPercent', render: (value) => `${value}%` }, { title: '累计发放', dataIndex: 'totalMinted', render: money }, { title: '累计回收', dataIndex: 'totalBurned', render: money }]} /></ProCard> },
      { key: 'tasks', label: '发放 / 回收任务', children: <ProCard loading={taskRequest.loading}><Table rowKey="taskId" pagination={false} dataSource={taskRequest.data?.data?.records || []} columns={[{ title: '任务', dataIndex: 'taskId' }, { title: '类型', dataIndex: 'uiType' }, { title: '用户', dataIndex: 'userId' }, { title: '关联单号', dataIndex: 'relatedOrderId' }, { title: '金额', dataIndex: 'amount', render: money }, { title: 'TxHash', dataIndex: 'txHash' }, { title: '状态', dataIndex: 'uiStatus' }, { title: '时间', dataIndex: 'executedAt', render: time }]} /></ProCard> }
    ]} />
  </Space>
}

function GasView() {
  const monitorRequest = useRequest(getGasMonitor)
  const spendRequest = useRequest(() => getGasSpend({ days: 30 }))
  const monitor = monitorRequest.data?.data as GasMonitor | undefined
  const spend = spendRequest.data?.data as GasSpend | undefined
  const [ruleOpen, setRuleOpen] = useState(false)
  const [topupOpen, setTopupOpen] = useState(false)
  const [topupTarget, setTopupTarget] = useState<'activation' | 'catfee'>('activation')
  const [autoTopupOpen, setAutoTopupOpen] = useState(false)
  const [ruleForm] = Form.useForm()
  const [topupForm] = Form.useForm()
  const [autoTopupForm] = Form.useForm()
  const saveRule = async () => {
    const values = await ruleForm.validateFields()
    const result = await saveGasMonitorRule(values)
    if (result.success !== false) {
      message.success('Gas 规则已保存')
      setRuleOpen(false)
      monitorRequest.run()
    }
  }
  const submitTopUp = async () => {
    const values = await topupForm.validateFields()
    const operatorToken = String(values.operatorToken).trim()
    if (!operatorToken) return
    const result = await manualGasTopUp({
      target: topupTarget,
      coinKey: 'TRX',
      amount: String(values.amount),
      note: values.note ? String(values.note) : undefined,
    }, operatorToken, `ui-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    if (result.success !== false) {
      message.success('补水请求已提交')
      setTopupOpen(false)
      topupForm.resetFields()
      monitorRequest.run()
    }
  }
  const openTopUp = (target: 'activation' | 'catfee') => {
    setTopupTarget(target)
    topupForm.resetFields()
    setTopupOpen(true)
  }
  const openAutoTopup = () => {
    const existing = monitor?.autoTopup.accounts.find((a) => a.accountKey === 'catfee')
    autoTopupForm.setFieldsValue({ autoTopupEnabled: existing?.override ?? false, topupAmount: existing?.topupAmount ? Number(existing.topupAmount) : undefined })
    setAutoTopupOpen(true)
  }
  const submitAutoTopup = async () => {
    const values = await autoTopupForm.validateFields()
    const result = await saveAutoTopupSetting({
      accountKey: 'catfee',
      coinKey: 'TRX',
      autoTopupEnabled: Boolean(values.autoTopupEnabled),
      topupAmount: values.topupAmount != null ? String(values.topupAmount) : undefined,
    })
    if (result.success !== false) {
      message.success('自动补水设置已保存')
      setAutoTopupOpen(false)
      monitorRequest.run()
    }
  }
  return <Space direction="vertical" size={16} style={{ width: '100%' }}>
    <ProCard title="Gas 监控" loading={monitorRequest.loading}>
      <Alert type="info" showIcon message={`实时余额、P1/P2 规则、告警历史和补水审计均来自后端持久化数据。全局自动补水开关：${monitor?.autoTopup.global ? '开启' : '关闭'}（仅 CatFee 支持自动补水；Activation Gas Wallet 仅人工补水）。`} style={{ marginBottom: 16 }} />
      <Table rowKey="account" pagination={false} dataSource={monitor?.accounts || []} columns={[{ title: '账户', dataIndex: 'account' }, { title: '服务方', dataIndex: 'provider' }, { title: '余额', dataIndex: 'balances', render: (balances) => balances?.map((item: { coinKey: string; balance: string }) => <Tag key={item.coinKey}>{item.coinKey}: {item.balance}</Tag>) || '--' }, { title: '状态', dataIndex: 'error', render: (value) => value ? <Tag color="warning">{value}</Tag> : <Tag color="success">正常</Tag> }, { title: '操作', render: (_, row) => {
        if (row.account === 'catfee') return <Space><Button size="small" onClick={() => openTopUp('catfee')}>补水</Button><Button size="small" onClick={openAutoTopup}>自动补水设置</Button></Space>
        if (row.account === 'safeheron_activation_gas_wallet') return <Button size="small" onClick={() => openTopUp('activation')}>补水</Button>
        return null
      } }]} />
      <Typography.Title level={5} style={{ marginTop: 24 }}>P1 / P2 规则</Typography.Title>
      <Table rowKey="id" pagination={false} dataSource={monitor?.rules.records || []} columns={[{ title: '账户', dataIndex: 'accountName' }, { title: '币种', dataIndex: 'coinKey' }, { title: 'P1', render: (_, row) => `${row.p1Operator} ${row.p1Threshold}` }, { title: 'P2', render: (_, row) => `${row.p2Operator} ${row.p2Threshold}` }, { title: '负责人', dataIndex: 'responsible' }, { title: '操作', render: (_, row) => <Button size="small" onClick={() => { ruleForm.setFieldsValue(row); setRuleOpen(true) }}>编辑</Button> }]} />
      <Typography.Title level={5} style={{ marginTop: 24 }}>告警记录</Typography.Title>
      <Table rowKey="id" pagination={false} dataSource={monitor?.alerts.records || []} columns={[{ title: '账户', dataIndex: 'accountName' }, { title: '等级', dataIndex: 'level' }, { title: '触发条件', dataIndex: 'condition' }, { title: '状态', dataIndex: 'status' }, { title: '触发时间', dataIndex: 'triggeredAt', render: time }]} />
      <Typography.Title level={5} style={{ marginTop: 24 }}>补水记录</Typography.Title>
      <Table rowKey="id" pagination={false} dataSource={monitor?.topups.records || []} columns={[{ title: '账户', dataIndex: 'accountName' }, { title: '币种', dataIndex: 'coinKey' }, { title: '金额', dataIndex: 'amount' }, { title: '方式', dataIndex: 'method' }, { title: '操作人', dataIndex: 'operator' }, { title: '时间', dataIndex: 'createdAt', render: time }]} />
      <Button onClick={() => { ruleForm.resetFields(); setRuleOpen(true) }}>新增 Gas 规则</Button>
      <Modal title="Gas P1/P2 规则" open={ruleOpen} onCancel={() => setRuleOpen(false)} onOk={saveRule} destroyOnClose>
        <Form form={ruleForm} layout="vertical">
          <Form.Item name="accountKey" label="账户 Key" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="accountName" label="账户名称" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="provider" label="服务方" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="coinKey" label="币种" rules={[{ required: true }]}><Input /></Form.Item>
          <Space style={{ display: 'flex' }}><Form.Item name="p1Threshold" label="P1 阈值"><Input /></Form.Item><Form.Item name="p1Operator" label="P1 运算符"><Input placeholder="lte / gte_percent" /></Form.Item></Space>
          <Space style={{ display: 'flex' }}><Form.Item name="p2Threshold" label="P2 阈值"><Input /></Form.Item><Form.Item name="p2Operator" label="P2 运算符"><Input placeholder="lte / gte_percent" /></Form.Item></Space>
          <Form.Item name="responsible" label="负责人"><Input /></Form.Item>
        </Form>
      </Modal>
      <Modal title={`${topupTarget === 'activation' ? 'Activation Gas Wallet' : 'CatFee'} 手动补水`} open={topupOpen} onCancel={() => setTopupOpen(false)} onOk={submitTopUp} destroyOnClose>
        <Form form={topupForm} layout="vertical">
          <Form.Item label="目标"><Typography.Text>{topupTarget === 'activation' ? 'Safeheron Activation Gas Wallet' : 'CatFee'}</Typography.Text></Form.Item>
          <Form.Item name="amount" label="补水金额（TRX）" rules={[{ required: true }, { pattern: /^(?:0|[1-9]\d*)(?:\.\d+)?$/, message: '请输入十进制正数' }]}><Input /></Form.Item>
          <Form.Item name="operatorToken" label="操作员 Token" rules={[{ required: true }]}><Input.Password autoComplete="off" /></Form.Item>
          <Form.Item name="note" label="备注"><Input /></Form.Item>
        </Form>
      </Modal>
      <Modal title="CatFee 自动补水设置" open={autoTopupOpen} onCancel={() => setAutoTopupOpen(false)} onOk={submitAutoTopup} destroyOnClose>
        <Form form={autoTopupForm} layout="vertical">
          <Form.Item name="autoTopupEnabled" label="开启自动补水" valuePropName="checked"><Input type="checkbox" /></Form.Item>
          <Form.Item name="topupAmount" label="单次补水目标值（TRX，可选）"><InputNumber min={0} style={{ width: '100%' }} /></Form.Item>
        </Form>
      </Modal>
    </ProCard>
    <ProCard title="Gas 消耗" loading={spendRequest.loading}>
      <StatisticCard statistic={{ title: '自有钱包交易笔数', value: spend?.ownWallet.transactionCount || 0 }} />
      <Typography.Paragraph>服务方今日消耗：{spend?.serviceProvider.todayUsd || '--'} USD；服务方不提供逐笔明细。</Typography.Paragraph>
      <Table rowKey="chainId" pagination={false} dataSource={spend?.ownWallet.byChain || []} columns={[{ title: '链', dataIndex: 'chainId' }, { title: 'Gas 币种', dataIndex: 'gasCurrency' }, { title: '消耗', dataIndex: 'amount' }, { title: '交易笔数', dataIndex: 'txCount' }]} />
    </ProCard>
  </Space>
}

export default function Workbench() {
  return <PageContainer icon="/img/emoji/12.png" pageBgColorMode="gray">
    <Typography.Title level={3}>资产管理 V4.4</Typography.Title>
    <Typography.Paragraph type="secondary">真实 U 储备、用户 MUSD 负债、归集、待上账与 Gas 运行状态。未接入的数据源不会用 Mock 数字填充。</Typography.Paragraph>
    <Tabs items={[
      { key: 'stat', label: '资产统计', children: <AssetOverview /> },
      { key: 'pending', label: '待上账', children: <PendingCreditView /> },
      { key: 'collection', label: '归集管理', children: <CollectionView /> },
      { key: 'musd', label: 'MUSD 管理', children: <MusdView /> },
      { key: 'gas', label: 'Gas 管理', children: <GasView /> }
    ]} />
  </PageContainer>
}
