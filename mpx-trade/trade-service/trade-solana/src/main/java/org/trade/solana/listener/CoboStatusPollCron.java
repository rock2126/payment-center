package org.trade.solana.listener;

import com.alibaba.fastjson.JSON;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.trade.solana.entity.CoboTransactionEntity;
import org.trade.solana.enums.CoboTransactionStatus;
import org.trade.solana.service.ICoboTransactionService;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.vo.cobo.CoboTransactionStatusResponse;

import java.util.ArrayList;
import java.util.List;

/**
 * Cobo 交易状态轮询定时任务
 * 用于：
 * 1. 轮询交易状态（提现、转账的状态更新）
 * 2. 重试失败的交易
 * 
 * 注意：充值轮询已移至 CoboDepositPollingTask
 */
@Slf4j
@Component
public class CoboStatusPollCron {

    @Autowired
    private ICfWorkersApiService cfWorkersApiService;

    @Autowired
    private ICoboTransactionService coboTransactionService;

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
}
