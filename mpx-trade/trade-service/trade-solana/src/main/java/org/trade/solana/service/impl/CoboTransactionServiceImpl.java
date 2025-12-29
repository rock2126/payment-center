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
import org.trade.solana.entity.CoboTransactionEntity;
import org.trade.solana.enums.CoboTransactionStatus;
import org.trade.solana.enums.CoboTransactionType;
import org.trade.solana.mapper.CoboTransactionMapper;
import org.trade.solana.service.ICoboTransactionService;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.vo.cobo.CoboAddressesResponse;
import org.trade.solana.vo.cobo.CoboTransferRequest;
import org.trade.solana.vo.cobo.CoboTransferResponse;
import org.trade.solana.vo.cobo.CoboWithdrawRequest;
import org.trade.solana.vo.cobo.CoboWithdrawResponse;

import java.math.BigDecimal;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

/**
 * Cobo 交易记录服务实现类
 */
@Slf4j
@Service
public class CoboTransactionServiceImpl extends ServiceImpl<CoboTransactionMapper, CoboTransactionEntity>
    implements ICoboTransactionService {

    private static final int MAX_RETRY_COUNT = 3;

    @Autowired
    private BladeRedis bladeRedis;

    @Autowired
    private RabbitTemplate rabbitTemplate;

    @Autowired
    private ICfWorkersApiService cfWorkersApiService;

    // ==================== 充值相关 ====================

    @Override
    public List<String> getActiveWalletAddresses() {
        // 优先从 Redis 缓存获取
        Object cached = bladeRedis.get(RedisKey.COBO_ACTIVE_WALLETS);
        if (cached != null) {
            List<String> addresses = JSON.parseArray(cached.toString(), String.class);
            if (addresses != null && !addresses.isEmpty()) {
                return addresses;
            }
        }

        // 从 backend API 获取所有钱包地址
        try {
            CoboAddressesResponse response = cfWorkersApiService.getAllAddresses();
            if (response != null && response.getSuccess() && response.getAddresses() != null) {
                List<String> addresses = response.getAddresses();
                if (!addresses.isEmpty()) {
                    // 缓存 5 分钟
                    bladeRedis.setEx(RedisKey.COBO_ACTIVE_WALLETS, JSON.toJSONString(addresses), 300L);
                    return addresses;
                }
            }
        } catch (Exception e) {
            log.error("从 backend 获取钱包地址失败: ", e);
        }

        // 回退：从本地数据库查询有交易记录的地址
        List<String> addresses = this.baseMapper.selectDistinctToAddresses();
        if (addresses != null && !addresses.isEmpty()) {
            bladeRedis.setEx(RedisKey.COBO_ACTIVE_WALLETS, JSON.toJSONString(addresses), 300L);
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
            Object cached = bladeRedis.get(RedisKey.COBO_ACTIVE_WALLETS);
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
                bladeRedis.setEx(RedisKey.COBO_ACTIVE_WALLETS, JSON.toJSONString(addresses), 300L);
                log.info("新钱包地址已加入缓存: {}", walletAddress);
            }
        } catch (Exception e) {
            log.error("添加钱包地址到缓存失败: {}", walletAddress, e);
        }
    }

    @Override
    public Long getLastDepositPollTime() {
        Object time = bladeRedis.get(RedisKey.COBO_DEPOSIT_POLL_TIME);
        if (time != null) {
            return Long.parseLong(time.toString());
        }
        // 默认返回 1 小时前
        return System.currentTimeMillis() - 3600000L;
    }

    @Override
    public void updateLastDepositPollTime(Long timestamp) {
        bladeRedis.set(RedisKey.COBO_DEPOSIT_POLL_TIME, timestamp.toString());
    }

    @Override
    public boolean isDepositProcessed(String coboTransactionId) {
        // 🔥 如果 ID 为空，无法判断是否已处理，直接返回 false
        if (coboTransactionId == null || coboTransactionId.isEmpty()) {
            return false;
        }
        QueryWrapper<CoboTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("cobo_transaction_id", coboTransactionId);
        return this.count(queryWrapper) > 0;
    }

    @Override
    public boolean saveDeposit(CoboTransactionEntity entity) {
        if (entity.getCreatedAt() == null) {
            entity.setCreatedAt(System.currentTimeMillis());
        }
        entity.setUpdatedAt(System.currentTimeMillis());
        entity.setRetryCount(0);
        return this.save(entity);
    }

    @Override
    public void notifyDepositSuccess(CoboTransactionEntity entity, String tradeAccountId) {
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
    public List<CoboTransactionEntity> getPendingTransactions() {
        QueryWrapper<CoboTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.in("status", Arrays.asList(
            CoboTransactionStatus.PENDING.getCode(),
            CoboTransactionStatus.SUBMITTED.getCode(),
            CoboTransactionStatus.CONFIRMING.getCode()
        ));
        queryWrapper.ne("type", CoboTransactionType.DEPOSIT.getCode()); // 充值单独处理
        queryWrapper.orderByAsc("created_at");
        return this.list(queryWrapper);
    }

    @Override
    public void notifyTransactionSuccess(CoboTransactionEntity entity) {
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
    public void notifyTransactionFailed(CoboTransactionEntity entity) {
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
    public List<CoboTransactionEntity> getRetryTransactions() {
        QueryWrapper<CoboTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("status", CoboTransactionStatus.RETRY.getCode());
        queryWrapper.lt("retry_count", MAX_RETRY_COUNT);
        queryWrapper.orderByAsc("created_at");
        return this.list(queryWrapper);
    }

    @Override
    public boolean retryTransaction(CoboTransactionEntity entity) {
        try {
            entity.setRetryCount(entity.getRetryCount() + 1);

            if (entity.getType() == CoboTransactionType.WITHDRAW) {
                // 重试提现
                CoboWithdrawRequest request = new CoboWithdrawRequest();
                request.setTradeAccountId(entity.getTradeAccountId());
                request.setFromAddress(entity.getFromAddress());
                request.setToAddress(entity.getToAddress());
                request.setAmount(entity.getAmount());
                request.setRequestId(entity.getRequestId());

                CoboWithdrawResponse response = cfWorkersApiService.withdraw(request);
                if (response != null && response.getSuccess()) {
                    entity.setStatus(CoboTransactionStatus.PENDING);
                    entity.setCoboTransactionId(response.getCoboTransactionId());
                } else {
                    if (entity.getRetryCount() >= MAX_RETRY_COUNT) {
                        entity.setStatus(CoboTransactionStatus.FAILED);
                        entity.setFailReason("Max retry count exceeded");
                    }
                }
            } else if (entity.getType() == CoboTransactionType.TRANSFER_CONSUME 
                    || entity.getType() == CoboTransactionType.TRANSFER_REFUND) {
                // 重试转账
                CoboTransferRequest request = new CoboTransferRequest();
                request.setTradeAccountId(entity.getTradeAccountId());
                request.setFromAddress(entity.getFromAddress());
                request.setToAddress(entity.getToAddress());
                request.setAmount(entity.getAmount());
                request.setChangeType(entity.getChangeType());
                request.setRequestId(entity.getRequestId());

                CoboTransferResponse response = cfWorkersApiService.transfer(request);
                if (response != null && response.getSuccess()) {
                    entity.setStatus(CoboTransactionStatus.PENDING);
                    entity.setCoboTransactionId(response.getCoboTransactionId());
                } else {
                    if (entity.getRetryCount() >= MAX_RETRY_COUNT) {
                        entity.setStatus(CoboTransactionStatus.FAILED);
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
    public CoboTransactionEntity getByRequestId(String requestId) {
        QueryWrapper<CoboTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("request_id", requestId);
        return this.getOne(queryWrapper);
    }

    @Override
    public CoboTransactionEntity getByCoboTransactionId(String coboTransactionId) {
        QueryWrapper<CoboTransactionEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("cobo_transaction_id", coboTransactionId);
        return this.getOne(queryWrapper);
    }

    @Override
    public CoboTransactionEntity createWithdrawTransaction(Long syncSolanaId, Long tradeAccountId, String fromAddress,
            String toAddress, BigDecimal amount, String requestId, String memo) {
        
        CoboTransactionEntity entity = new CoboTransactionEntity();
        entity.setSyncSolanaId(syncSolanaId);
        entity.setTradeAccountId(tradeAccountId);
        entity.setType(CoboTransactionType.WITHDRAW);
        entity.setChangeType(2);
        entity.setFromAddress(fromAddress);
        entity.setToAddress(toAddress);
        entity.setAmount(amount);
        entity.setToken("USDC");
        entity.setStatus(CoboTransactionStatus.PENDING);
        entity.setRequestId(requestId != null ? requestId : UUID.randomUUID().toString());
        entity.setMemo(memo);
        entity.setRetryCount(0);
        entity.setCreatedAt(System.currentTimeMillis());
        entity.setUpdatedAt(System.currentTimeMillis());

        this.save(entity);
        return entity;
    }

    @Override
    public CoboTransactionEntity createTransferTransaction(Long syncSolanaId, Long tradeAccountId, String fromAddress,
            String toAddress, BigDecimal amount, Integer changeType, String requestId, String memo) {
        
        CoboTransactionEntity entity = new CoboTransactionEntity();
        entity.setSyncSolanaId(syncSolanaId);
        entity.setTradeAccountId(tradeAccountId);
        entity.setType(changeType == 3 ? CoboTransactionType.TRANSFER_CONSUME : CoboTransactionType.TRANSFER_REFUND);
        entity.setChangeType(changeType);
        entity.setFromAddress(fromAddress);
        entity.setToAddress(toAddress);
        entity.setAmount(amount);
        entity.setToken("USDC");
        entity.setStatus(CoboTransactionStatus.PENDING);
        entity.setRequestId(requestId != null ? requestId : UUID.randomUUID().toString());
        entity.setMemo(memo);
        entity.setRetryCount(0);
        entity.setCreatedAt(System.currentTimeMillis());
        entity.setUpdatedAt(System.currentTimeMillis());

        this.save(entity);
        return entity;
    }
}
