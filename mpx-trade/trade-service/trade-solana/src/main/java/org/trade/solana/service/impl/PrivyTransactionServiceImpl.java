package org.trade.solana.service.impl;

import com.alibaba.fastjson.JSON;
import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import com.baomidou.mybatisplus.extension.service.impl.ServiceImpl;
import lombok.extern.slf4j.Slf4j;
import org.springblade.common.constant.RedisKey;
import org.springblade.core.redis.cache.BladeRedis;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.trade.solana.constant.TradeMqConstant;
import org.trade.solana.entity.PrivyTransactionEntity;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.enums.PrivyTransactionType;
import org.trade.solana.mapper.PrivyTransactionMapper;
import org.trade.solana.service.IPrivyTransactionService;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.vo.privy.PrivyAddressesResponse;
import org.trade.solana.vo.privy.PrivyTransferRequest;
import org.trade.solana.vo.privy.PrivyTransferResponse;
import org.trade.solana.vo.privy.PrivyWithdrawRequest;
import org.trade.solana.vo.privy.PrivyWithdrawResponse;

import java.math.BigDecimal;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Privy 交易记录服务实现类
 */
@Slf4j
@Service
public class PrivyTransactionServiceImpl extends ServiceImpl<PrivyTransactionMapper, PrivyTransactionEntity>
    implements IPrivyTransactionService {

    private static final int MAX_RETRY_COUNT = 3;

    @Autowired
    private BladeRedis bladeRedis;

    @Autowired(required = false)
    private RabbitTemplate rabbitTemplate;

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
        try {
            // 充值回调格式（发到 queue.funds.deposit.callback）
            Map<String, Object> message = new HashMap<>();
            message.put("address", entity.getToAddress());     // 充值地址
            message.put("amount", entity.getAmount());         // 充值金额
            message.put("fee", entity.getFee());               // gas费
            message.put("slot", entity.getSlot());             // 区块高度
            message.put("signature", entity.getTxHash());      // 区块链浏览器查询Hash
            message.put("tradeAccountId", tradeAccountId);     // 🔥 交易账户ID

            rabbitTemplate.convertAndSend(
                TradeMqConstant.FUNDS_DEPOSIT_EXCHANGE,
                TradeMqConstant.FUNDS_DEPOSIT_ROUTING_KEY,
                JSON.toJSONString(message)
            );
            log.info("发送充值回调通知: {}", JSON.toJSONString(message));
        } catch (Exception e) {
            log.error("发送充值回调通知失败: ", e);
        }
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
        queryWrapper.orderByAsc("created_at");
        return this.list(queryWrapper);
    }

    @Override
    public void notifyTransactionSuccess(PrivyTransactionEntity entity) {
        try {
            Map<String, Object> message = new HashMap<>();
            // 使用文档要求的参数格式（syncSolanaId 与请求配对）
            message.put("syncSolanaId", entity.getSyncSolanaId());  // 标识ID（与请求配对）
            message.put("status", true);                             // 成功
            message.put("fee", entity.getFee());                     // gas费
            message.put("slot", entity.getSlot());                   // 区块高度
            message.put("signature", entity.getTxHash());            // 区块链浏览器查询Hash
            
            // 保留额外信息便于调试
            message.put("tradeAccountId", entity.getTradeAccountId());
            message.put("changeType", entity.getChangeType());
            message.put("amount", entity.getAmount());

            rabbitTemplate.convertAndSend(
                TradeMqConstant.FUNDS_STATUS_EXCHANGE,
                TradeMqConstant.FUNDS_STATUS_ROUTING_KEY,
                JSON.toJSONString(message)
            );
            log.info("发送交易成功通知: {}", JSON.toJSONString(message));
        } catch (Exception e) {
            log.error("发送交易成功通知失败: ", e);
        }
    }

    @Override
    public void notifyTransactionFailed(PrivyTransactionEntity entity) {
        try {
            Map<String, Object> message = new HashMap<>();
            // 使用文档要求的参数格式（syncSolanaId 与请求配对）
            message.put("syncSolanaId", entity.getSyncSolanaId());    // 标识ID（与请求配对）
            message.put("status", false);                              // 失败
            message.put("fee", entity.getFee());                       // gas费
            message.put("slot", entity.getSlot());                     // 区块高度
            message.put("signature", entity.getTxHash());              // 区块链浏览器查询Hash
            
            // 保留额外信息
            message.put("tradeAccountId", entity.getTradeAccountId());
            message.put("changeType", entity.getChangeType());
            message.put("amount", entity.getAmount());
            message.put("failReason", entity.getFailReason());

            rabbitTemplate.convertAndSend(
                TradeMqConstant.FUNDS_STATUS_EXCHANGE,
                TradeMqConstant.FUNDS_STATUS_ROUTING_KEY,
                JSON.toJSONString(message)
            );
            log.info("发送交易失败通知: {}", JSON.toJSONString(message));
        } catch (Exception e) {
            log.error("发送交易失败通知失败: ", e);
        }
    }

    // ==================== 重试相关 ====================

    @Override
    public List<PrivyTransactionEntity> getRetryTransactions() {
        QueryWrapper<PrivyTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("status", PrivyTransactionStatus.RETRY.getCode());
        queryWrapper.lt("retry_count", MAX_RETRY_COUNT);
        queryWrapper.orderByAsc("created_at");
        return this.list(queryWrapper);
    }

    @Override
    public boolean retryTransaction(PrivyTransactionEntity entity) {
        try {
            entity.setRetryCount(entity.getRetryCount() + 1);

            if (entity.getType() == PrivyTransactionType.WITHDRAW) {
                // 重试提现
                PrivyWithdrawRequest request = new PrivyWithdrawRequest();
                request.setTradeAccountId(entity.getTradeAccountId());
                request.setFromAddress(entity.getFromAddress());
                request.setToAddress(entity.getToAddress());
                request.setAmount(entity.getAmount());
                request.setRequestId(entity.getRequestId());

                PrivyWithdrawResponse response = cfWorkersApiService.withdraw(request);
                if (response != null && response.getSuccess()) {
                    entity.setStatus(PrivyTransactionStatus.PENDING);
                    entity.setPrivyTransactionId(response.getPrivyTransactionId());
                } else {
                    if (entity.getRetryCount() >= MAX_RETRY_COUNT) {
                        entity.setStatus(PrivyTransactionStatus.FAILED);
                        entity.setFailReason("Max retry count exceeded");
                    }
                }
            } else if (entity.getType() == PrivyTransactionType.TRANSFER_CONSUME 
                    || entity.getType() == PrivyTransactionType.TRANSFER_REFUND) {
                // 重试转账
                PrivyTransferRequest request = new PrivyTransferRequest();
                request.setTradeAccountId(entity.getTradeAccountId());
                request.setFromAddress(entity.getFromAddress());
                request.setToAddress(entity.getToAddress());
                request.setAmount(entity.getAmount());
                request.setChangeType(entity.getChangeType());
                request.setRequestId(entity.getRequestId());

                PrivyTransferResponse response = cfWorkersApiService.transfer(request);
                if (response != null && response.getSuccess()) {
                    entity.setStatus(PrivyTransactionStatus.PENDING);
                    entity.setPrivyTransactionId(response.getPrivyTransactionId());
                } else {
                    if (entity.getRetryCount() >= MAX_RETRY_COUNT) {
                        entity.setStatus(PrivyTransactionStatus.FAILED);
                        entity.setFailReason("Max retry count exceeded");
                    }
                }
            }

            entity.setUpdatedAt(System.currentTimeMillis());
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
        entity.setType(changeType == 3 ? PrivyTransactionType.TRANSFER_CONSUME : PrivyTransactionType.TRANSFER_REFUND);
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
