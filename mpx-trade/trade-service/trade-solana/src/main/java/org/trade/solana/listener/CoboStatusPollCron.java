package org.trade.solana.listener;

import com.alibaba.fastjson.JSON;
import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.trade.solana.entity.CoboTransactionEntity;
import org.trade.solana.enums.CoboTransactionStatus;
import org.trade.solana.enums.CoboTransactionType;
import org.trade.solana.service.ICoboTransactionService;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.vo.cobo.CoboDepositsResponse;
import org.trade.solana.vo.cobo.CoboTransactionStatusResponse;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Collectors;

/**
 * Cobo 交易状态轮询定时任务
 * 用于：
 * 1. 轮询充值记录（从 backend 拉取新的充值）
 * 2. 轮询交易状态（提现、转账的状态更新）
 */
@Slf4j
@Component
public class CoboStatusPollCron {

    @Autowired
    private ICfWorkersApiService cfWorkersApiService;

    @Autowired
    private ICoboTransactionService coboTransactionService;

    /**
     * 轮询充值记录
     * 定时从 backend 拉取新的充值记录
     * 每 10 秒执行一次
     */
    @Scheduled(cron = "0/10 * * * * ?")
    public void pollDeposits() {
        try {
            // 获取所有需要监听充值的钱包地址
            List<String> addresses = coboTransactionService.getActiveWalletAddresses();
            if (addresses == null || addresses.isEmpty()) {
                return;
            }

            // 获取上次轮询时间
            Long lastPollTime = coboTransactionService.getLastDepositPollTime();

            // 调用 backend API 获取新的充值记录
            CoboDepositsResponse response = cfWorkersApiService.getPendingDeposits(addresses, lastPollTime);

            if (response != null && response.getSuccess() && response.getDeposits() != null) {
                List<CoboDepositsResponse.DepositRecord> newDeposits = response.getDeposits();
                int processedCount = 0;

                for (CoboDepositsResponse.DepositRecord deposit : newDeposits) {
                    // 检查是否已经处理过
                    if (!coboTransactionService.isDepositProcessed(deposit.getCoboTransactionId())) {
                        // 保存充值记录
                        CoboTransactionEntity entity = new CoboTransactionEntity();
                        entity.setCoboTransactionId(deposit.getCoboTransactionId());
                        entity.setType(CoboTransactionType.DEPOSIT);
                        entity.setToAddress(deposit.getAddress());
                        entity.setFromAddress(deposit.getFromAddress());
                        // 将金额从人类可读格式转换为最小单位（USDC/USDT: 6 decimals）
                        BigDecimal amountInSmallestUnit = convertToSmallestUnit(deposit.getAmount(), deposit.getToken());
                        entity.setAmount(amountInSmallestUnit);
                        entity.setToken(deposit.getToken());
                        entity.setStatus(convertStatus(deposit.getStatus()));
                        entity.setTxHash(deposit.getTxHash());
                        entity.setConfirmations(deposit.getConfirmations());
                        entity.setCreatedAt(deposit.getCreatedAt());
                        entity.setConfirmedAt(deposit.getConfirmedAt());

                        boolean saved = coboTransactionService.saveDeposit(entity);
                        if (saved) {
                            processedCount++;
                            // 如果充值已确认，发送 MQ 通知上游
                            String status = deposit.getStatus();
                            if ("SUCCESS".equalsIgnoreCase(status) || "confirmed".equalsIgnoreCase(status)) {
                                coboTransactionService.notifyDepositSuccess(entity);
                            }
                        }
                    }
                }

                if (processedCount > 0) {
                    log.info("轮询充值记录完成，新增 {} 条", processedCount);
                }

                // 更新轮询时间
                coboTransactionService.updateLastDepositPollTime(System.currentTimeMillis());
            }
        } catch (Exception e) {
            log.error("轮询充值记录异常: ", e);
        }
    }

    /**
     * 轮询交易状态
     * 检查待处理的提现和转账交易状态
     * 每 5 秒执行一次
     */
    @Scheduled(cron = "0/5 * * * * ?")
    public void pollTransactionStatus() {
        log.info("开始轮询交易状态...");
        try {
            // 查询所有待确认的交易
            List<CoboTransactionEntity> pendingTransactions = coboTransactionService.getPendingTransactions();

            if (pendingTransactions == null || pendingTransactions.isEmpty()) {
                log.debug("没有待处理的交易");
                return;
            }
            log.info("发现 {} 笔待处理交易", pendingTransactions.size());

            List<Long> confirmedIds = new ArrayList<>();
            List<Long> failedIds = new ArrayList<>();

            for (CoboTransactionEntity transaction : pendingTransactions) {
                try {
                    // 调用 backend API 查询交易状态（使用 coboTransactionId）
                    String coboTxId = transaction.getCoboTransactionId();
                    if (coboTxId == null || coboTxId.isEmpty()) {
                        log.warn("交易 {} 没有 coboTransactionId，跳过轮询", transaction.getId());
                        continue;
                    }
                    CoboTransactionStatusResponse statusResponse = 
                        cfWorkersApiService.getTransactionStatus(coboTxId);

                    log.info("交易 {} API响应: success={}, status={}", 
                        transaction.getId(), 
                        statusResponse != null ? statusResponse.getSuccess() : null,
                        statusResponse != null ? statusResponse.getStatus() : null);

                    if (statusResponse != null && statusResponse.getSuccess()) {
                        String newStatus = statusResponse.getStatus();
                        CoboTransactionStatus coboStatus = convertStatus(newStatus);
                        log.info("交易 {} 状态转换: {} -> {}", transaction.getId(), newStatus, coboStatus);

                        // 状态有变化
                        if (!coboStatus.equals(transaction.getStatus())) {
                            transaction.setStatus(coboStatus);
                            transaction.setTxHash(statusResponse.getTxHash());
                            transaction.setFee(statusResponse.getFee());
                            transaction.setConfirmations(statusResponse.getConfirmations());
                            transaction.setUpdatedAt(statusResponse.getUpdatedAt());

                            if (statusResponse.getFailReason() != null) {
                                transaction.setFailReason(statusResponse.getFailReason());
                            }

                            boolean updated = coboTransactionService.updateById(transaction);
                            if (updated) {
                                if (coboStatus == CoboTransactionStatus.SUCCESS) {
                                    confirmedIds.add(transaction.getId());
                                    // 发送 MQ 通知上游
                                    coboTransactionService.notifyTransactionSuccess(transaction);
                                } else if (coboStatus == CoboTransactionStatus.FAILED) {
                                    failedIds.add(transaction.getId());
                                    // 发送 MQ 通知上游失败
                                    // coboTransactionService.notifyTransactionFailed(transaction);
                                }
                            }
                        }
                    }
                } catch (Exception e) {
                    log.error("查询交易 {} 状态异常: ", transaction.getRequestId(), e);
                }
            }

            if (!confirmedIds.isEmpty() || !failedIds.isEmpty()) {
                log.info("轮询交易状态完成，成功: {}, 失败: {}", 
                    JSON.toJSONString(confirmedIds), JSON.toJSONString(failedIds));
            }
        } catch (Exception e) {
            log.error("轮询交易状态异常: ", e);
        }
    }

    /**
     * 重试失败的交易
     * 每 30 秒执行一次
     */
    @Scheduled(cron = "0/30 * * * * ?")
    public void retryFailedTransactions() {
        try {
            // 查询需要重试的交易
            List<CoboTransactionEntity> retryTransactions = coboTransactionService.getRetryTransactions();

            if (retryTransactions == null || retryTransactions.isEmpty()) {
                return;
            }

            int retryCount = 0;
            for (CoboTransactionEntity transaction : retryTransactions) {
                try {
                    boolean retried = coboTransactionService.retryTransaction(transaction);
                    if (retried) {
                        retryCount++;
                    }
                } catch (Exception e) {
                    log.error("重试交易 {} 异常: ", transaction.getId(), e);
                }
            }

            if (retryCount > 0) {
                log.info("重试交易完成，共重试 {} 笔", retryCount);
            }
        } catch (Exception e) {
            log.error("重试失败交易异常: ", e);
        }
    }

    /**
     * 转换交易状态
     */
    private CoboTransactionStatus convertStatus(String status) {
        if (status == null) {
            return CoboTransactionStatus.PENDING;
        }
        switch (status.toUpperCase()) {
            case "SUCCESS":
            case "COMPLETED":
            case "CONFIRMED":
                return CoboTransactionStatus.SUCCESS;
            case "FAILED":
            case "REJECTED":
                return CoboTransactionStatus.FAILED;
            case "SUBMITTED":
                return CoboTransactionStatus.SUBMITTED;
            case "CONFIRMING":
                return CoboTransactionStatus.CONFIRMING;
            case "PENDING":
            default:
                return CoboTransactionStatus.PENDING;
        }
    }

    /**
     * 将金额从人类可读格式转换为最小单位
     * @param amount 人类可读格式金额（如 1.5 表示 1.5 USDC）
     * @param token 代币类型（如 SOL_USDC, SOL_USDT）
     * @return 最小单位金额（如 1500000 表示 1.5 USDC）
     */
    private BigDecimal convertToSmallestUnit(BigDecimal amount, String token) {
        if (amount == null) {
            return BigDecimal.ZERO;
        }
        
        // 获取代币小数位数
        int decimals = getTokenDecimals(token);
        
        // 乘以 10^decimals 转换为最小单位
        BigDecimal multiplier = BigDecimal.TEN.pow(decimals);
        return amount.multiply(multiplier);
    }

    /**
     * 获取代币的小数位数
     * @param token 代币类型
     * @return 小数位数
     */
    private int getTokenDecimals(String token) {
        if (token == null) {
            return 6; // 默认 6 位
        }
        
        // 根据代币类型返回小数位数
        // SOL_USDC, SOL_USDT, TRON_USDT 等都是 6 位
        // 如果未来有其他代币，可以在这里添加
        String upperToken = token.toUpperCase();
        if (upperToken.contains("USDC") || upperToken.contains("USDT")) {
            return 6;
        }
        // SOL 原生币是 9 位
        if (upperToken.equals("SOL") || upperToken.equals("SOL_SOL")) {
            return 9;
        }
        // 默认 6 位
        return 6;
    }
}
