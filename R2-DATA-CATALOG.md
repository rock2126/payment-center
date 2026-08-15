# Mullet R2 Data Catalog

## 1. 这套东西是在做什么

把 Cloudflare R2 从单纯的对象存储扩展成了一个分析数据湖：

```text
业务事件数据
    -> Apache Iceberg 表
    -> Cloudflare R2 Data Catalog
    -> R2 Parquet/Metadata 文件
    -> DuckDB / PyIceberg / Spark / Trino 查询
```

这里有两个不同的层次：

- **R2**：实际保存对象、Parquet 数据文件和 Iceberg metadata 文件。
- **R2 Data Catalog**：维护 Iceberg 表、Schema、Snapshot 和当前 metadata 指针，并提供标准 Iceberg REST Catalog 接口。

它解决的不是“如何上传一个 JSON 文件”，而是“如何让多个分析引擎可靠地读写同一批结构化数据”。

Apache Iceberg 提供：

- ACID 提交和并发读写一致性
- Schema 演进
- Snapshot 和时间旅行
- Metadata pruning，减少不必要的数据扫描
- 与 DuckDB、Spark、Trino、Snowflake、PyIceberg 等客户端的兼容

## 2. 已经部署的资源

### R2 bucket

```text
Bucket: mullet-analytics
位置: APAC
存储类型: Standard
```

这个 bucket 是专门为分析数据创建的，与现有的 `mullet` 普通对象 bucket 分开。

### R2 Data Catalog

```text
状态: active
Catalog URI:
https://catalog.cloudflarestorage.com/ec9b597fa02615ca6a0e62b7ff35d0cc/mullet-analytics

Warehouse:
ec9b597fa02615ca6a0e62b7ff35d0cc_mullet-analytics
```

查询状态：

```bash
npx wrangler r2 bucket catalog get mullet-analytics
```

启用目录：

```bash
npx wrangler r2 bucket catalog enable mullet-analytics
```

> R2 Data Catalog 当前是 Cloudflare Public Beta。目录被禁用时，已经存在的 Iceberg 表引用会暂时不可访问；不要在生产环境随意 disable。

### 已创建的表

```text
default.wallet_events
```

当前 Schema：

| 字段 | Iceberg 类型 | 是否必填 | 说明 |
|---|---|---:|---|
| `event_id` | string | 是 | 业务事件唯一 ID |
| `wallet_address` | string | 否 | 钱包地址 |
| `chain` | string | 否 | 链名称，例如 TRON、ETH、SOL |
| `event_type` | string | 否 | 事件类型，例如 withdrawal、deposit、gas |
| `amount` | string | 否 | 金额，当前使用字符串避免浮点精度问题 |
| `tx_hash` | string | 否 | 链上交易哈希 |
| `status` | string | 否 | 事件状态，例如 COMPLETED、FAILED |
| `created_at` | timestamptz | 否 | UTC 创建时间 |
| `block_number` | long | 否 | 区块高度 |

创建结果：

```text
TABLE_CREATED default.wallet_events
```

R2 中已经出现了 Iceberg metadata 对象，路径由 Cloudflare Catalog 管理，类似：

```text
__r2_data_catalog/.../metadata/00000-....metadata.json
```

不要用 `rclone` 手工修改或删除这些 metadata 文件。

## 3. 和现有 mullet bucket 的关系

现有 bucket：

```text
mars_cf:mullet
```

它继续用于普通对象，例如：

```text
mars_cf:mullet/chatLanguageModels.json
```

分析 bucket：

```text
mars_cf:mullet-analytics
```

它用于 Iceberg 的 metadata 和 Parquet 数据文件。

推荐保持这个边界：

```text
mullet
├── 配置文件
├── 静态资源
└── 普通上传对象

mullet-analytics
├── Iceberg metadata
├── Parquet 数据文件
└── 分析表
```

`chatLanguageModels.json` 是配置文件，不需要转成 Iceberg 表；它和 R2 Data Catalog 没有直接关系。

## 4. Token 和认证

R2 Data Catalog 使用 **Cloudflare R2 API Token**，不是：

- `rclone` 的 Access Key / Secret
- 普通 Cloudflare API Token
- Workers AI Token
- OpenRouter Token
- 模型 API Key

### 一个 Token 是否够用

当前这套个人分析环境使用一个 Token 可以完成全部操作，但它应当是 R2 的读写 Token：

```text
Admin Read & Write
```

如果使用自定义权限，至少需要：

```text
Workers R2 Data Catalog Write
Workers R2 Storage Bucket Item Write
```

资源范围应尽量限制到：

```text
mullet-analytics
```

只读报表服务应使用另一个只读 Token：

```text
Admin Read only
```

或者：

```text
Workers R2 Data Catalog Read
Workers R2 Storage Bucket Item Read
```

### 安全输入 Token

不要把 Token 写入仓库、Markdown、`settings.json`、`chatLanguageModels.json` 或聊天消息。

在 macOS Terminal 中临时设置：

```bash
read -s R2_CATALOG_TOKEN
printf '\\n'
export R2_CATALOG_TOKEN
```

执行完成后清理：

```bash
unset R2_CATALOG_TOKEN
```

更稳妥的脚本模式：

```bash
read -s R2_CATALOG_TOKEN
printf '\\n'
export R2_CATALOG_TOKEN
trap 'unset R2_CATALOG_TOKEN' EXIT
```

如果 Token 曾经被粘贴到 Chat、Shell 命令历史或日志中，应在 Cloudflare 控制台撤销并重新创建。

## 5. 自动表维护

### Snapshot expiration

Snapshot expiration 已经成功启用。当前使用的策略是：

```text
超过 7 天的旧 Snapshot 可清理
至少保留最近 10 个 Snapshot
```

它会删除旧 Snapshot 以及不再引用的数据文件，减少 metadata 和存储增长。

Snapshot expiration 本身不收额外的 Data Catalog 维护费，但普通 R2 存储和操作费用仍按 R2 规则计算。

### Compaction

Compaction 用于把很多小 Parquet 文件合并成更大的文件，减少查询时需要打开的文件数量。

本次目标文件大小：

```text
128 MB
```

命令模板：

```bash
npx wrangler r2 bucket catalog compaction enable mullet-analytics \
  --target-size 128 \
  --token "$R2_CATALOG_TOKEN"
```

Cloudflare Wrangler 当前没有提供明确的 Compaction status 查询命令。此前命令已执行并返回退出码 0，但如果需要最终确认，应在 Cloudflare R2 Data Catalog Dashboard 查看 Table Maintenance 设置。

Compaction 目前主要支持 Parquet 文件，并且只有启用后才会产生 Compaction 处理费用。

## 6. 费用模型

### 普通 R2

| 项目 | 当前公开价格 |
|---|---:|
| Standard 存储 | `$0.015 / GB-month` |
| Class A 操作 | `$4.50 / 百万次` |
| Class B 操作 | `$0.36 / 百万次` |
| Internet 出站流量 | 免费 |

每月免费额度：

```text
10 GB-month 存储
1,000,000 次 Class A 操作
10,000,000 次 Class B 操作
```

### R2 Data Catalog

| 项目 | 免费额度 | 超出价格 |
|---|---:|---:|
| Catalog 元数据操作 | 1,000,000 次/月 | `$9.00 / 百万次` |
| Compaction 数据处理 | 10 GB/月 | `$0.005 / GB` |
| Compaction 对象处理 | 1,000,000 个/月 | `$2.00 / 百万个` |
| Snapshot expiration | 无额外维护费 | 仍可能产生普通 R2 影响 |

当前 bucket 很小，短期内主要成本不会来自 Catalog；真正需要关注的是高频写入造成的 metadata、Parquet 小文件和 Compaction 处理量。

## 7. 写入数据

推荐用 PyIceberg 写入。依赖使用 `uv` 临时安装，不必把 PyIceberg 直接装进现有业务服务。

### 单条测试写入

```bash
read -s R2_CATALOG_TOKEN
printf '\\n'
export R2_CATALOG_TOKEN
trap 'unset R2_CATALOG_TOKEN' EXIT

uv run --with pyiceberg --with pyarrow python - <<'PY'
import os
from datetime import datetime, timezone

import pyarrow as pa
from pyiceberg.catalog.rest import RestCatalog

catalog = RestCatalog(
    name="mullet_analytics",
    uri="https://catalog.cloudflarestorage.com/ec9b597fa02615ca6a0e62b7ff35d0cc/mullet-analytics",
    warehouse="ec9b597fa02615ca6a0e62b7ff35d0cc_mullet-analytics",
    token=os.environ["R2_CATALOG_TOKEN"],
)

table = catalog.load_table(("default", "wallet_events"))

rows = pa.table({
    "event_id": ["test-event-001"],
    "wallet_address": ["TTestWalletAddress"],
    "chain": ["TRON"],
    "event_type": ["withdrawal"],
    "amount": ["100.50"],
    "tx_hash": ["test-tx-hash-001"],
    "status": ["COMPLETED"],
    "created_at": [datetime.now(timezone.utc)],
    "block_number": [12345678],
})

table.append(rows)
print("ROWS_APPENDED", rows.num_rows)
PY
```

写入规则：

- 所有列的长度必须一致。
- `event_id` 应由业务系统保证唯一。
- `amount` 继续使用字符串，不要用 Python `float`。
- 时间统一使用带时区的 UTC 时间。
- 当前表是 append-only 设计，重复写入同一事件可能产生重复记录。
- 业务层应先做幂等判断，再写入 Iceberg。

### 批量写入

业务服务不要一条事件创建一个很小的 Parquet 文件。推荐在应用层或队列层累积一批事件后再写入，例如按：

```text
时间窗口：1 分钟到 5 分钟
或批量大小：几百到几千条
```

具体阈值要结合事件量、延迟要求和 Parquet 文件大小观察。

## 8. 查询数据

### PyIceberg 查询

```bash
read -s R2_CATALOG_TOKEN
printf '\\n'
export R2_CATALOG_TOKEN
trap 'unset R2_CATALOG_TOKEN' EXIT

uv run --with pyiceberg --with pyarrow python - <<'PY'
import os
from pyiceberg.catalog.rest import RestCatalog

catalog = RestCatalog(
    name="mullet_analytics",
    uri="https://catalog.cloudflarestorage.com/ec9b597fa02615ca6a0e62b7ff35d0cc/mullet-analytics",
    warehouse="ec9b597fa02615ca6a0e62b7ff35d0cc_mullet-analytics",
    token=os.environ["R2_CATALOG_TOKEN"],
)

table = catalog.load_table(("default", "wallet_events"))
result = table.scan().to_arrow()
print(result.to_pandas())
PY
```

### DuckDB

官方要求 DuckDB 1.4.0 或更高版本用于 Iceberg REST Catalog 的写入能力：

```sql
INSTALL iceberg;
LOAD iceberg;
INSTALL httpfs;
LOAD httpfs;

CREATE SECRET r2_secret (
    TYPE ICEBERG,
    TOKEN '<只在本地会话中安全传入的 Token>'
);

ATTACH 'ec9b597fa02615ca6a0e62b7ff35d0cc_mullet-analytics'
AS mullet_analytics (
    TYPE ICEBERG,
    ENDPOINT 'https://catalog.cloudflarestorage.com/ec9b597fa02615ca6a0e62b7ff35d0cc/mullet-analytics'
);

SELECT * FROM mullet_analytics.default.wallet_events;
```

## 9. 之前遇到的问题

### 401 Unauthorized

PyIceberg 第一次连接返回了 401。根因是当时运行脚本的终端没有拿到有效的 R2 Catalog Token，或者 Token 没有正确的 Catalog 权限。后来通过同一终端隐藏输入 Token 后，表创建成功。

排查方法：

```bash
if [[ -n "${R2_CATALOG_TOKEN:-}" ]]; then
  echo "R2_CATALOG_TOKEN is set"
else
  echo "R2_CATALOG_TOKEN is unset"
fi
```

不要打印 Token 本身。

### `NestedField.required` 不存在

PyIceberg 0.11.1 的 `NestedField` 不支持旧脚本中的：

```python
NestedField.required(...)
NestedField.optional(...)
```

当前版本应使用：

```python
NestedField(
    id=1,
    name="event_id",
    type=StringType(),
    required=True,
)
```

### `r2 bucket info` 显示对象数为 0

在建表验证时，`rclone` 已经能够看到 Iceberg metadata，但 `wrangler r2 bucket info --json` 仍显示 `object_count: 0`。这两个结果并不一定矛盾：R2 Data Catalog 使用内部 metadata 前缀，bucket 信息统计可能不会立即反映 Catalog 内部对象，或不会将其计入普通对象统计。

判断表是否存在应优先使用 Iceberg Catalog 客户端查询，而不是只看普通 bucket 对象统计。

## 10. 推荐下一步

按优先级：

1. 写入 1 到 3 条测试事件。
2. 用 PyIceberg 读回并验证字段类型。
3. 把真实交易、Gas、充值、提现或 Webhook 事件映射到 `wallet_events`。
4. 为生产数据增加幂等键和来源字段。
5. 根据数据量决定是否拆分表，例如：
   - `default.withdrawal_events`
   - `default.deposit_events`
   - `default.gas_transactions`
   - `default.webhook_events`
6. 观察 Parquet 文件大小和 Catalog 操作量。
7. 在 Dashboard 确认 Compaction 与 Snapshot expiration 的 Table Maintenance 状态。
8. 为生产写入服务和报表查询服务分开创建 Token。

## 11. 推荐的生产化改进

当前 `wallet_events` 可以作为验证表，但生产环境建议补充：

- `source_system`：事件来源，例如 backend、Safeheron、Tron watcher
- `network`：主网、测试网
- `customer_ref_id`：业务幂等键
- `raw_event_id`：上游事件 ID
- `occurred_at`：事件实际发生时间
- `ingested_at`：进入分析湖的时间
- `error_code`：失败事件的错误码
- `metadata`：必要时使用 JSON 字符串保存扩展字段

金额字段当前是 string，适合避免浮点误差；如果后续主要做聚合分析，可以规划新表或 Schema 演进，将金额拆为固定精度 Decimal，而不是在查询时依赖字符串转换。

## 12. 官方文档

- [R2 Data Catalog](https://developers.cloudflare.com/r2-data-catalog/)
- [Getting started](https://developers.cloudflare.com/r2-data-catalog/get-started/)
- [Manage catalogs](https://developers.cloudflare.com/r2-data-catalog/manage-catalogs/)
- [Table maintenance](https://developers.cloudflare.com/r2-data-catalog/table-maintenance/)
- [R2 Data Catalog pricing](https://developers.cloudflare.com/r2-data-catalog/platform/pricing/)
- [Connect to Iceberg engines](https://developers.cloudflare.com/r2-data-catalog/config-examples/)
- [PyIceberg example](https://developers.cloudflare.com/r2-data-catalog/config-examples/pyiceberg/)
- [DuckDB example](https://developers.cloudflare.com/r2-data-catalog/config-examples/duckdb/)
- [R2 API tokens](https://developers.cloudflare.com/r2/api/tokens/)
- [R2 pricing](https://developers.cloudflare.com/r2/pricing/)
