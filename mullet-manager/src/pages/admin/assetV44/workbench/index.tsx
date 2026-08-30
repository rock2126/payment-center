import { ProCard, StatisticCard } from '@ant-design/pro-components'
import { useRequest } from 'ahooks'
import { Alert, Button, DatePicker, Form, Input, InputNumber, Modal, Select, Space, Switch, Table, Tag, Tabs, Typography, message } from 'antd'
import { useMemo, useState } from 'react'

import PageContainer from '@/components/Admin/PageContainer'
import {
  getAssetStat,
  getChannelAssets,
  getChannelOrders,
  exportAssetStat,
  getCollectionStrategies,
  getCollectionTaskDetail,
  getCollectionTasks,
  getCollectionConfirmedSummary,
  getGasMonitor,
  getGasSpend,
  getGasTransactions,
  getGasReconciliation,
  getGasSponsorshipQuota,
  getMusdStat,
  getMusdAutoTopup,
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
  saveGasSponsorshipQuota,
  saveCollectionStrategy,
  saveMusdAutoTopupRule,
  toggleCollectionStrategy,
  updateCollectionStrategy,
  type AssetStatData,
  type CollectionStrategy,
  type CollectionConfirmedSummary,
  type GasMonitor,
  type GasSpend,
  type MusdStat,
  type MusdAutoTopupOverview,
  type MusdAutoTopupRule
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
  const [channelFilters, setChannelFilters] = useState<Record<string, unknown>>({ current: 1, pageSize: 20 })
  const [orderFilters, setOrderFilters] = useState<Record<string, unknown>>({ current: 1, pageSize: 20 })
  const [channelForm] = Form.useForm()
  const [orderForm] = Form.useForm()
  const channelRequest = useRequest(() => getChannelAssets(channelFilters), { refreshDeps: [channelFilters] })
  const orderRequest = useRequest(() => getChannelOrders(orderFilters), { refreshDeps: [orderFilters] })
  const channelData = channelRequest.data?.data
  const orderData = orderRequest.data?.data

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
      <ProCard title="渠道商资产 / 配置直查" loading={channelRequest.loading}>
        <Alert type="info" showIcon message="以下数据直接查询 channel_configs、channel_token_configs，不使用接口缓存或预计算。" style={{ marginBottom: 16 }} />
        <Form form={channelForm} layout="inline" onFinish={(values) => setChannelFilters({ ...values, current: 1, pageSize: 20 })} style={{ marginBottom: 16 }}>
          <Form.Item name="channelName" label="渠道名称"><Input allowClear /></Form.Item>
          <Form.Item name="channelType" label="类型"><Select allowClear style={{ width: 150 }} options={[{ value: 'bridge', label: 'Bridge' }, { value: 'swap', label: 'Swap' }, { value: 'bridge_swap', label: 'Bridge + Swap' }]} /></Form.Item>
          <Form.Item name="isActive" label="状态"><Select allowClear style={{ width: 120 }} options={[{ value: 'true', label: '启用' }, { value: 'false', label: '停用' }]} /></Form.Item>
          <Button type="primary" htmlType="submit">查询</Button>
        </Form>
        <Table rowKey="channelId" pagination={{ current: channelData?.current || 1, pageSize: channelData?.pageSize || 20, total: channelData?.total || 0, onChange: (current, pageSize) => setChannelFilters((value) => ({ ...value, current, pageSize })) }} dataSource={channelData?.records || []} columns={[
          { title: '渠道', render: (_, row) => `${row.channelName} (${row.channelId})` },
          { title: '类型 / 接入', render: (_, row) => `${row.channelType} / ${row.integrationMode}` },
          { title: '费率', render: (_, row) => `${row.feeType}: ${row.feeRate}` },
          { title: '加价', render: (_, row) => row.markupEnabled ? `${row.markupType}: ${row.markupValue}` : '关闭' },
          { title: '支持链币', dataIndex: 'tokens', render: (tokens) => tokens.length ? tokens.map((item: { id: number; chainId: string; tokenSymbol: string; buyEnabled: boolean; sellEnabled: boolean }) => <Tag key={item.id}>{item.chainId}/{item.tokenSymbol} 买:{item.buyEnabled ? '开' : '关'} 卖:{item.sellEnabled ? '开' : '关'}</Tag>) : '--' },
          { title: '状态', dataIndex: 'isActive', render: (value) => <Tag color={value ? 'success' : 'default'}>{value ? '启用' : '停用'}</Tag> }
        ]} />
        <Typography.Title level={5} style={{ marginTop: 24 }}>渠道订单流水</Typography.Title>
        <Form form={orderForm} layout="inline" onFinish={(values) => setOrderFilters({ ...values, current: 1, pageSize: 20 })} style={{ marginBottom: 16 }}>
          <Form.Item name="channel" label="渠道"><Input allowClear /></Form.Item>
          <Form.Item name="channelOrderId" label="渠道订单号"><Input allowClear /></Form.Item>
          <Form.Item name="status" label="状态"><Select allowClear style={{ width: 130 }} options={['completed', 'failed', 'exception'].map((value) => ({ value, label: value }))} /></Form.Item>
          <Button type="primary" htmlType="submit">查询</Button>
        </Form>
        <Table rowKey="channelOrderId" loading={orderRequest.loading} dataSource={orderData?.records || []} pagination={{ current: orderData?.current || 1, pageSize: orderData?.pageSize || 20, total: orderData?.total || 0, onChange: (current, pageSize) => setOrderFilters((value) => ({ ...value, current, pageSize })) }} columns={[
          { title: '渠道订单号', dataIndex: 'channelOrderId' }, { title: '渠道', dataIndex: 'channel' },
          { title: '方向', render: (_, row) => `${row.fromChain}/${row.fromToken} → ${row.toChain}/${row.toToken}` },
          { title: '源金额', dataIndex: 'fromAmount' }, { title: '到账金额', dataIndex: 'toAmount' },
          { title: '状态', dataIndex: 'uiStatus' }, { title: '时间', dataIndex: 'createdAt', render: time }
        ]} />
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
  const [pendingParams, setPendingParams] = useState<Record<string, unknown>>({ current: 1, pageSize: 20, refresh: 1 })
  const [taskParams, setTaskParams] = useState<Record<string, unknown>>({ current: 1, pageSize: 20 })
  const [summaryParams, setSummaryParams] = useState<Record<string, unknown>>({})
  const [pendingForm] = Form.useForm()
  const [summaryForm] = Form.useForm()
  const pendingRequest = useRequest(() => getPendingCollections(pendingParams), { refreshDeps: [pendingParams] })
  const taskRequest = useRequest(() => getCollectionTasks(taskParams), { refreshDeps: [taskParams] })
  const summaryRequest = useRequest(() => getCollectionConfirmedSummary(summaryParams), { refreshDeps: [summaryParams] })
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
  const confirmed = summaryRequest.data?.data as CollectionConfirmedSummary | undefined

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
    } : { collectionMode: 'single', maxWalletsPerTask: 20, intervalMinutes: 1440, enabled: true })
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
      <ProCard title="归集统计" loading={summaryRequest.loading}>
        <Form form={summaryForm} layout="inline" onFinish={(values) => {
          const range = values.range
          setSummaryParams({ chainId: values.chainId, token: values.token, startTime: range?.[0]?.valueOf(), endTime: range?.[1]?.valueOf() })
        }} style={{ marginBottom: 16 }}>
          <Form.Item name="chainId" label="链"><Select allowClear style={{ width: 130 }} options={['SOL', 'ETH', 'BSC_BNB', 'TRON'].map((value) => ({ value, label: value }))} /></Form.Item>
          <Form.Item name="token" label="币种"><Select allowClear style={{ width: 120 }} options={['USDC', 'USDT', 'ETH', 'BNB', 'TRX'].map((value) => ({ value, label: value }))} /></Form.Item>
          <Form.Item name="range" label="时间"><DatePicker.RangePicker showTime /></Form.Item>
          <Button type="primary" htmlType="submit">查询</Button>
        </Form>
        <ProCard gutter={16} wrap>
          <StatisticCard statistic={{ title: '筛选区间已归集金额', value: confirmed?.selected.amount || '0.0000' }} colSpan={{ xs: 24, sm: 6 }} />
          <StatisticCard statistic={{ title: '筛选区间交易数', value: confirmed?.selected.transactionCount || 0 }} colSpan={{ xs: 24, sm: 6 }} />
          <StatisticCard statistic={{ title: '今日已归集金额', value: confirmed?.today.amount || '0.0000' }} colSpan={{ xs: 24, sm: 6 }} />
          <StatisticCard statistic={{ title: '今日钱包数', value: confirmed?.today.walletCount || 0 }} colSpan={{ xs: 24, sm: 6 }} />
        </ProCard>
        <Table rowKey={(row) => `${row.chainId}-${row.token}`} pagination={false} dataSource={confirmed?.byAsset || []} columns={[{ title: '链', dataIndex: 'chainId' }, { title: '币种', dataIndex: 'token' }, { title: '已确认金额', dataIndex: 'amount' }, { title: '交易数', dataIndex: 'transactionCount' }, { title: '钱包数', dataIndex: 'walletCount' }]} />
      </ProCard>
      <ProCard title="待归集地址" extra={<Space><Button onClick={() => pendingRequest.run()}>刷新</Button><Button type="primary" disabled={!selectedRows.length} onClick={runManualCollect}>手动归集 ({selectedRows.length})</Button></Space>} loading={pendingRequest.loading}>
        <Form form={pendingForm} layout="inline" onFinish={(values) => setPendingParams({ ...values, current: 1, pageSize: 20, refresh: 1 })} style={{ marginBottom: 16 }}>
          <Form.Item name="userId" label="用户"><Input allowClear /></Form.Item><Form.Item name="tradeAccountId" label="交易账户"><Input allowClear /></Form.Item>
          <Form.Item name="address" label="地址"><Input allowClear /></Form.Item>
          <Form.Item name="chainId" label="链"><Select allowClear style={{ width: 120 }} options={['SOL', 'ETH', 'BSC_BNB', 'TRON'].map((value) => ({ value, label: value }))} /></Form.Item>
          <Form.Item name="token" label="币种"><Select allowClear style={{ width: 120 }} options={['USDC', 'USDT', 'ETH', 'BNB', 'TRX'].map((value) => ({ value, label: value }))} /></Form.Item>
          <Button type="primary" htmlType="submit">查询</Button>
        </Form>
        <Table
          rowKey={(row) => `${row.address}-${row.chainId}-${row.token}`}
          rowSelection={{
            selectedRowKeys: selectedRows.map((row) => `${row.address}-${row.chainId}-${row.token}`),
            onChange: (_, rows) => setSelectedRows(rows.map((row) => ({ address: row.address, chainId: row.chainId, token: row.token })))
          }}
          pagination={{ current: pendingRequest.data?.data?.current || 1, pageSize: pendingRequest.data?.data?.pageSize || 20, total: pendingRequest.data?.data?.total || 0, onChange: (current, pageSize) => setPendingParams((value) => ({ ...value, current, pageSize, refresh: 0 })) }}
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
        <Table rowKey="taskId" pagination={{ current: taskRequest.data?.data?.current || 1, pageSize: taskRequest.data?.data?.pageSize || 20, total: taskRequest.data?.data?.total || 0, onChange: (current, pageSize) => setTaskParams((value) => ({ ...value, current, pageSize })) }} dataSource={tasks} columns={[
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
  const autoTopupRequest = useRequest(getMusdAutoTopup)
  const [txParams, setTxParams] = useState<Record<string, unknown>>({ current: 1, pageSize: 20 })
  const [holderParams, setHolderParams] = useState<Record<string, unknown>>({ current: 1, pageSize: 20 })
  const [musdTaskParams, setMusdTaskParams] = useState<Record<string, unknown>>({ current: 1, pageSize: 20 })
  const [txForm] = Form.useForm()
  const [holderForm] = Form.useForm()
  const [musdTaskForm] = Form.useForm()
  const [topupForm] = Form.useForm()
  const [topupOpen, setTopupOpen] = useState(false)
  const [editingTopup, setEditingTopup] = useState<MusdAutoTopupRule | null>(null)
  const txRequest = useRequest(() => getMusdTransactions(txParams), { refreshDeps: [txParams] })
  const holderRequest = useRequest(() => getMusdHolders(holderParams), { refreshDeps: [holderParams] })
  const taskRequest = useRequest(() => getMusdTasks(musdTaskParams), { refreshDeps: [musdTaskParams] })
  const stat = statRequest.data?.data as MusdStat | undefined
  const autoTopup = autoTopupRequest.data?.data as MusdAutoTopupOverview | undefined
  const txData = txRequest.data?.data
  const walletLabel: Record<string, string> = {
    musd_manager: 'MUSD 管理钱包', musd_ld: 'LD 结算钱包', musd_agent: 'Agent 返佣钱包', musd_activity: '活动钱包'
  }
  const editTopup = (rule: MusdAutoTopupRule) => {
    setEditingTopup(rule)
    topupForm.setFieldsValue({ ...rule, threshold: Number(rule.threshold), targetBalance: Number(rule.targetBalance), maxOnce: Number(rule.maxOnce) })
    setTopupOpen(true)
  }
  const submitTopup = async () => {
    if (!editingTopup) return
    const values = await topupForm.validateFields()
    const response = await saveMusdAutoTopupRule({
      walletType: editingTopup.walletType,
      enabled: Boolean(values.enabled),
      threshold: String(values.threshold),
      targetBalance: String(values.targetBalance),
      maxOnce: String(values.maxOnce)
    })
    if (response?.success === false) throw new Error(response.msg || '保存失败')
    message.success('自动调拨配置已保存，将在下一轮巡检生效')
    setTopupOpen(false)
    autoTopupRequest.refresh()
  }
  return <Space direction="vertical" size={16} style={{ width: '100%' }}>
    <ProCard loading={statRequest.loading} gutter={16} wrap>
      <StatisticCard statistic={{ title: '流通量', value: money(stat?.circulation) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
      <StatisticCard statistic={{ title: '累计发放', value: money(stat?.totalMinted) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
      <StatisticCard statistic={{ title: '累计回收', value: money(stat?.totalBurned) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
      <StatisticCard statistic={{ title: '待回收', value: money(stat?.pendingBurn) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
      <StatisticCard statistic={{ title: '持有人数', value: stat?.holderCount || 0 }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
      <StatisticCard statistic={{ title: '代理返佣支出', value: money(stat?.agentRebate) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
      <StatisticCard statistic={{ title: '活动发放', value: money(stat?.activityIssued) }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
      <StatisticCard statistic={{ title: '用户持有 / 未归属', value: `${stat?.userWalletBalance || '0'} / ${stat?.unattributedBalance || '0'} USD` }} colSpan={{ xs: 24, sm: 12, md: 6 }} />
    </ProCard>
    <ProCard title="MUSD 钱包明细" loading={statRequest.loading}>
      <Table rowKey="type" pagination={false} dataSource={stat?.wallets || []} columns={[{ title: '钱包', dataIndex: 'walletName' }, { title: '用途', dataIndex: 'type' }, { title: '余额', dataIndex: 'balance', render: money }, { title: '占 Safeheron 存储', dataIndex: 'sharePercent', render: (value) => value != null ? `${value}%` : '--' }, { title: '近 7 日出账', dataIndex: 'outflow7d', render: money }, { title: '状态', dataIndex: 'error', render: (value) => value || '已同步' }]} />
    </ProCard>
    <ProCard title="MUSD Treasury 自动调拨" loading={autoTopupRequest.loading}>
      <Alert
        type={autoTopup?.enabled && autoTopup?.treasuryConfigured ? 'info' : 'warning'}
        showIcon
        message={`总闸：${autoTopup?.enabled ? '开启' : '关闭'}；Treasury：${autoTopup?.treasuryConfigured ? '已配置' : '未完整配置'}。余额低于阈值时补至目标值，单次不超过配置上限。`}
        description={autoTopup?.treasuryAddress || '需配置 Treasury Vault accountKey 与地址；四个目标钱包规则默认关闭。'}
        style={{ marginBottom: 16 }}
      />
      <Table
        rowKey="walletType"
        pagination={false}
        dataSource={autoTopup?.rules || []}
        columns={[
          { title: '目标钱包', dataIndex: 'walletType', render: (value) => walletLabel[value] || value },
          { title: '当前余额', dataIndex: 'walletType', render: (value) => money(stat?.wallets.find((wallet) => wallet.type === value)?.balance) },
          { title: '自动调拨', dataIndex: 'enabled', render: (value) => <Tag color={value ? 'success' : 'default'}>{value ? '开启' : '关闭'}</Tag> },
          { title: '触发阈值', dataIndex: 'threshold', render: money },
          { title: '补至目标', dataIndex: 'targetBalance', render: money },
          { title: '单次上限', dataIndex: 'maxOnce', render: money },
          { title: '操作', render: (_, row) => <Button size="small" onClick={() => editTopup(row)}>配置</Button> }
        ]}
      />
      {(autoTopup?.records?.length || 0) > 0 && <Table
        style={{ marginTop: 16 }}
        size="small"
        rowKey="customerRefId"
        pagination={{ pageSize: 10 }}
        dataSource={autoTopup?.records || []}
        columns={[
          { title: '调拨时间', dataIndex: 'createdAt', render: time },
          { title: '目标钱包', dataIndex: 'walletType', render: (value) => walletLabel[value] || value },
          { title: '调拨金额', dataIndex: 'amount', render: money },
          { title: '调拨前余额', dataIndex: 'balanceBefore', render: money },
          { title: '状态', dataIndex: 'status' },
          { title: 'TxHash / 错误', render: (_, row) => row.txHash || row.error || row.safeheronTxKey || '--', ellipsis: true }
        ]}
      />}
    </ProCard>
    <Modal title={`${editingTopup ? walletLabel[editingTopup.walletType] : ''}自动调拨设置`} open={topupOpen} onCancel={() => setTopupOpen(false)} onOk={submitTopup} destroyOnClose>
      <Form form={topupForm} layout="vertical">
        <Form.Item name="enabled" label="开启自动调拨" valuePropName="checked"><Switch /></Form.Item>
        <Form.Item name="threshold" label="触发阈值（MUSD）" rules={[{ required: true }]}><InputNumber min={0.000001} style={{ width: '100%' }} /></Form.Item>
        <Form.Item name="targetBalance" label="补至目标值（MUSD）" dependencies={['threshold']} rules={[{ required: true }, ({ getFieldValue }) => ({ validator: (_, value) => value >= getFieldValue('threshold') ? Promise.resolve() : Promise.reject(new Error('目标值不能低于触发阈值')) })]}><InputNumber min={0.000001} style={{ width: '100%' }} /></Form.Item>
        <Form.Item name="maxOnce" label="单次调拨上限（MUSD）" rules={[{ required: true }]}><InputNumber min={0.000001} style={{ width: '100%' }} /></Form.Item>
      </Form>
    </Modal>
    <Tabs items={[
      { key: 'transactions', label: '交易明细', children: <ProCard loading={txRequest.loading}>
        <Form form={txForm} layout="inline" onFinish={(values) => { const range = values.range; setTxParams({ ...values, range: undefined, startTime: range?.[0]?.valueOf(), endTime: range?.[1]?.valueOf(), current: 1, pageSize: 20 }) }} style={{ marginBottom: 16 }}>
          <Form.Item name="txHash" label="TxHash"><Input allowClear /></Form.Item><Form.Item name="userId" label="用户 / 账户"><Input allowClear /></Form.Item>
          <Form.Item name="type" label="类型"><Select allowClear style={{ width: 180 }} options={[
            { value: 'issue', label: '发放' },
            { value: 'recycle', label: '回收' },
            { value: 'treasury_topup', label: 'Treasury 自动补水' },
            { value: 'trade_settlement', label: '交易结算' },
            { value: 'agent_rebate', label: '代理商返佣提现' },
            { value: 'activity', label: '活动支出' },
            { value: 'adjustment', label: '调账' },
            { value: 'other', label: '其他' },
          ]} /></Form.Item>
          <Form.Item name="status" label="状态"><Select allowClear style={{ width: 160 }} options={['confirmed', 'on_chain_confirming', 'confirmation_failed', 'packing_failed'].map((value) => ({ value, label: value }))} /></Form.Item>
          <Form.Item name="range" label="时间"><DatePicker.RangePicker showTime /></Form.Item><Button type="primary" htmlType="submit">查询</Button>
        </Form>
        <Table rowKey={(row) => String(row.signature)} pagination={{ current: txData?.current || 1, pageSize: txData?.pageSize || 20, total: txData?.total || 0, onChange: (current, pageSize) => setTxParams((value) => ({ ...value, current, pageSize })) }} dataSource={txData?.records || []} columns={[{ title: 'TxHash', dataIndex: 'signature' }, { title: '来源 / 目标', render: (_, row) => `${row.fromAddress || '--'} → ${row.toAddress || '--'}` }, { title: '类型', dataIndex: 'uiType' }, { title: '数量', dataIndex: 'amount', render: money }, { title: 'Gas', dataIndex: 'gasFee' }, { title: 'Memo', dataIndex: 'memo', ellipsis: true }, { title: '状态', dataIndex: 'uiStatus' }, { title: '时间', dataIndex: 'tradedAt', render: time }]} />
      </ProCard> },
      { key: 'holders', label: '持有列表', children: <ProCard loading={holderRequest.loading}>
        <Form form={holderForm} layout="inline" onFinish={(values) => setHolderParams({ ...values, current: 1, pageSize: 20 })} style={{ marginBottom: 16 }}>
          <Form.Item name="userId" label="用户 / 交易账户"><Input allowClear /></Form.Item><Form.Item name="walletAddress" label="钱包地址"><Input allowClear /></Form.Item><Button type="primary" htmlType="submit">查询</Button>
        </Form>
        <Table rowKey="walletAddress" pagination={{ current: holderRequest.data?.data?.current || 1, pageSize: holderRequest.data?.data?.pageSize || 20, total: holderRequest.data?.data?.total || 0, onChange: (current, pageSize) => setHolderParams((value) => ({ ...value, current, pageSize })) }} dataSource={holderRequest.data?.data?.records || []} columns={[{ title: '用户', dataIndex: 'userId', render: (value) => value || <Tag color="warning">未归属</Tag> }, { title: '交易账户', dataIndex: 'tradeAccountId' }, { title: '钱包地址', dataIndex: 'walletAddress', ellipsis: true }, { title: '持仓量', dataIndex: 'holdingAmount', render: money }, { title: '占比', dataIndex: 'holdingPercent', render: (value) => `${value}%` }, { title: '累计发放', dataIndex: 'totalMinted', render: money }, { title: '累计回收', dataIndex: 'totalBurned', render: money }]} />
      </ProCard> },
      { key: 'tasks', label: '发放 / 回收任务', children: <ProCard loading={taskRequest.loading}>
        <Form form={musdTaskForm} layout="inline" onFinish={(values) => setMusdTaskParams({ ...values, current: 1, pageSize: 20 })} style={{ marginBottom: 16 }}>
          <Form.Item name="relatedOrderId" label="关联单号"><Input allowClear /></Form.Item><Form.Item name="userId" label="用户"><Input allowClear /></Form.Item>
          <Form.Item name="type" label="类型"><Select allowClear style={{ width: 120 }} options={[{ value: 'mint', label: '发放' }, { value: 'burn', label: '回收' }]} /></Form.Item>
          <Form.Item name="status" label="状态"><Select allowClear style={{ width: 150 }} options={['confirmed', 'on_chain_confirming', 'confirmation_failed', 'packing_failed'].map((value) => ({ value, label: value }))} /></Form.Item><Button type="primary" htmlType="submit">查询</Button>
        </Form>
        <Table rowKey="taskId" pagination={{ current: taskRequest.data?.data?.current || 1, pageSize: taskRequest.data?.data?.pageSize || 20, total: taskRequest.data?.data?.total || 0, onChange: (current, pageSize) => setMusdTaskParams((value) => ({ ...value, current, pageSize })) }} dataSource={taskRequest.data?.data?.records || []} columns={[{ title: '任务', dataIndex: 'taskId' }, { title: '类型', dataIndex: 'uiType' }, { title: '用户', dataIndex: 'userId' }, { title: '关联单号', dataIndex: 'relatedOrderId' }, { title: '金额', dataIndex: 'amount', render: money }, { title: 'TxHash', dataIndex: 'txHash' }, { title: '状态', dataIndex: 'uiStatus' }, { title: '时间', dataIndex: 'executedAt', render: time }]} />
      </ProCard> }
    ]} />
  </Space>
}

function GasView() {
  const monitorRequest = useRequest(getGasMonitor)
  const [spendParams, setSpendParams] = useState<{ days?: number; from?: string; to?: string; all?: boolean }>({ days: 30 })
  const [gasTxParams, setGasTxParams] = useState<Record<string, unknown>>({ current: 1, pageSize: 20 })
  const [reconParams, setReconParams] = useState<Record<string, unknown>>({ current: 1, pageSize: 20 })
  const spendRequest = useRequest(() => getGasSpend(spendParams), { refreshDeps: [spendParams] })
  const gasTxRequest = useRequest(() => getGasTransactions(gasTxParams), { refreshDeps: [gasTxParams] })
  const reconRequest = useRequest(() => getGasReconciliation(reconParams), { refreshDeps: [reconParams] })
  const quotaRequest = useRequest(getGasSponsorshipQuota)
  const monitor = monitorRequest.data?.data as GasMonitor | undefined
  const spend = spendRequest.data?.data as GasSpend | undefined
  const [ruleOpen, setRuleOpen] = useState(false)
  const [topupOpen, setTopupOpen] = useState(false)
  const [topupTarget, setTopupTarget] = useState<'activation' | 'catfee' | 'tronsave'>('activation')
  const [autoTopupTarget, setAutoTopupTarget] = useState<'catfee' | 'tronsave'>('catfee')
  const [autoTopupOpen, setAutoTopupOpen] = useState(false)
  const [quotaOpen, setQuotaOpen] = useState(false)
  const [ruleForm] = Form.useForm()
  const [topupForm] = Form.useForm()
  const [autoTopupForm] = Form.useForm()
  const [quotaForm] = Form.useForm()
  const [spendForm] = Form.useForm()
  const [gasTxForm] = Form.useForm()
  const [reconForm] = Form.useForm()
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
  const openTopUp = (target: 'activation' | 'catfee' | 'tronsave') => {
    setTopupTarget(target)
    topupForm.resetFields()
    setTopupOpen(true)
  }
  const openAutoTopup = (target: 'catfee' | 'tronsave') => {
    setAutoTopupTarget(target)
    const existing = monitor?.autoTopup.accounts.find((a) => a.accountKey === target)
    autoTopupForm.setFieldsValue({
      autoTopupEnabled: existing?.override ?? false,
      topupAmount: existing?.topupAmount ? Number(existing.topupAmount) : undefined,
      autoTopupThreshold: existing?.autoTopupThreshold ? Number(existing.autoTopupThreshold) : undefined,
      autoTopupTarget: existing?.autoTopupTarget ? Number(existing.autoTopupTarget) : undefined,
      autoTopupMaxOnce: existing?.autoTopupMaxOnce ? Number(existing.autoTopupMaxOnce) : undefined,
      autoTopupMaxDay: existing?.autoTopupMaxDay ? Number(existing.autoTopupMaxDay) : undefined,
    })
    setAutoTopupOpen(true)
  }
  const submitAutoTopup = async () => {
    const values = await autoTopupForm.validateFields()
    const result = await saveAutoTopupSetting({
      accountKey: autoTopupTarget,
      coinKey: 'TRX',
      autoTopupEnabled: Boolean(values.autoTopupEnabled),
      topupAmount: values.topupAmount != null ? String(values.topupAmount) : undefined,
      autoTopupThreshold: values.autoTopupThreshold != null ? String(values.autoTopupThreshold) : undefined,
      autoTopupTarget: values.autoTopupTarget != null ? String(values.autoTopupTarget) : undefined,
      autoTopupMaxOnce: values.autoTopupMaxOnce != null ? String(values.autoTopupMaxOnce) : undefined,
      autoTopupMaxDay: values.autoTopupMaxDay != null ? String(values.autoTopupMaxDay) : undefined,
    })
    if (result.success !== false) {
      message.success('自动补水设置已保存')
      setAutoTopupOpen(false)
      monitorRequest.run()
    }
  }
  const openQuota = () => {
    const quota = quotaRequest.data?.data
    quotaForm.setFieldsValue({ quotaAmount: quota?.quotaAmount, p1Threshold: quota?.p1Threshold || '90', p2Threshold: quota?.p2Threshold || '75', enabled: quota?.enabled ?? true })
    setQuotaOpen(true)
  }
  const submitQuota = async () => {
    const values = await quotaForm.validateFields()
    const result = await saveGasSponsorshipQuota({ quotaAmount: String(values.quotaAmount), p1Threshold: String(values.p1Threshold), p2Threshold: String(values.p2Threshold), enabled: values.enabled })
    if (result.success !== false) {
      message.success('Gas Sponsorship 额度已保存')
      setQuotaOpen(false)
      quotaRequest.run()
      monitorRequest.run()
    }
  }
  return <Space direction="vertical" size={16} style={{ width: '100%' }}>
    <ProCard title="Gas 监控" loading={monitorRequest.loading}>
      <Alert type="info" showIcon message={`实时余额、P1/P2 规则、告警历史和补水审计均来自后端持久化数据。全局自动补水开关：${monitor?.autoTopup.global ? '开启' : '关闭'}（CatFee 与 TronSave 支持自动补水；Activation Gas Wallet 仅人工补水）。`} style={{ marginBottom: 16 }} />
      <Table rowKey="account" pagination={false} dataSource={monitor?.accounts || []} columns={[{ title: '账户', dataIndex: 'account' }, { title: '服务方', dataIndex: 'provider' }, { title: '余额', dataIndex: 'balances', render: (balances) => balances?.map((item: { coinKey: string; balance: string }) => <Tag key={item.coinKey}>{item.coinKey}: {item.balance}</Tag>) || '--' }, { title: '状态', dataIndex: 'error', render: (value) => value ? <Tag color="warning">{value}</Tag> : <Tag color="success">正常</Tag> }, { title: '操作', render: (_, row) => {
        if (row.account === 'catfee') return <Space><Button size="small" onClick={() => openTopUp('catfee')}>补水</Button><Button size="small" onClick={() => openAutoTopup('catfee')}>自动补水设置</Button></Space>
        if (row.account === 'tronsave') return <Space><Button size="small" onClick={() => openTopUp('tronsave')}>补水</Button><Button size="small" onClick={() => openAutoTopup('tronsave')}>自动补水设置</Button></Space>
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
      <Modal title={`${topupTarget === 'activation' ? 'Activation Gas Wallet' : topupTarget === 'catfee' ? 'CatFee' : 'TronSave'} 手动补水`} open={topupOpen} onCancel={() => setTopupOpen(false)} onOk={submitTopUp} destroyOnClose>
        <Form form={topupForm} layout="vertical">
          <Form.Item label="目标"><Typography.Text>{topupTarget === 'activation' ? 'Safeheron Activation Gas Wallet' : topupTarget === 'catfee' ? 'CatFee' : 'TronSave'}</Typography.Text></Form.Item>
          <Form.Item name="amount" label="补水金额（TRX）" rules={[{ required: true }, { pattern: /^(?:0|[1-9]\d*)(?:\.\d+)?$/, message: '请输入十进制正数' }]}><Input /></Form.Item>
          <Form.Item name="operatorToken" label="操作员 Token" rules={[{ required: true }]}><Input.Password autoComplete="off" /></Form.Item>
          <Form.Item name="note" label="备注"><Input /></Form.Item>
        </Form>
      </Modal>
      <Modal title={`${autoTopupTarget === 'catfee' ? 'CatFee' : 'TronSave'} 自动补水设置`} open={autoTopupOpen} onCancel={() => setAutoTopupOpen(false)} onOk={submitAutoTopup} destroyOnClose>
        <Form form={autoTopupForm} layout="vertical">
          <Form.Item name="autoTopupEnabled" label="开启自动补水" valuePropName="checked"><Switch /></Form.Item>
          <Form.Item name="autoTopupThreshold" label="触发阈值（TRX）"><InputNumber min={0} style={{ width: '100%' }} /></Form.Item>
          <Form.Item name="autoTopupTarget" label="补至目标值（TRX）"><InputNumber min={0} style={{ width: '100%' }} /></Form.Item>
          <Form.Item name="topupAmount" label="固定补水量（未设置目标值时使用）"><InputNumber min={0} style={{ width: '100%' }} /></Form.Item>
          <Form.Item name="autoTopupMaxOnce" label="单次上限（TRX）"><InputNumber min={0} style={{ width: '100%' }} /></Form.Item>
          <Form.Item name="autoTopupMaxDay" label="单日上限（TRX）"><InputNumber min={0} style={{ width: '100%' }} /></Form.Item>
        </Form>
      </Modal>
    </ProCard>
    <ProCard title="Gas Sponsorship 消费额度" loading={quotaRequest.loading} extra={<Button onClick={openQuota}>调整额度</Button>}>
      <ProCard gutter={16} wrap>
        <StatisticCard statistic={{ title: '当日额度', value: quotaRequest.data?.data?.quotaAmount ? `${quotaRequest.data.data.quotaAmount} USD` : '未设置' }} colSpan={{ xs: 24, sm: 6 }} />
        <StatisticCard statistic={{ title: '今日消费', value: `${quotaRequest.data?.data?.spendToday || '0'} USD` }} colSpan={{ xs: 24, sm: 6 }} />
        <StatisticCard statistic={{ title: '剩余额度', value: quotaRequest.data?.data?.remaining ? `${quotaRequest.data.data.remaining} USD` : '--' }} colSpan={{ xs: 24, sm: 6 }} />
        <StatisticCard statistic={{ title: '使用率', value: quotaRequest.data?.data?.usedPercent ? `${quotaRequest.data.data.usedPercent}%` : '--' }} colSpan={{ xs: 24, sm: 6 }} />
      </ProCard>
      <Modal title="Gas Sponsorship 当日消费额度" open={quotaOpen} onCancel={() => setQuotaOpen(false)} onOk={submitQuota} destroyOnClose>
        <Form form={quotaForm} layout="vertical">
          <Form.Item name="quotaAmount" label="额度（USD）" rules={[{ required: true }]}><InputNumber min={0.01} style={{ width: '100%' }} /></Form.Item>
          <Space><Form.Item name="p1Threshold" label="P1 使用率（%）"><InputNumber min={1} max={100} /></Form.Item><Form.Item name="p2Threshold" label="P2 使用率（%）"><InputNumber min={1} max={100} /></Form.Item></Space>
          <Form.Item name="enabled" label="开启监控" valuePropName="checked"><Switch /></Form.Item>
        </Form>
      </Modal>
    </ProCard>
    <ProCard title="Gas 消耗" loading={spendRequest.loading}>
      <Form form={spendForm} layout="inline" onFinish={(values) => { const range = values.range; setSpendParams(range ? { from: range[0].format('YYYY-MM-DD'), to: range[1].format('YYYY-MM-DD') } : values.days === 0 ? { all: true } : { days: values.days || 30 }) }} style={{ marginBottom: 16 }}>
        <Form.Item name="days" label="快捷区间"><Select allowClear style={{ width: 130 }} options={[{ value: 0, label: '全部' }, { value: 7, label: '近 7 天' }, { value: 30, label: '近 30 天' }, { value: 90, label: '近 90 天' }]} /></Form.Item>
        <Form.Item name="range" label="自定义"><DatePicker.RangePicker /></Form.Item><Button type="primary" htmlType="submit">查询</Button>
      </Form>
      <ProCard gutter={16} wrap>
        <StatisticCard statistic={{ title: '自有钱包交易笔数', value: spend?.ownWallet.transactionCount || 0 }} colSpan={{ xs: 24, sm: 12 }} />
        <StatisticCard statistic={{ title: '五源区间累计消费', value: `${spend?.serviceProvider.rangeUsd || '0'} USD` }} colSpan={{ xs: 24, sm: 6 }} />
        <StatisticCard statistic={{ title: '五源今日折合消费', value: `${spend?.serviceProvider.todayUsd || '0'} USD` }} colSpan={{ xs: 24, sm: 6 }} />
      </ProCard>
      <Table rowKey="key" pagination={false} dataSource={spend?.serviceProvider.sources || []} columns={[{ title: '来源', dataIndex: 'name' }, { title: '区间累计 USD', dataIndex: 'rangeUsd' }, { title: '今日折合 USD', dataIndex: 'todayUsd' }, { title: '区间原始数量', render: (_, row) => row.rangeQuantity ? `${row.rangeQuantity} ${row.currency}` : '--' }, { title: '逐笔明细', dataIndex: 'detailAvailable', render: (value) => value ? '支持' : '日聚合' }]} />
      <Typography.Title level={5}>链上 Gas</Typography.Title>
      <Table rowKey={(row) => `${row.chainId}-${row.provider}-${row.gasCurrency}`} pagination={false} dataSource={spend?.ownWallet.byChain || []} columns={[{ title: '链', dataIndex: 'chainId' }, { title: '来源', dataIndex: 'provider' }, { title: 'Gas 币种', dataIndex: 'gasCurrency' }, { title: '消耗', dataIndex: 'amount' }, { title: '交易笔数', dataIndex: 'txCount' }]} />
    </ProCard>
    <ProCard title="Gas 交易明细" loading={gasTxRequest.loading}>
      <Form form={gasTxForm} layout="inline" onFinish={(values) => { const range = values.range; setGasTxParams({ ...values, range: undefined, startTime: range?.[0]?.valueOf(), endTime: range?.[1]?.valueOf(), current: 1, pageSize: 20 }) }} style={{ marginBottom: 16 }}>
        <Form.Item name="txHash" label="TxHash"><Input allowClear /></Form.Item><Form.Item name="walletAddress" label="钱包"><Input allowClear /></Form.Item>
        <Form.Item name="provider" label="来源"><Select allowClear style={{ width: 180 }} options={['privy-gas-sponsorship', 'safeheron-gas-service', 'catfee', 'tronsave', 'gas-wallet', 'unknown'].map((value) => ({ value, label: value }))} /></Form.Item>
        <Form.Item name="chainId" label="链"><Select allowClear style={{ width: 110 }} options={['SOL', 'ETH', 'BNB', 'TRON'].map((value) => ({ value, label: value }))} /></Form.Item>
        <Form.Item name="range" label="时间"><DatePicker.RangePicker showTime /></Form.Item><Button type="primary" htmlType="submit">查询</Button>
      </Form>
      <Table rowKey="txId" dataSource={gasTxRequest.data?.data?.records || []} pagination={{ current: gasTxRequest.data?.data?.current || 1, pageSize: gasTxRequest.data?.data?.pageSize || 20, total: gasTxRequest.data?.data?.total || 0, onChange: (current, pageSize) => setGasTxParams((value) => ({ ...value, current, pageSize })) }} columns={[{ title: 'TxHash', dataIndex: 'txHash' }, { title: '来源', dataIndex: 'provider' }, { title: '链', dataIndex: 'uiChain' }, { title: '类型', dataIndex: 'uiTxType' }, { title: 'Gas', render: (_, row) => `${row.gasAmount || '0'} ${row.gasCurrency || ''}` }, { title: '状态', dataIndex: 'uiStatus' }, { title: '时间', dataIndex: 'tradedAt', render: time }]} />
    </ProCard>
    <ProCard title="每日 Gas 对账" loading={reconRequest.loading}>
      <Form form={reconForm} layout="inline" onFinish={(values) => setReconParams({ ...values, date: values.date?.format('YYYY-MM-DD'), current: 1, pageSize: 20 })} style={{ marginBottom: 16 }}>
        <Form.Item name="date" label="对账日"><DatePicker /></Form.Item><Form.Item name="provider" label="来源"><Input allowClear /></Form.Item>
        <Form.Item name="status" label="状态"><Select allowClear style={{ width: 160 }} options={['matched', 'mismatch', 'missing_onchain', 'aggregate_only', 'provider_error'].map((value) => ({ value, label: value }))} /></Form.Item><Button type="primary" htmlType="submit">查询</Button>
      </Form>
      <Table rowKey="id" dataSource={reconRequest.data?.data?.records || []} pagination={{ current: reconRequest.data?.data?.current || 1, pageSize: reconRequest.data?.data?.pageSize || 20, total: reconRequest.data?.data?.total || 0, onChange: (current, pageSize) => setReconParams((value) => ({ ...value, current, pageSize })) }} columns={[{ title: '日期', dataIndex: 'reconDate' }, { title: '来源', dataIndex: 'provider' }, { title: 'TxKey / TxHash', render: (_, row) => row.txHash || row.providerTxKey }, { title: '账单数量', render: (_, row) => `${row.billAmount} ${row.gasCurrency || ''}` }, { title: '链上数量', dataIndex: 'onchainAmount' }, { title: '折算汇率', render: (_, row) => { try { const details = JSON.parse(String(row.details || '{}')); return `账单 ${details.billFx ?? '--'} / 链上 ${details.onchainFx ?? '--'}` } catch { return '--' } } }, { title: '账单 USD', dataIndex: 'billValueUsd' }, { title: '链上 USD', dataIndex: 'onchainValueUsd' }, { title: '差异 USD', dataIndex: 'differenceUsd' }, { title: '状态', dataIndex: 'status', render: (value) => <Tag color={value === 'matched' ? 'success' : value === 'aggregate_only' ? 'default' : 'error'}>{value}</Tag> }]} />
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
      { key: 'musd', label: 'MUSD 统计', children: <MusdView /> },
      { key: 'gas', label: 'Gas 管理', children: <GasView /> }
    ]} />
  </PageContainer>
}
