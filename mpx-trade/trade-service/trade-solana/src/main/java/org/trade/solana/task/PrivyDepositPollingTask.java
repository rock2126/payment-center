package org.trade.solana.task;

import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.trade.solana.entity.PrivyTransactionEntity;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.enums.PrivyTransactionType;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.service.IPrivyTransactionService;
import org.trade.solana.service.ITradeCoreCallbackService;
import org.trade.solana.vo.privy.PrivyDepositsResponse;
import org.trade.solana.vo.privy.PrivyTransactionStatusResponse;

import java.math.BigDecimal;
import java.util.List;

/**
 * Cobo 充值轮询定时任务
 * 
 * 定期从 backend 获取待处理的充值，并更新本地记录
 * 同时轮询已提交交易的状态
 */
@Slf4j
@Component
public class PrivyDepositPollingTask {

    @Autowired
    private IPrivyTransactionService privyTransactionService;

    @Autowired
    private ICfWorkersApiService cfWorkersApiService;

    @Autowired
    private ITradeCoreCallbackService tradeCoreCallbackService;

    /**
     * 轮询充值（每 30 秒执行一次）
     */
    @Scheduled(fixedDelay = 30000)
    public void pollDeposits() {
        try {
            log.info("🔄 开始轮询充值...");

            // 1. 获取活跃钱包地址
            List<String> addresses = privyTransactionService.getActiveWalletAddresses();
            if (addresses == null || addresses.isEmpty()) {
                log.info("⚠️ 没有活跃钱包地址，跳过轮询");
                return;
            }
            log.info("📍 获取到 {} 个活跃钱包地址", addresses.size());

            // 2. 获取上次轮询时间
            Long lastPollTime = privyTransactionService.getLastDepositPollTime();
            log.info("📅 lastPollTime={}, 即 {}", lastPollTime, new java.util.Date(lastPollTime));

            // 3. 分页获取待处理充值
            int totalProcessed = 0;
            int totalSeen = 0;
            Long currentSince = lastPollTime;
            // 游标只前进：初始化为 lastPollTime，防止 D1 中 TEXT 存储的 created_at 导致倒退
            // D1 bug：TEXT 类型 created_at 在 SQLite 中恒大于任意整数，但读出来是旧时间戳
            long lastSeenCursor = lastPollTime;

            do {
                log.info("🔍 调用 getPendingDeposits, since={}, addresses.size={}", currentSince, addresses.size());
                PrivyDepositsResponse response = cfWorkersApiService.getPendingDeposits(addresses, currentSince, 100);
                log.info("📥 API 响应: success={}, deposits.size={}",
                    response != null ? response.getSuccess() : "null",
                    response != null && response.getDeposits() != null ? response.getDeposits().size() : 0);
                if (response == null || !response.getSuccess() || response.getDeposits() == null || response.getDeposits().isEmpty()) {
                    log.info("📭 没有找到待处理的充值");
                    break;
                }

                // 4. 处理每笔充值
                for (PrivyDepositsResponse.DepositRecord deposit : response.getDeposits()) {
                    totalSeen++;
                    if (processDeposit(deposit)) {
                        totalProcessed++;
                    }
                }

                // 游标只前进：忽略比当前 lastSeenCursor 更早的 nextCursor
                if (response.getNextCursor() != null) {
                    try {
                        long parsedCursor = Long.parseLong(response.getNextCursor());
                        if (parsedCursor > lastSeenCursor) {
                            lastSeenCursor = parsedCursor;
                        } else {
                            log.warn("⚠️ nextCursor({}) ≤ lastSeenCursor({})，跳过（D1 TEXT 时间戳 bug）", parsedCursor, lastSeenCursor);
                        }
                    } catch (NumberFormatException e) {
                        log.warn("无法解析 nextCursor: {}", response.getNextCursor());
                    }
                }

                // 继续下一页（hasMore=true 且游标已推进时）
                if (Boolean.TRUE.equals(response.getHasMore()) && lastSeenCursor > currentSince) {
                    currentSince = lastSeenCursor;
                } else {
                    break;
                }
            } while (true);

            // 5. 更新轮询时间：游标推进了用游标，否则用当前时间
            //    backend 查询条件是 createdAt > since（严格大于）
            if (totalSeen > 0) {
                long newPollTime = lastSeenCursor > lastPollTime ? lastSeenCursor : System.currentTimeMillis();
                privyTransactionService.updateLastDepositPollTime(newPollTime);
                log.info("充值轮询完成，处理了 {}/{} 笔（新/总），lastPollTime 推进到 {}", totalProcessed, totalSeen, newPollTime);
            } else {
                log.debug("没有待处理的充值");
            }
        } catch (Exception e) {
            log.error("轮询充值异常: ", e);
        }
    }

    /**
     * 处理单笔充值
     * @return true 如果充值被成功处理，false 如果跳过（已处理/异常）
     */
    private boolean processDeposit(PrivyDepositsResponse.DepositRecord deposit) {
        try {
            // 🔥 使用 Backend 返回的 id（如 DEP-xxx）作为唯一标识进行去重
            // 如果 privyTransactionId 为 null，则使用 id 字段
            String uniqueId = deposit.getPrivyTransactionId() != null 
                ? deposit.getPrivyTransactionId() 
                : deposit.getId();
            
            // 检查是否已处理
            if (uniqueId != null && privyTransactionService.isDepositProcessed(uniqueId)) {
                log.info("充值已处理，跳过: id={}, createdAt={}", uniqueId, deposit.getCreatedAt());
                return false;  // 🔥 已处理，返回 false
            }

            // 创建本地记录
            PrivyTransactionEntity entity = new PrivyTransactionEntity();
            // 🔥 存储唯一标识（优先使用 privyTransactionId，否则使用 id）
            entity.setPrivyTransactionId(uniqueId);
            entity.setType(PrivyTransactionType.DEPOSIT);
            entity.setChangeType(1);
            entity.setToAddress(deposit.getAddress());
            entity.setFromAddress(deposit.getFromAddress());
            // 直接存储人类可读格式金额（如 10.00），不转换为最小单位
            // MQ 通知和 callbackWalletRecharge 都期望人类可读格式
            entity.setAmount(deposit.getAmount());
            entity.setToken(deposit.getToken() != null ? deposit.getToken() : "USDC");
            entity.setTxHash(deposit.getTxHash());
            entity.setFee(deposit.getFee());           // Gas 费用
            entity.setSlot(deposit.getSlot());         // 区块高度
            entity.setStatus(PrivyTransactionStatus.SUCCESS);
            entity.setConfirmedAt(System.currentTimeMillis());

            // 📥 入金回调字段（worker 返回的原始链 + 合约，便于日志核对）
            log.info("📥 入金回调字段: depositId={}, coinKey={}, amount={}, chainNetwork={}, contractAddress={}, txHash={}",
                uniqueId, deposit.getToken(), deposit.getAmount(),
                deposit.getChainNetwork(), deposit.getContractAddress(), deposit.getTxHash());

            // 保存记录
            if (privyTransactionService.saveDeposit(entity)) {
                // 发送充值成功通知（包含 tradeAccountId）
                String tradeAccountId = deposit.getTradeAccountId();
                privyTransactionService.notifyDepositSuccess(entity, tradeAccountId);
                
                // 🔥 回调交易系统 - 钱包充值通知
                try {
                    if (tradeAccountId != null && !tradeAccountId.isEmpty()) {
                        Long accountId = Long.parseLong(tradeAccountId);
                        BigDecimal humanReadableAmount = deposit.getAmount();
                        // 传入 coinKey（即 tokenId，如 SOL_USDC / ETH_USDT / TRON_USDT），供 trade-core 区分链/币种
                        String coinKey = deposit.getToken(); // token 字段已是完整 coinKey
                        // 原始入金链网络 + 合约地址（direct 模式资金以 SOL_USDC 上账，但保留用户实际充值的链/合约）
                        tradeCoreCallbackService.callbackWalletRecharge(
                            accountId,
                            deposit.getAddress(),
                            humanReadableAmount,
                            deposit.getTxHash(),
                            deposit.getFee(),
                            deposit.getSlot(),
                            coinKey,
                            deposit.getChainNetwork(),
                            deposit.getContractAddress()
                        );
                    }
                } catch (Exception callbackEx) {
                    log.error("回调交易系统充值通知失败: tradeAccountId={}, error={}", 
                        tradeAccountId, callbackEx.getMessage());
                    // 回调失败不影响主流程
                }
                
                log.info("充值处理成功: depositId={}, amount={} USD, tradeAccountId={}, chainNetwork={}, contractAddress={}",
                    uniqueId, deposit.getAmount(), tradeAccountId, deposit.getChainNetwork(), deposit.getContractAddress());
                return true;  // 🔥 成功处理，返回 true
            }
            return false;  // 🔥 保存失败，返回 false
        } catch (Exception e) {
            log.error("处理充值异常: depositId={}, error={}", 
                deposit.getId() != null ? deposit.getId() : deposit.getPrivyTransactionId(), 
                e.getMessage());
            return false;  // 🔥 异常，返回 false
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

    /**
     * 轮询交易状态（每 60 秒执行一次）
     */
    @Scheduled(fixedDelay = 60000)
    public void pollTransactionStatus() {
        try {
            log.debug("开始轮询交易状态...");

            // 获取待确认的交易
            List<PrivyTransactionEntity> pendingTxs = privyTransactionService.getPendingTransactions();
            if (pendingTxs == null || pendingTxs.isEmpty()) {
                log.debug("没有待确认的交易");
                return;
            }

            for (PrivyTransactionEntity tx : pendingTxs) {
                pollSingleTransaction(tx);
            }

            log.debug("交易状态轮询完成，处理了 {} 笔", pendingTxs.size());
        } catch (Exception e) {
            log.error("轮询交易状态异常: ", e);
        }
    }

    /**
     * 轮询单笔交易状态
     */
    private void pollSingleTransaction(PrivyTransactionEntity tx) {
        try {
            if (tx.getPrivyTransactionId() == null) {
                return;
            }

            PrivyTransactionStatusResponse response = cfWorkersApiService.getTransactionStatus(tx.getPrivyTransactionId());
            if (response == null || !response.getSuccess()) {
                return;
            }

            String status = response.getStatus();
            if ("SUCCESS".equalsIgnoreCase(status) || "COMPLETED".equalsIgnoreCase(status)) {
                // 交易成功
                tx.setStatus(PrivyTransactionStatus.SUCCESS);
                tx.setTxHash(response.getTxHash());
                tx.setFee(response.getFee());
                tx.setConfirmations(response.getConfirmations());
                tx.setConfirmedAt(System.currentTimeMillis());
                tx.setUpdatedAt(System.currentTimeMillis());
                privyTransactionService.updateById(tx);
                privyTransactionService.notifyTransactionSuccess(tx);
                log.info("交易确认成功: requestId={}, txHash={}", tx.getRequestId(), tx.getTxHash());
            } else if ("FAILED".equalsIgnoreCase(status) || "REJECTED".equalsIgnoreCase(status)) {
                // 交易失败
                tx.setStatus(PrivyTransactionStatus.FAILED);
                tx.setFailReason(response.getFailReason());
                tx.setUpdatedAt(System.currentTimeMillis());
                privyTransactionService.updateById(tx);
                privyTransactionService.notifyTransactionFailed(tx);
                log.warn("交易失败: requestId={}, reason={}", tx.getRequestId(), tx.getFailReason());
            } else if ("CONFIRMING".equalsIgnoreCase(status)) {
                // 确认中，更新确认数
                tx.setStatus(PrivyTransactionStatus.CONFIRMING);
                tx.setConfirmations(response.getConfirmations());
                tx.setUpdatedAt(System.currentTimeMillis());
                privyTransactionService.updateById(tx);
            }
            // 其他状态保持不变
        } catch (Exception e) {
            log.error("轮询单笔交易状态异常: requestId={}, error={}", tx.getRequestId(), e.getMessage());
        }
    }

    /**
     * 重试失败的交易（每 5 分钟执行一次）
     */
    @Scheduled(fixedDelay = 300000)
    public void retryFailedTransactions() {
        try {
            log.debug("开始重试失败交易...");

            List<PrivyTransactionEntity> retryTxs = privyTransactionService.getRetryTransactions();
            if (retryTxs == null || retryTxs.isEmpty()) {
                log.debug("没有需要重试的交易");
                return;
            }

            int successCount = 0;
            for (PrivyTransactionEntity tx : retryTxs) {
                try {
                    privyTransactionService.retryTransaction(tx);
                    successCount++;
                } catch (Exception e) {
                    log.error("重试单笔交易失败: requestId={}, error={}", tx.getRequestId(), e.getMessage());
                }
            }

            log.debug("重试交易完成，成功 {}/{} 笔", successCount, retryTxs.size());
        } catch (Exception e) {
            log.error("重试失败交易异常: ", e);
        }
    }
}
