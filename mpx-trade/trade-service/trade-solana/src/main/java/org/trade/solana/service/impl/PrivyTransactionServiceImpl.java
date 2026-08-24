package org.trade.solana.service.impl;

import com.alibaba.fastjson.JSON;
import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import com.baomidou.mybatisplus.extension.service.impl.ServiceImpl;
import lombok.extern.slf4j.Slf4j;
import org.springblade.common.constant.RedisKey;
import org.springblade.core.redis.cache.BladeRedis;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.trade.solana.entity.PrivyTransactionEntity;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.enums.PrivyTransactionType;
import org.trade.solana.mapper.PrivyTransactionMapper;
import org.trade.solana.service.IPrivyTransactionService;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.vo.privy.PrivyAddressesResponse;
import org.trade.solana.vo.privy.PrivyTransferRequest;
import org.trade.solana.vo.privy.PrivyTransferResponse;

import java.math.BigDecimal;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;

/**
 * Privy 交易记录服务实现类
 */
@Slf4j
@Service
public class PrivyTransactionServiceImpl extends ServiceImpl<PrivyTransactionMapper, PrivyTransactionEntity>
    implements IPrivyTransactionService {

    // 无限重试，不设上限

    @Autowired
    private BladeRedis bladeRedis;

    @Autowired
    private ICfWorkersApiService cfWorkersApiService;

    // ==================== 充值相关 ====================

    @Override
    public List<String> getActiveWalletAddresses() {
        // 优先从 Redis 缓存获取
        Object cached = bladeRedis.get(RedisKey.PRIVY_ACTIVE_WALLETS);
        if (cached != null) {
            List<String> addresses = JSON.parseArray(cached.toString(), String.class);
            if (addresses != null && !addresses.isEmpty()) {
                return addresses;
            }
        }

        // 从 backend API 获取所有钱包地址
        try {
            PrivyAddressesResponse response = cfWorkersApiService.getAllAddresses();
            if (response != null && response.getSuccess() && response.getAddresses() != null) {
                List<String> addresses = response.getAddresses();
                if (!addresses.isEmpty()) {
                    // 缓存 5 分钟
                    bladeRedis.setEx(RedisKey.PRIVY_ACTIVE_WALLETS, JSON.toJSONString(addresses), 300L);
                    return addresses;
                }
            }
        } catch (Exception e) {
            log.error("从 backend 获取钱包地址失败: ", e);
        }

        // 回退：从本地数据库查询有交易记录的地址
        List<String> addresses = this.baseMapper.selectDistinctToAddresses();
        if (addresses != null && !addresses.isEmpty()) {
            bladeRedis.setEx(RedisKey.PRIVY_ACTIVE_WALLETS, JSON.toJSONString(addresses), 300L);
            return addresses;
        }

        return null;
    }

    @Override
    public void addWalletToCache(String walletAddress) {
        if (walletAddress == null || walletAddress.isEmpty()) {
            return;
        }
        try {
            // 获取当前缓存的地址列表
            Object cached = bladeRedis.get(RedisKey.PRIVY_ACTIVE_WALLETS);
            List<String> addresses;
            if (cached != null) {
                addresses = JSON.parseArray(cached.toString(), String.class);
                if (addresses == null) {
                    addresses = new java.util.ArrayList<>();
                }
            } else {
                addresses = new java.util.ArrayList<>();
            }
            
            // 如果不存在则添加
            if (!addresses.contains(walletAddress)) {
                addresses.add(walletAddress);
                // 更新缓存，5 分钟过期
                bladeRedis.setEx(RedisKey.PRIVY_ACTIVE_WALLETS, JSON.toJSONString(addresses), 300L);
                log.info("新钱包地址已加入缓存: {}", walletAddress);
            }
        } catch (Exception e) {
            log.error("添加钱包地址到缓存失败: {}", walletAddress, e);
        }
    }

    @Override
    public Long getLastDepositPollTime() {
        Object time = bladeRedis.get(RedisKey.PRIVY_DEPOSIT_POLL_TIME);
        if (time != null) {
            return Long.parseLong(time.toString());
        }
        // 默认返回 1 小时前
        return System.currentTimeMillis() - 3600000L;
    }

    @Override
    public void updateLastDepositPollTime(Long timestamp) {
        bladeRedis.set(RedisKey.PRIVY_DEPOSIT_POLL_TIME, timestamp.toString());
    }

    @Override
    public boolean isDepositProcessed(String privyTransactionId) {
        // 🔥 如果 ID 为空，无法判断是否已处理，直接返回 false
        if (privyTransactionId == null || privyTransactionId.isEmpty()) {
            return false;
        }
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("privy_transaction_id", privyTransactionId);
        return this.count(queryWrapper) > 0;
    }

    @Override
    public boolean saveDeposit(PrivyTransactionEntity entity) {
        if (entity.getCreatedAt() == null) {
            entity.setCreatedAt(System.currentTimeMillis());
        }
        entity.setUpdatedAt(System.currentTimeMillis());
        entity.setRetryCount(0);
        return this.save(entity);
    }

    @Override
    public void notifyDepositSuccess(PrivyTransactionEntity entity, String tradeAccountId) {
        // RabbitMQ 已废弃，跳过通知
        log.info("[notifyDepositSuccess] 跳过 MQ 通知: tradeAccountId={}, address={}, amount={}",
            tradeAccountId, entity.getToAddress(), entity.getAmount());
    }

    // ==================== 交易状态相关 ====================

    @Override
    public List<PrivyTransactionEntity> getPendingTransactions() {
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.in("status", Arrays.asList(
            PrivyTransactionStatus.PENDING.getCode(),
            PrivyTransactionStatus.SUBMITTED.getCode(),
            PrivyTransactionStatus.CONFIRMING.getCode()
        ));
        queryWrapper.ne("type", PrivyTransactionType.DEPOSIT.getCode()); // 充值单独处理
        queryWrapper.ne("type", PrivyTransactionType.MEMO.getCode()); // Memo 通过 Solana RPC 确认，不需要 Privy 轮询
        // 出金（WITHDRAW）走 Safeheron，privy_transaction_id 是 Safeheron txKey，
        // 用 Privy 端点 /api/v1/transactions/{txKey} 查不到、会把状态错误写回 PENDING；
        // 出金由 TradeSolanaSyncCron.pollSafeheronWithdrawAndCallback 用 Safeheron /withdraw/status 专管。
        queryWrapper.ne("type", PrivyTransactionType.WITHDRAW.getCode());
        // 结算类（changeType 4/6，Safeheron 平台钱包签名）改由 pollSafeheronSettlementAndCallback
        // 用 Safeheron 通用状态接口专管；此处排除，避免用 Privy 端点拿 Safeheron txKey 查不到而误写 PENDING。
        // changeType=3(消费)/5(划转) 用户 Privy 钱包签名（真实签名），不受影响，仍走本轮询。
        queryWrapper.notIn("change_type", Arrays.asList(4, 6));
        queryWrapper.orderByAsc("created_at");
        return this.list(queryWrapper);
    }

    @Override
    public List<PrivyTransactionEntity> getPendingSettlements(int limit) {
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        // 成交盈利/退款(4)、返佣赠金/法币入金/正向调账(6)——经 Safeheron 平台钱包签名的结算
        // （划转 5 和负向调账 3 由用户 Privy 签名，不在此列）
        queryWrapper.in("change_type", Arrays.asList(4, 6));
        // 非终态：排除已成功 / 已失败
        queryWrapper.notIn("status", Arrays.asList(
            PrivyTransactionStatus.SUCCESS.getCode(),
            PrivyTransactionStatus.FAILED.getCode()
        ));
        queryWrapper.isNotNull("sync_solana_id");
        queryWrapper.isNotNull("privy_transaction_id");   // 已提交、拿到 Safeheron txKey 才可查状态
        queryWrapper.ne("privy_transaction_id", "");
        queryWrapper.orderByAsc("id");
        queryWrapper.last("LIMIT " + limit);
        return this.list(queryWrapper);
    }

    @Override
    public void notifyTransactionSuccess(PrivyTransactionEntity entity) {
        // RabbitMQ 已废弃，跳过通知
        log.info("[notifyTransactionSuccess] 跳过 MQ 通知: syncSolanaId={}, tradeAccountId={}",
            entity.getSyncSolanaId(), entity.getTradeAccountId());
    }

    @Override
    public void notifyTransactionFailed(PrivyTransactionEntity entity) {
        // RabbitMQ 已废弃，跳过通知
        log.info("[notifyTransactionFailed] 跳过 MQ 通知: syncSolanaId={}, tradeAccountId={}",
            entity.getSyncSolanaId(), entity.getTradeAccountId());
    }

    // ==================== 重试相关 ====================

    @Override
    public List<PrivyTransactionEntity> getRetryTransactions() {
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("status", PrivyTransactionStatus.RETRY.getCode());
        queryWrapper.orderByAsc("created_at");
        return this.list(queryWrapper);
    }

    @Override
    public List<PrivyTransactionEntity> getPendingWithdrawals(int limit) {
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("type", PrivyTransactionType.WITHDRAW.getCode());
        // 非终态：排除已成功 / 已失败（含被历史 Privy 轮询误写成 PENDING 的，也一并捞到重新确认）
        queryWrapper.notIn("status", Arrays.asList(
            PrivyTransactionStatus.SUCCESS.getCode(),
            PrivyTransactionStatus.FAILED.getCode()
        ));
        queryWrapper.isNotNull("sync_solana_id");
        queryWrapper.isNotNull("privy_transaction_id");      // 已提交、拿到 Safeheron txKey 才可查状态
        queryWrapper.ne("privy_transaction_id", "");
        queryWrapper.orderByAsc("id");
        queryWrapper.last("LIMIT " + limit);
        return this.list(queryWrapper);
    }

    /** 重试次数上限：超过则标记 FAILED 终态，防止"有毒"交易（如余额不足、永不可能成功）无限重试拖垮调度线程 */
    private static final int MAX_RETRY_COUNT = 10;

    /** 热钱包资金不足错误特征（Safeheron 9026 Insufficient amount / 余额不足 / 资金不足）：
     *  可恢复的临时状态，不参与重试上限熔断——保持 RETRY 等补仓，避免被误判终态后永远卡死。 */
    private static boolean isHotWalletInsufficient(PrivyTransactionEntity entity) {
        String reason = entity.getFailReason();
        if (reason == null || reason.isEmpty()) return false;
        return reason.contains("9026")
            || reason.toLowerCase().contains("insufficient")
            || reason.contains("余额不足")
            || reason.contains("资金不足");
    }

    @Override
    public boolean retryTransaction(PrivyTransactionEntity entity) {
        try {
            Integer rc = entity.getRetryCount();
            if (rc != null && rc >= MAX_RETRY_COUNT) {
                // ⚠️ 热钱包资金不足：不标记 FAILED 终态，保持 RETRY 等运维补仓后继续重试
                //（资金不足是平台侧可恢复的临时状态，判死会触发 MUSD 退回 + trade-core 置终态，
                //   用户需重新发起；补仓后本记录即可恢复出金）。
                if (isHotWalletInsufficient(entity)) {
                    entity.setRetryCount(rc + 1);
                    entity.setUpdatedAt(System.currentTimeMillis());
                    this.updateById(entity);
                    log.warn("[retryTransaction] 热钱包资金不足，跳过重试上限熔断、保持 RETRY 等补仓: id={}, retryCount={}",
                            entity.getId(), rc + 1);
                    return false;
                }
                entity.setStatus(PrivyTransactionStatus.FAILED);
                entity.setUpdatedAt(System.currentTimeMillis());
                this.updateById(entity);
                log.warn("[retryTransaction] 交易 id={} 重试达上限 {}，标记 FAILED 终态、停止重试", entity.getId(), MAX_RETRY_COUNT);
                try { notifyTransactionFailed(entity); } catch (Exception ne) { log.error("[retryTransaction] notifyTransactionFailed 异常: ", ne); }
                return false;
            }
            entity.setRetryCount(entity.getRetryCount() + 1);
            entity.setUpdatedAt(System.currentTimeMillis());

            // WITHDRAW / TRANSFER_* 的重试统一由 TradeSolanaSyncCron 负责（扫 trade_solana_sync=10 重跑
            // executeWithdrawWithMemo / executeTransferWithMemo，携带完整 swap 字段与 Memo）。此处跳过，避免：
            //   1) 两个 cron 同时调 backend 造成重复出金/转账（vault drain）；
            //   2) 这里重建请求丢失 isSwap/swapChain/swapChainToken/token，导致多链出金发错到 Solana。
            // 但仍需持久化 retryCount：否则若 trade_solana_sync 侧的记录被终态化（成功/手动失败）后
            // 忘记同步清理本表，这条记录会永远停在 RETRY、每次都在此处跳过，MAX_RETRY_COUNT 熔断也因
            if (entity.getType() == PrivyTransactionType.WITHDRAW
                    || entity.getType() == PrivyTransactionType.TRANSFER_CONSUME
                    || entity.getType() == PrivyTransactionType.TRANSFER_REFUND
                    || entity.getType() == PrivyTransactionType.TRANSFER_COMMISSION
                    || entity.getType() == PrivyTransactionType.TRANSFER_ADJUSTMENT) {
                log.warn("[retryTransaction] 跳过 {} 类型重试，由 TradeSolanaSyncCron 统一管理: id={}",
                    entity.getType(), entity.getId());
                this.updateById(entity);
                return false;
            }

            return this.updateById(entity);
        } catch (Exception e) {
            log.error("重试交易 {} 异常: ", entity.getId(), e);
            return false;
        }
    }

    // ==================== 业务操作 ====================

    @Override
    public PrivyTransactionEntity getByRequestId(String requestId) {
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("request_id", requestId);
        return this.getOne(queryWrapper);
    }

    @Override
    public PrivyTransactionEntity getByCoboTransactionId(String privyTransactionId) {
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("privy_transaction_id", privyTransactionId);
        return this.getOne(queryWrapper);
    }

    @Override
    public PrivyTransactionEntity createWithdrawTransaction(Long syncSolanaId, Long tradeAccountId, String fromAddress,
            String toAddress, BigDecimal amount, String requestId, String memo) {
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setSyncSolanaId(syncSolanaId);
        entity.setTradeAccountId(tradeAccountId);
        entity.setType(PrivyTransactionType.WITHDRAW);
        entity.setChangeType(2);
        entity.setFromAddress(fromAddress);
        entity.setToAddress(toAddress);
        entity.setAmount(amount);
        entity.setToken("USDC");
        entity.setStatus(PrivyTransactionStatus.PENDING);
        entity.setRequestId(requestId != null ? requestId : UUID.randomUUID().toString());
        entity.setMemo(memo);
        entity.setRetryCount(0);
        entity.setCreatedAt(System.currentTimeMillis());
        entity.setUpdatedAt(System.currentTimeMillis());

        this.save(entity);
        return entity;
    }

    @Override
    public PrivyTransactionEntity createTransferTransaction(Long syncSolanaId, Long tradeAccountId, String fromAddress,
            String toAddress, BigDecimal amount, Integer changeType, String requestId, String memo) {
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setSyncSolanaId(syncSolanaId);
        entity.setTradeAccountId(tradeAccountId);
        entity.setType(changeType == 3 ? PrivyTransactionType.TRANSFER_CONSUME
                : (changeType == 6 ? PrivyTransactionType.TRANSFER_COMMISSION
                : PrivyTransactionType.TRANSFER_REFUND));
        entity.setChangeType(changeType);
        entity.setFromAddress(fromAddress);
        entity.setToAddress(toAddress);
        entity.setAmount(amount);
        entity.setToken("USDC");
        entity.setStatus(PrivyTransactionStatus.PENDING);
        entity.setRequestId(requestId != null ? requestId : UUID.randomUUID().toString());
        entity.setMemo(memo);
        entity.setRetryCount(0);
        entity.setCreatedAt(System.currentTimeMillis());
        entity.setUpdatedAt(System.currentTimeMillis());

        this.save(entity);
        return entity;
    }

    // ==================== 上链结果记录相关 ====================

    @Override
    public PrivyTransactionEntity createMemoTransaction(Long syncSolanaId, Long tradeAccountId, String signature,
            String fromAddress, String memo, String correlation) {
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setSyncSolanaId(syncSolanaId);
        entity.setTradeAccountId(tradeAccountId);
        entity.setType(PrivyTransactionType.MEMO);
        entity.setFromAddress(fromAddress);
        entity.setSignature(signature);
        entity.setTxHash(signature);  // 对于 Solana，signature 就是 txHash
        entity.setAmount(BigDecimal.ZERO);  // Memo 交易没有金额
        entity.setToken("SOL");
        entity.setStatus(PrivyTransactionStatus.PENDING);
        entity.setRequestId(UUID.randomUUID().toString());
        entity.setMemo(memo);
        entity.setCorrelation(correlation);
        entity.setRetryCount(0);
        entity.setExplorerUrl("https://solscan.io/tx/" + signature);
        entity.setCreatedAt(System.currentTimeMillis());
        entity.setUpdatedAt(System.currentTimeMillis());

        this.save(entity);
        log.info("创建 Memo 上链记录: syncSolanaId={}, signature={}", syncSolanaId, signature);
        return entity;
    }

    @Override
    public boolean confirmTransactionSuccess(String signature, Long slot, BigDecimal fee) {
        if (signature == null || signature.isEmpty()) {
            return false;
        }
        
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("signature", signature);
        PrivyTransactionEntity entity = this.getOne(queryWrapper);
        
        if (entity == null) {
            log.warn("未找到 signature={} 对应的交易记录", signature);
            return false;
        }
        
        entity.setStatus(PrivyTransactionStatus.SUCCESS);
        entity.setSlot(slot);
        entity.setFee(fee);
        entity.setConfirmedAt(System.currentTimeMillis());
        entity.setUpdatedAt(System.currentTimeMillis());
        
        boolean updated = this.updateById(entity);
        if (updated) {
            log.info("交易确认成功: signature={}, slot={}, fee={}", signature, slot, fee);
        }
        return updated;
    }

    @Override
    public boolean confirmTransactionFailed(String signature, String failReason) {
        if (signature == null || signature.isEmpty()) {
            return false;
        }
        
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("signature", signature);
        PrivyTransactionEntity entity = this.getOne(queryWrapper);
        
        if (entity == null) {
            log.warn("未找到 signature={} 对应的交易记录", signature);
            return false;
        }
        
        entity.setStatus(PrivyTransactionStatus.FAILED);
        entity.setFailReason(failReason);
        entity.setUpdatedAt(System.currentTimeMillis());
        
        boolean updated = this.updateById(entity);
        if (updated) {
            log.info("交易确认失败: signature={}, reason={}", signature, failReason);
        }
        return updated;
    }

    @Override
    public PrivyTransactionEntity getBySignature(String signature) {
        if (signature == null || signature.isEmpty()) {
            return null;
        }
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("signature", signature);
        return this.getOne(queryWrapper);
    }

    @Override
    public PrivyTransactionEntity getBySyncSolanaId(Long syncSolanaId) {
        if (syncSolanaId == null) {
            return null;
        }
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("sync_solana_id", syncSolanaId);
        return this.getOne(queryWrapper);
    }
}
