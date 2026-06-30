package org.trade.solana.listener;

import com.alibaba.fastjson.JSON;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.trade.solana.entity.PrivyTransactionEntity;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.service.IPrivyTransactionService;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.vo.privy.PrivyTransactionStatusResponse;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Privy 交易状态轮询定时任务
 * 用于：
 * 1. 轮询交易状态（提现、转账的状态更新）
 * 2. 重试失败的交易
 * 
 * 注意：充值轮询已移至 PrivyDepositPollingTask
 */
@Slf4j
@Component
public class PrivyStatusPollCron {

    @Autowired
    private ICfWorkersApiService cfWorkersApiService;

    @Autowired
    private IPrivyTransactionService privyTransactionService;

    /**
     * 轮询退避表：recordId -> 上次轮询时间戳。
     * 防止长期 PENDING 的"僵尸"交易（链上掉链/never landed，getSignatureStatuses 永远查不到 → 永远 PENDING）
     * 被每 30s 重复打 Ankr getSignatureStatuses（占 Ankr credits 56%+ 的头号消耗）。
     */
    private final Map<Long, Long> pollCooldown = new ConcurrentHashMap<>();

    /**
     * 按记录年龄分级的轮询冷却：越老查得越疏，新交易仍每轮即时确认，不拖慢正常确认。
     *   <2min   ：不冷却，每轮都查（Solana 通常十几秒内 finalize）
     *   2-10min ：每 2min 查一次
     *   >10min  ：每 10min 查一次（僵尸兜底，把无限轮询频率压到 1/20）
     */
    private static long cooldownForAge(long ageMillis) {
        if (ageMillis < 120_000L) return 0L;
        if (ageMillis < 600_000L) return 120_000L;
        return 600_000L;
    }

    /**
     * 轮询交易状态
     * 检查待处理的提现和转账交易状态
     * 每 30 秒执行一次（原 5 秒）——降频以减少经 Worker getSignatureStatuses 对 Ankr credits 的消耗。
     */
    @Scheduled(cron = "0/30 * * * * ?")
    public void pollTransactionStatus() {
        log.debug("开始轮询交易状态...");
        try {
            // 查询所有待确认的交易
            List<PrivyTransactionEntity> pendingTransactions = privyTransactionService.getPendingTransactions();

            if (pendingTransactions == null || pendingTransactions.isEmpty()) {
                log.debug("没有待处理的交易");
                return;
            }
            log.debug("发现 {} 笔待处理交易", pendingTransactions.size());

            // 清理过期冷却条目（终态记录不再回到 pending 集，其残留条目按 1h 兜底回收），防止内存泄漏
            long nowTs = System.currentTimeMillis();
            pollCooldown.entrySet().removeIf(e -> nowTs - e.getValue() > 3_600_000L);

            List<Long> confirmedIds = new ArrayList<>();
            List<Long> failedIds = new ArrayList<>();

            for (PrivyTransactionEntity transaction : pendingTransactions) {
                try {
                    // 调用 backend API 查询交易状态（使用 privyTransactionId）
                    String privyTxId = transaction.getPrivyTransactionId();
                    if (privyTxId == null || privyTxId.isEmpty()) {
                        log.warn("交易 {} 没有 privyTransactionId，跳过轮询", transaction.getId());
                        continue;
                    }

                    // 轮询冷却：按记录年龄退避，僵尸记录不再每 30s 重复打 Ankr
                    long now = System.currentTimeMillis();
                    long age = transaction.getCreatedAt() != null ? now - transaction.getCreatedAt() : 0L;
                    long cd = cooldownForAge(age);
                    if (cd > 0) {
                        Long last = pollCooldown.get(transaction.getId());
                        if (last != null && now - last < cd) {
                            continue; // 冷却期内，跳过本轮
                        }
                    }
                    pollCooldown.put(transaction.getId(), now);

                    PrivyTransactionStatusResponse statusResponse =
                        cfWorkersApiService.getTransactionStatus(privyTxId);

                    log.info("交易 {} API响应: success={}, status={}", 
                        transaction.getId(), 
                        statusResponse != null ? statusResponse.getSuccess() : null,
                        statusResponse != null ? statusResponse.getStatus() : null);

                    if (statusResponse != null && statusResponse.getSuccess()) {
                        String newStatus = statusResponse.getStatus();
                        PrivyTransactionStatus privyStatus = convertStatus(newStatus);
                        log.info("交易 {} 状态转换: {} -> {}", transaction.getId(), newStatus, privyStatus);

                        // 状态有变化
                        if (!privyStatus.equals(transaction.getStatus())) {
                            transaction.setStatus(privyStatus);
                            transaction.setTxHash(statusResponse.getTxHash());
                            transaction.setFee(statusResponse.getFee());
                            transaction.setConfirmations(statusResponse.getConfirmations());
                            transaction.setUpdatedAt(statusResponse.getUpdatedAt());

                            if (statusResponse.getFailReason() != null) {
                                transaction.setFailReason(statusResponse.getFailReason());
                            }

                            boolean updated = privyTransactionService.updateById(transaction);
                            if (updated) {
                                if (privyStatus == PrivyTransactionStatus.SUCCESS) {
                                    confirmedIds.add(transaction.getId());
                                    pollCooldown.remove(transaction.getId()); // 终态：清理冷却条目
                                    // 发送 MQ 通知上游
                                    privyTransactionService.notifyTransactionSuccess(transaction);
                                } else if (privyStatus == PrivyTransactionStatus.FAILED) {
                                    failedIds.add(transaction.getId());
                                    pollCooldown.remove(transaction.getId()); // 终态：清理冷却条目
                                    // 发送 MQ 通知上游失败
                                    // privyTransactionService.notifyTransactionFailed(transaction);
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
            List<PrivyTransactionEntity> retryTransactions = privyTransactionService.getRetryTransactions();

            if (retryTransactions == null || retryTransactions.isEmpty()) {
                return;
            }

            int retryCount = 0;
            for (PrivyTransactionEntity transaction : retryTransactions) {
                try {
                    boolean retried = privyTransactionService.retryTransaction(transaction);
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
    private PrivyTransactionStatus convertStatus(String status) {
        if (status == null) {
            return PrivyTransactionStatus.PENDING;
        }
        switch (status.toUpperCase()) {
            case "SUCCESS":
            case "COMPLETED":
            case "CONFIRMED":
                return PrivyTransactionStatus.SUCCESS;
            case "FAILED":
            case "REJECTED":
                return PrivyTransactionStatus.FAILED;
            case "SUBMITTED":
                return PrivyTransactionStatus.SUBMITTED;
            case "CONFIRMING":
                return PrivyTransactionStatus.CONFIRMING;
            case "PENDING":
            default:
                return PrivyTransactionStatus.PENDING;
        }
    }
}
