# trade_sync_solana 上链同步需求文档

## 1. 需求概述

### 1.1 背景

交易系统需要将交易成交记录、资金变更、跟单操作等业务数据同步到 Solana 区块链上，以实现数据的不可篡改性和透明化。所有需要上链的数据统一通过 `trade_sync_solana` 表进行管理和调度。

### 1.2 目标

- 实现业务数据按顺序依次上链
- 支持多种业务类型的上链操作
- 提供上链状态追踪和异常重试机制
- 确保链上数据与业务数据的一致性

### 1.3 架构分工

> ⚠️ **重要**：Java 侧没有 signer account（私钥由 backend/Privy 管理），因此 **不构造交易**，只传递 memo 内容给 backend。

| 组件 | 职责 |
|------|------|
| **mpx-trade (Java)** | 轮询数据 → 检查串行 → 调用 backend API（传递 tradeAccountId + memo）→ 更新状态 |
| **backend (TypeScript)** | 查找钱包 → 构造 Memo 指令 → Privy 签名 → 提交到 Solana → 返回 signature |

---

## 2. 数据表设计

### 2.1 表名

`trade_sync_solana` - 交易信息Solana链上同步表

### 2.2 表结构

| 字段名 | 类型 | 是否必填 | 说明 |
|-------|------|---------|------|
| `id` | BIGINT | 是 | 主键，自增ID（决定上链顺序） |
| `trade_account_id` | BIGINT | 否 | 交易账户ID |
| `account_group_id` | BIGINT | 否 | 账户组ID |
| `type` | VARCHAR(10) | 是 | 业务类型（见2.3） |
| `sync_info_json` | TEXT | 是 | 同步上链信息JSON |
| `correlation` | VARCHAR(255) | 否 | 关联信息（如：订单ID等） |
| `network` | VARCHAR(50) | 是 | Solana网络（mainnet/devnet/testnet） |
| `program_id` | VARCHAR(100) | 是 | 智能合约地址 |
| `mint_address` | VARCHAR(100) | 否 | Mint代币地址 |
| `mint_decimals` | INT | 否 | Mint代币小数位 |
| `pda_address` | VARCHAR(100) | 否 | PDA地址 |
| `lb_pool_id` | BIGINT | 否 | LB池ID |
| `protocol_vault_address` | VARCHAR(100) | 否 | 协议金库地址 |
| `signature` | VARCHAR(200) | 否 | 交易签名（上链后回填） |
| `fee` | DECIMAL(32,8) | 否 | 交易手续费 |
| `slot` | BIGINT | 否 | 区块高度（上链后回填） |
| `error` | TEXT | 否 | 错误信息 |
| `status` | VARCHAR(10) | 是 | 状态（见2.4） |
| `create_time` | DATETIME | 是 | 创建时间 |
| `update_time` | DATETIME | 否 | 更新时间 |
| `is_deleted` | TINYINT | 是 | 是否删除（0-否，1-是） |

### 2.3 业务类型枚举（type）

| Code | 名称 | 说明 | sync_info_json格式 |
|------|------|------|-------------------|
| `10` | TRADE_RECORD | **成交记录** | TradeRecordSyncInfo |
| `20` | MODIFY_MARGIN | 修改保证金 | MarginSyncInfo |
| `30` | ACCOUNT_TRANSFER | 账户资金划转 | TransferSyncInfo |
| `40` | WITHDRAW | 出金 | WithdrawSyncInfo |
| `50` | COMMISSION | 返佣 | FundsChangeSyncInfo |
| `60` | GIFT | 赠金 | FundsChangeSyncInfo |
| `70` | FIAT_DEPOSIT | 法币入金；金额必须为正，MUSD 管理钱包 → 用户 | FundsChangeSyncInfo |
| `80` | FIAT_WITHDRAWAL | 法币出金；金额必须为负，用户 → MUSD 管理钱包 | FundsChangeSyncInfo |
| `90` | ADJUSTMENT | 资金调账；正数管理钱包 → 用户，负数用户 → 管理钱包，零金额拒绝 | FundsChangeSyncInfo |
| `100` | FOLLOW_POOL_INIT | 初始化跟单池 | FollowPoolInitSyncInfo |
| `110` | FOLLOW_PURCHASE_SHARES | 跟单申购份额 | FollowPurchaseSyncInfo |
| `120` | FOLLOW_REDEEM_SHARES | 跟单赎回份额 | FollowRedeemSyncInfo |
| `130` | FOLLOW_POOL_DIVVY | 跟单池分发 | FollowDivvySyncInfo |
| `140` | FOLLOW_POOL_CLOSE | 关闭跟单池 | FollowPoolCloseSyncInfo |

### 2.4 状态枚举（status）

| Code | 状态名称 | 说明 | 操作 |
|------|---------|------|------|
| `10` | INIT_CREATE | 初始化创建 | MQ消息触发上链 |
| `20` | SOLANA_WAIT | Solana链等待确认 | 定时任务轮询确认（5秒） |
| `30` | SOLANA_FAIL | Solana链失败 | 人工介入处理 |
| `40` | SOLANA_SUCCESS | Solana链确认成功 | 回写业务表 |
| `50` | ABNORMAL_RETRY | 异常重试 | 定时任务重试（20秒） |
| `60` | WITHDRAW_FAIL_REFUND | 出金失败退款 | 触发退款流程 |

---

## 3. 业务流程

### 3.1 状态流转图

```
┌──────────────┐   定时轮询(10s)   ┌──────────────┐    确认成功     ┌──────────────┐
│ INIT_CREATE  │ ───────────────▶ │ SOLANA_WAIT  │ ─────────────▶ │SOLANA_SUCCESS│
│   (10)       │                  │    (20)      │                │    (40)      │
└──────────────┘                  └──────┬───────┘                └──────────────┘
       ▲                                 │                                │
       │                                 │ 链上失败                        │
       │                                 ▼                                ▼
       │                          ┌──────────────┐              回写业务表signature
       │                          │ABNORMAL_RETRY│              
       │                          │    (50)      │              
       │                          └──────┬───────┘              
       │                                 │                      
       │                                 │ 重试多次失败          
       │                                 ▼                      
       │  定时重置(10min)          ┌──────────────┐              
       └───────────────────────── │ SOLANA_FAIL  │              
                                  │    (30)      │              
                                  └──────────────┘              
```

**说明**：

- `INIT_CREATE` → `SOLANA_WAIT`：由 `processPendingRecords()` 定时任务（每10秒）处理
- `SOLANA_FAIL` → `INIT_CREATE`：由 `resetFailedRecords()` 定时任务（每10分钟）自动重置，重新进入上链队列

### 3.2 上链处理流程

#### 步骤1：创建待上链记录

```java
// 业务系统创建待上链记录
SyncSolanaEntity entity = new SyncSolanaEntity();
entity.setType(SyncSolanaType.TRADE_RECORD);
entity.setSyncInfoJson(tradeRecordJson);  // 根据type决定JSON格式
entity.setStatus(SyncSolanaStatus.INIT_CREATE);
entity.setNetwork("mainnet-beta");
entity.setProgramId("YourProgramId...");
syncSolanaMapper.insert(entity);
```

#### 步骤2：按ID顺序查询待上链数据

```sql
SELECT * FROM trade_sync_solana 
WHERE status = '10'  -- INIT_CREATE
  AND is_deleted = 0
ORDER BY id ASC      -- 按ID依次上链，保证顺序
LIMIT 100;
```

#### 步骤3：统一调用 backend API 上链

> ⚠️ **注意**：Java 侧不构造交易，统一调用 backend API，传递 `tradeAccountId` + `memo` 内容。

```java
/**
 * 统一上链处理 - 所有业务类型使用相同流程
 * type 字段仅用于业务标识，不影响上链逻辑
 */
public Boolean syncToSolana(SyncSolanaEntity entity, Boolean isRetry) {
    try {
        // 1. 非重试时检查账户串行
        if (!isRetry) {
            checkAccountIsUntreated(entity.getTradeAccountId(), entity.getId());
        }
        
        // 2. 构建 backend API 请求
        SolanaMemoRequest request = new SolanaMemoRequest();
        request.setTradeAccountId(entity.getTradeAccountId());
        request.setMemo(entity.getSyncInfoJson());  // 业务 JSON 作为 memo
        request.setType(entity.getType().name());
        request.setCorrelation(entity.getCorrelation());
        
        // 3. 调用 backend API（backend 负责构造交易、签名、发送）
        SolanaMemoResponse response = cfWorkersApiService.sendMemoTransaction(request);
        
        // 4. 更新状态
        if (response.getSuccess()) {
            entity.setSignature(response.getSignature());
            entity.setStatus(SyncSolanaStatus.SOLANA_WAIT);
        } else {
            entity.setStatus(SyncSolanaStatus.ABNORMAL_RETRY);
            entity.setError(response.getError());
        }
        syncSolanaMapper.updateById(entity);
        return true;
        
    } catch (Exception e) {
        entity.setStatus(SyncSolanaStatus.ABNORMAL_RETRY);
        entity.setError(e.getMessage());
        syncSolanaMapper.updateById(entity);
        return false;
    }
}
```

#### 步骤4：定时确认上链结果

```java
// 定时任务：每5秒执行一次
@Scheduled(cron = "*/5 * * * * ?")
public void confirmedTransaction() {
    // 查询等待确认的记录
    List<SyncSolanaEntity> waitList = syncSolanaMapper.selectList(
        new QueryWrapper<SyncSolanaEntity>()
            .eq("status", SyncSolanaStatus.SOLANA_WAIT.getCode())
            .eq("is_deleted", 0)
    );
    
    for (SyncSolanaEntity entity : waitList) {
        // 查询链上交易状态
        TransactionStatus status = solanaClient.getTransactionStatus(
            entity.getSignature()
        );
        
        if (status.isConfirmed()) {
            // 确认成功，更新状态和区块高度
            entity.setStatus(SyncSolanaStatus.SOLANA_SUCCESS);
            entity.setSlot(status.getSlot());
            entity.setFee(status.getFee());
            syncSolanaMapper.updateById(entity);
            
            // 回写业务表
            updateRelatedBusinessTable(entity);
        } else if (status.isFailed()) {
            // 失败，设置为异常重试
            entity.setStatus(SyncSolanaStatus.ABNORMAL_RETRY);
            entity.setError(status.getError());
            syncSolanaMapper.updateById(entity);
        }
    }
}
```

#### 步骤5：异常重试机制

```java
// 定时任务：每20秒执行一次
@Scheduled(cron = "*/20 * * * * ?")
public void syncSolanaAbnormalRetry() {
    List<SyncSolanaEntity> retryList = syncSolanaMapper.selectList(
        new QueryWrapper<SyncSolanaEntity>()
            .eq("status", SyncSolanaStatus.ABNORMAL_RETRY.getCode())
            .eq("is_deleted", 0)
            .apply("retry_count < 3")  // 最多重试3次
    );
    
    for (SyncSolanaEntity entity : retryList) {
        try {
            // 重新提交上链
            String newSignature = resubmitToSolana(entity);
            entity.setSignature(newSignature);
            entity.setStatus(SyncSolanaStatus.SOLANA_WAIT);
            entity.setRetryCount(entity.getRetryCount() + 1);
            syncSolanaMapper.updateById(entity);
        } catch (Exception e) {
            if (entity.getRetryCount() >= 2) {
                // 重试3次后仍失败，标记为最终失败
                entity.setStatus(SyncSolanaStatus.SOLANA_FAIL);
                entity.setError(e.getMessage());
                syncSolanaMapper.updateById(entity);
            }
        }
    }
}
```

---

## 4. JSON格式定义

### 4.1 成交记录（TRADE_RECORD）

```json
{
  "tradeRecordId": 12345,
  "bagOrderId": 67890,
  "symbol": "BTCUSDT",
  "side": "BUY",
  "price": "45000.50",
  "volume": "0.5",
  "amount": "22500.25",
  "fee": "22.50",
  "tradeTime": "2026-01-05T12:30:45Z",
  "userAddress": "SolanaAddress...",
  "positionType": "LONG"
}
```

### 4.2 入金（RECHARGE）

```json
{
  "moneyRecordId": 11111,
  "userId": 99999,
  "amount": "10000.00",
  "currency": "USDT",
  "fromAddress": "SourceAddress...",
  "toAddress": "DestAddress...",
  "rechargeTime": "2026-01-05T10:00:00Z"
}
```

### 4.3 出金（WITHDRAW）

```json
{
  "moneyRecordId": 22222,
  "userId": 99999,
  "amount": "5000.00",
  "currency": "USDT",
  "fromAddress": "SourceAddress...",
  "toAddress": "DestAddress...",
  "withdrawTime": "2026-01-05T14:00:00Z"
}
```

### 4.4 跟单池初始化（FOLLOW_POOL_INIT）

```json
{
  "poolId": 33333,
  "traderId": 88888,
  "poolName": "BTC策略池",
  "managementFeeRate": "0.02",
  "performanceFeeRate": "0.20",
  "minInvestAmount": "100.00",
  "maxInvestAmount": "100000.00",
  "initTime": "2026-01-05T09:00:00Z"
}
```

---

## 5. 接口定义

### 5.1 创建上链记录

```java
/**
 * 创建上链同步记录
 * @param type 业务类型
 * @param syncInfoJson JSON格式的同步信息
 * @param correlation 关联业务ID
 * @return 上链记录ID
 */
Long createSyncRecord(
    SyncSolanaType type, 
    String syncInfoJson,
    String correlation
);
```

### 5.2 查询上链状态

```java
/**
 * 根据关联信息查询上链状态
 * @param correlation 关联业务ID
 * @return 上链记录
 */
SyncSolanaEntity querySyncStatus(String correlation);
```

### 5.3 批量查询待上链记录

```java
/**
 * 查询待上链记录（按ID升序）
 * @param limit 查询数量
 * @return 待上链记录列表
 */
List<SyncSolanaEntity> queryPendingRecords(int limit);
```

---

## 6. 定时任务配置

| 任务名称 | Cron表达式 | 执行频率 | 功能说明 |
|---------|-----------|---------|---------|
| `processPendingRecords` | `0/10 * * * * ?` | 每10秒 | 处理 INIT_CREATE 状态的待上链记录 |
| `confirmedTransaction` | `0/5 * * * * ?` | 每5秒 | 确认 SOLANA_WAIT 状态的链上交易 |
| `syncSolanaAbnormalRetry` | `0/20 * * * * ?` | 每20秒 | 重试 ABNORMAL_RETRY 状态的异常记录 |
| `resetFailedRecords` | `0 */10 * * * ?` | 每10分钟 | 重置 SOLANA_FAIL → INIT_CREATE |

---

## 7. 回写业务表规则

### 7.1 成交记录（TRADE_RECORD）

```java
// 更新成交记录表的signature字段
UPDATE trade_record 
SET signature = #{signature}, 
    slot = #{slot}
WHERE id = #{tradeRecordId};

// 更新持仓单表的pda_address字段
UPDATE bag_order 
SET pda_address = #{pdaAddress}
WHERE id = #{bagOrderId};
```

### 7.2 资金变更（RECHARGE/WITHDRAW）

```java
// 更新资金记录表的signature字段
UPDATE money_record 
SET signature = #{signature},
    slot = #{slot},
    status = 'SUCCESS'
WHERE id = #{moneyRecordId};
```

### 7.3 跟单份额（FOLLOW_PURCHASE_SHARES/FOLLOW_REDEEM_SHARES）

```java
// 更新份额变更记录表的signature字段
UPDATE follow_shares_record 
SET signature = #{signature},
    slot = #{slot},
    status = 'SUCCESS'
WHERE id = #{sharesRecordId};
```

---

## 8. 异常处理

### 8.1 上链失败处理

- **状态**: `ABNORMAL_RETRY` → 自动重试（每20秒）
- **最终失败**: 标记为 `SOLANA_FAIL`
- **自动重置**: `SOLANA_FAIL` 状态超过30分钟后，自动重置为 `INIT_CREATE`，重新进入上链队列
- **重置任务**: `resetFailedRecords()` 每10分钟执行一次

### 8.2 出金失败退款

- **状态**: `WITHDRAW_FAIL_REFUND`
- **处理**: 自动触发退款流程，将金额退回用户账户
- **通知**: 发送用户通知和告警

### 8.3 监控告警

- 上链失败率 > 5%：发送告警
- 待上链记录积压 > 1000条：发送告警
- 上链延迟 > 5分钟：发送告警

---

## 9. 性能要求

| 指标 | 要求 |
|------|------|
| 上链吞吐量 | ≥ 100 TPS |
| 上链延迟 | ≤ 30秒（P99） |
| 成功率 | ≥ 99.9% |
| 重试成功率 | ≥ 95% |

---

## 10. 安全要求

1. **数据完整性**：使用数据库事务确保数据一致性
2. **幂等性**：通过 `correlation` 字段防止重复上链
3. **签名验证**：验证链上交易签名的合法性
4. **权限控制**：只有授权服务可以写入 `trade_sync_solana` 表

---

## 11. 测试用例

### 11.1 正常上链流程

1. 创建成交记录 → 状态为 `INIT_CREATE`
2. MQ消息触发上链 → 状态更新为 `SOLANA_WAIT`
3. 5秒后链上确认 → 状态更新为 `SOLANA_SUCCESS`
4. 验证业务表的 `signature` 已回写

### 11.2 上链失败重试

1. 创建上链记录 → 上链失败
2. 状态更新为 `ABNORMAL_RETRY`
3. 20秒后自动重试
4. 重试成功 → 状态为 `SOLANA_SUCCESS`

### 11.3 多次重试失败

1. 创建上链记录 → 上链失败
2. 重试3次仍失败
3. 状态最终为 `SOLANA_FAIL`
4. 触发人工介入告警

---

## 12. 依赖服务

| 服务 | 用途 |
|------|------|
| **backend (Cloudflare Worker)** | 构造 Memo 指令、Privy 钱包签名、提交到 Solana |
| **Privy Server Wallet** | 托管 Solana 钱包私钥 |
| Solana RPC Node | 查询交易确认状态 |
| MySQL数据库 | 存储上链记录 |
| Redis缓存 | 防重和限流 |

### 12.1 backend API 端点

| 端点 | 方法 | 功能 |
|------|------|------|
| `/api/solana-wallet/memo` | POST | 接收 memo 内容，构造交易并上链 |
| `/api/solana-wallet/create` | POST | 为 tradeAccountId 创建 Privy 钱包 |

---

## 13. 参考文档

- [Solana官方文档](https://docs.solana.com/)
