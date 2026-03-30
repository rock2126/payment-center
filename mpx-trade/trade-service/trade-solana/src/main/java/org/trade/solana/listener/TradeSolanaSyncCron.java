package org.trade.solana.listener;

import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.JSONArray;
import com.alibaba.fastjson.JSONObject;
import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import lombok.extern.slf4j.Slf4j;
import org.p2p.solanaj.rpc.RpcClient;
import org.p2p.solanaj.rpc.RpcException;
import org.p2p.solanaj.rpc.types.ConfirmedTransaction;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.trade.solana.entity.TradeSolanaSyncEntity;
import org.trade.solana.enums.TradeSyncStatus;
import org.trade.solana.enums.TradeSyncType;
import org.trade.solana.config.CfWorkersApiConfig;
import org.trade.solana.entity.PrivyTransactionEntity;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.service.IPrivyTransactionService;
import org.trade.solana.service.ITradeCoreCallbackService;
import org.trade.solana.service.ITradeSolanaSyncService;
import org.trade.solana.utils.SolanajConnectUtil;
import org.trade.solana.vo.privy.PrivyWithdrawRequest;
import org.trade.solana.vo.privy.PrivyWithdrawResponse;
import org.trade.solana.vo.privy.PrivyTransferRequest;
import org.trade.solana.vo.privy.PrivyTransferResponse;
import org.trade.solana.vo.privy.SolanaMemoRequest;
import org.trade.solana.vo.privy.SolanaMemoResponse;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * trade_solana_sync 表上链定时任务
 * 
 * 职责：
 * 1. 扫描 status=10（初始化创建）的记录，执行上链
 * 2. 扫描 status=20（等待确认）的记录，确认链上状态
 * 3. 上链成功/失败后回调交易系统
 */
@Slf4j
@Component
public class TradeSolanaSyncCron {

    @Autowired
    private ITradeSolanaSyncService tradeSolanaSyncService;

    @Autowired
    private ICfWorkersApiService cfWorkersApiService;

    @Autowired
    private ITradeCoreCallbackService tradeCoreCallbackService;

    @Autowired
    private IPrivyTransactionService privyTransactionService;

    @Autowired
    private CfWorkersApiConfig cfWorkersApiConfig;

    /** Solana memo 最大字节数限制 */
    private static final int SOLANA_MEMO_MAX_BYTES = 566;

    /** 上链发送冷却时间（毫秒）：60秒内同一条记录不重复发送，防止无法更新状态时重复上链 */
    private static final long COOLDOWN_MILLIS = 60_000L;

    /** 已发送记录的冷却表：recordId -> 最后发送时间戳 */
    private final Map<Long, Long> sentCooldown = new ConcurrentHashMap<>();

    /**
     * 待上链记录处理（每 10 秒执行一次）
     * 
     * 扫描 trade_solana_sync 表中 status=10 的记录，
     * 调用 backend API 发送 Memo 上链
     */
    @Scheduled(cron = "0/10 * * * * ?")
    public void processPendingRecords() {
        try {
            // 1. 查询待上链的记录
            List<TradeSolanaSyncEntity> pendingList = tradeSolanaSyncService.getPendingRecords(100);
            if (pendingList.isEmpty()) {
                return;
            }

            Set<Long> processedAccounts = new HashSet<>();  // 本批次已处理的账户
            Set<Long> blockedAccounts = new HashSet<>();    // 被阻塞的账户
            int processSize = pendingList.size();
            int successSize = 0, skipSize = 0, failSize = 0;

            // 清理过期冷却条目，防止内存泄漏
            long now = System.currentTimeMillis();
            sentCooldown.entrySet().removeIf(e -> now - e.getValue() > COOLDOWN_MILLIS);

            for (TradeSolanaSyncEntity syncEntity : pendingList) {
                Long accountId = syncEntity.getTradeAccountId();

                // 冷却期内跳过（状态无法更新时防止重复上链）
                Long lastSent = sentCooldown.get(syncEntity.getId());
                if (lastSent != null && System.currentTimeMillis() - lastSent < COOLDOWN_MILLIS) {
                    skipSize++;
                    continue;
                }

                // 跳过已被阻塞的账户
                if (blockedAccounts.contains(accountId)) {
                    skipSize++;
                    continue;
                }

                // 同一账户在本批次只处理一条（串行保证）
                if (processedAccounts.contains(accountId)) {
                    skipSize++;
                    continue;
                }

                // 检查是否有未完成的先序记录
                if (tradeSolanaSyncService.hasPendingPriorRecords(accountId, syncEntity.getId())) {
                    skipSize++;
                    blockedAccounts.add(accountId);
                    continue;
                }

                // 执行上链
                try {
                    boolean result = syncToSolana(syncEntity);
                    if (result) {
                        successSize++;
                        processedAccounts.add(accountId);
                    } else {
                        failSize++;
                        blockedAccounts.add(accountId);
                    }
                } catch (Exception e) {
                    failSize++;
                    blockedAccounts.add(accountId);
                    log.error("上链处理失败: id={}", syncEntity.getId(), e);
                }
            }

            if (processSize > 0) {
                log.info("trade_solana_sync 待上链处理: 总数={}, 成功={}, 跳过={}, 失败={}",
                    processSize, successSize, skipSize, failSize);
            }
        } catch (Exception e) {
            log.error("待上链记录处理异常: ", e);
        }
    }

    /**
     * 执行上链（含资金变更）
     *
     * WITHDRAW 类型：提现时 backend 已将 Memo 指令合并进同一笔交易，
     *   直接用提现返回的 signature 回调，不再发独立 Memo 交易。
     * ACCOUNT_TRANSFER 类型（消费/退款/划转）：转账时 backend 同样将 Memo 指令合并进同一笔交易，
     *   直接用转账返回的 signature 回调，不再发独立 Memo 交易。
     * 其他类型（纯记录）：发独立 Memo 上链。
     */
    private boolean syncToSolana(TradeSolanaSyncEntity entity) {
        try {
            // ── WITHDRAW：提现 + Memo 合并为一笔交易 ─────────────────────
            if (TradeSyncType.WITHDRAW.equals(entity.getType()) && needsFundTransfer(entity)) {
                String signature = executeWithdrawWithMemo(entity);
                if (signature == null) {
                    log.error("提现失败: id={}", entity.getId());
                    return false;
                }
                sentCooldown.put(entity.getId(), System.currentTimeMillis());
                log.info("提现（含 Memo）上链成功: id={}, tradeAccountId={}, signature={}",
                    entity.getId(), entity.getTradeAccountId(), signature);
                tradeCoreCallbackService.callbackMemoSent(
                    entity.getId(), signature, entity.getTradeAccountId());
                return true;
            }

            // ── ACCOUNT_TRANSFER：转账 + Memo 合并为一笔交易 ─────────────
            if (TradeSyncType.ACCOUNT_TRANSFER.equals(entity.getType()) && needsFundTransfer(entity)) {
                // 复用 executeFundTransfer 中的方向判断逻辑，拿到正确的 changeType
                String protocolVault = cfWorkersApiConfig.getProtocolVaultAddress();
                String fromAddr = entity.getFromAddress();
                String toAddr = entity.getToAddress();
                int changeType;
                if (fromAddr != null && !fromAddr.isEmpty()
                        && toAddr != null && !toAddr.isEmpty()
                        && (protocolVault == null || (!protocolVault.equals(fromAddr) && !protocolVault.equals(toAddr)))) {
                    changeType = 5; // 划转
                } else if (protocolVault != null && protocolVault.equals(fromAddr)) {
                    changeType = 4; // 退款
                } else if (fromAddr == null || fromAddr.isEmpty()) {
                    if (protocolVault != null && protocolVault.equals(toAddr)) {
                        changeType = 3; // 消费
                    } else if (toAddr != null && !toAddr.isEmpty()) {
                        changeType = 4; // 退款
                    } else {
                        log.error("无法确定转账方向: id={}", entity.getId());
                        return false;
                    }
                } else {
                    changeType = 3; // 消费
                }

                PrivyTransactionEntity existing = privyTransactionService.getBySyncSolanaId(entity.getId());
                String signature = executeTransferWithMemo(entity, changeType, existing);
                if (signature == null) {
                    log.error("转账失败: id={}, changeType={}", entity.getId(), changeType);
                    return false;
                }
                sentCooldown.put(entity.getId(), System.currentTimeMillis());
                log.info("转账（含 Memo）上链成功: id={}, tradeAccountId={}, changeType={}, signature={}",
                    entity.getId(), entity.getTradeAccountId(), changeType, signature);
                tradeCoreCallbackService.callbackMemoSent(
                    entity.getId(), signature, entity.getTradeAccountId());
                return true;
            }

            // ── 其他类型（纯记录，无资金变更）────────────────────────────
            String memo = entity.getMemoParam();
            String compressedMemo = compressMemoIfNeeded(memo);

            SolanaMemoRequest request = new SolanaMemoRequest();
            request.setTradeAccountId(entity.getTradeAccountId());
            request.setMemo(compressedMemo);
            request.setType(entity.getType() != null ? entity.getType().name() : null);
            request.setCorrelation(entity.getCorrelation());

            SolanaMemoResponse response = cfWorkersApiService.sendMemoTransaction(request);

            if (response != null && response.getSuccess()) {
                String signature = response.getSignature();
                sentCooldown.put(entity.getId(), System.currentTimeMillis());
                log.info("Memo 上链成功: id={}, tradeAccountId={}, signature={}",
                    entity.getId(), entity.getTradeAccountId(), signature);
                tradeCoreCallbackService.callbackMemoSent(
                    entity.getId(), signature, entity.getTradeAccountId());
                return true;
            } else {
                String error = response != null ? response.getError() : "未知错误";
                log.error("Memo 上链失败: id={}, error={}", entity.getId(), error);
                return false;
            }
        } catch (Exception e) {
            log.error("上链异常: id={}", entity.getId(), e);
            return false;
        }
    }

    /**
     * 判断该记录是否需要 Privy 资金变更
     *
     * - WITHDRAW（出金）：fromAddress 非空且 amount 非零
     * - ACCOUNT_TRANSFER（消费/退款）：amount 非零即必须执行（fromAddress 可为空，backend 按 tradeAccountId 查钱包）
     * - 其他类型（成交记录、修改保证金等）：无需资金转移
     */
    private boolean needsFundTransfer(TradeSolanaSyncEntity entity) {
        if (entity.getAmount() == null
                || entity.getAmount().compareTo(java.math.BigDecimal.ZERO) == 0) {
            return false;
        }
        if (TradeSyncType.WITHDRAW.equals(entity.getType())) {
            return entity.getFromAddress() != null && !entity.getFromAddress().isEmpty();
        }
        // 消费/退款：无论 fromAddress 是否为空，资金转移都是必须的
        return TradeSyncType.ACCOUNT_TRANSFER.equals(entity.getType());
    }

    /**
     * 执行 Privy 资金变更（提现/消费/退款）
     *
     * 幂等：若该 syncSolanaId 已有 SUBMITTED/SUCCESS 状态的记录则跳过 Privy 调用
     */
    private boolean executeFundTransfer(TradeSolanaSyncEntity entity) {
        Long syncId = entity.getId();

        // 幂等检查：已提交/成功则跳过
        PrivyTransactionEntity existing = privyTransactionService.getBySyncSolanaId(syncId);
        if (existing != null
                && (PrivyTransactionStatus.SUBMITTED.equals(existing.getStatus())
                    || PrivyTransactionStatus.SUCCESS.equals(existing.getStatus()))) {
            log.info("资金变更已提交，跳过重复调用: syncId={}, privyTxId={}", syncId, existing.getPrivyTransactionId());
            return true;
        }

        TradeSyncType type = entity.getType();

        if (TradeSyncType.WITHDRAW.equals(type)) {
            // 提现：fromAddress → toAddress
            return executeWithdraw(entity, existing);
        } else {
            // 消费/退款/划转：根据 fromAddress/toAddress 判断方向（fromAddress 可能为空）
            String protocolVault = cfWorkersApiConfig.getProtocolVaultAddress();
            String fromAddr = entity.getFromAddress();
            String toAddr = entity.getToAddress();
            // 两端都有值 且 都不是协议金库 → 划转（MUSD SPL token 直转）
            if (fromAddr != null && !fromAddr.isEmpty()
                    && toAddr != null && !toAddr.isEmpty()
                    && (protocolVault == null || (!protocolVault.equals(fromAddr) && !protocolVault.equals(toAddr)))) {
                return executeTransfer(entity, 5, existing);
            }
            int changeType;
            if (protocolVault != null && protocolVault.equals(entity.getFromAddress())) {
                changeType = 4; // 退款：协议金库 → 用户钱包
            } else if (entity.getFromAddress() == null || entity.getFromAddress().isEmpty()) {
                // fromAddress 为空：根据 toAddress 反向推断方向
                if (protocolVault != null && protocolVault.equals(entity.getToAddress())) {
                    changeType = 3; // 消费：用户钱包 → 协议金库
                } else if (entity.getToAddress() != null && !entity.getToAddress().isEmpty()) {
                    changeType = 4; // 退款：协议金库 → 用户钱包
                } else {
                    log.error("无法确定转账方向：fromAddress 与 toAddress 均为空, syncId={}", entity.getId());
                    return false;
                }
            } else {
                changeType = 3; // 消费：用户钱包 → 协议金库
            }
            return executeTransfer(entity, changeType, existing);
        }
    }

    /**
     * 执行提现 + Memo 合并交易（返回 signature，null 表示失败）
     * backend /api/v1/withdraw 接口已将 Memo 指令合并进同一笔 Solana 交易，
     * 返回的 privyTransactionId 即为链上 signature。
     */
    private String executeWithdrawWithMemo(TradeSolanaSyncEntity entity) {
        try {
            Long syncId = entity.getId();

            // 幂等检查：已提交/成功则直接返回已有 signature
            PrivyTransactionEntity existing = privyTransactionService.getBySyncSolanaId(syncId);
            if (existing != null
                    && (PrivyTransactionStatus.SUBMITTED.equals(existing.getStatus())
                        || PrivyTransactionStatus.SUCCESS.equals(existing.getStatus()))) {
                log.info("提现已提交，跳过重复调用: syncId={}, signature={}", syncId, existing.getPrivyTransactionId());
                return existing.getPrivyTransactionId();
            }

            java.math.BigDecimal withdrawAmount = entity.getAmount() != null
                ? entity.getAmount().abs()
                : java.math.BigDecimal.ZERO;

            PrivyTransactionEntity txEntity = (existing != null) ? existing
                : privyTransactionService.createWithdrawTransaction(
                    syncId, entity.getTradeAccountId(),
                    entity.getFromAddress(), entity.getToAddress(),
                    withdrawAmount, null, null);

            PrivyWithdrawRequest request = new PrivyWithdrawRequest();
            request.setTradeAccountId(entity.getTradeAccountId());
            request.setFromAddress(entity.getFromAddress());
            request.setToAddress(entity.getToAddress());
            request.setAmount(withdrawAmount);
            request.setRequestId(txEntity.getRequestId());
            request.setIsSwap(entity.getIsSwap());
            request.setSwapChain(entity.getSwapChain());
            request.setSwapChainToken(entity.getSwapChainToken());
            // 将业务 Memo 合并进提现交易（backend 在同一笔 Solana 交易中附加 Memo 指令）
            String memoParam = entity.getMemoParam();
            if (memoParam != null && !memoParam.isEmpty()) {
                request.setMemo(compressMemoIfNeeded(memoParam));
            }

            PrivyWithdrawResponse response = cfWorkersApiService.withdraw(request);

            if (response != null && response.getSuccess()) {
                String signature = response.getPrivyTransactionId(); // txHash = signature
                txEntity.setPrivyTransactionId(signature);
                txEntity.setStatus(PrivyTransactionStatus.SUBMITTED);
                privyTransactionService.updateById(txEntity);
                log.info("提现（含 Memo）提交成功: syncId={}, signature={}", syncId, signature);
                return signature;
            } else {
                String err = response != null ? response.getError() : "Unknown error";
                txEntity.setStatus(PrivyTransactionStatus.RETRY);
                txEntity.setFailReason(err);
                privyTransactionService.updateById(txEntity);
                log.error("提现提交失败: syncId={}, error={}", syncId, err);
                return null;
            }
        } catch (Exception e) {
            log.error("提现执行异常: syncId={}", entity.getId(), e);
            return null;
        }
    }

    /**
     * 执行转账（消费/退款/划转）+ Memo 合并交易（返回 signature，null 表示失败）
     * backend /api/v1/transfer 接口已将 Memo 指令合并进同一笔 Solana 交易，
     * 返回的 privyTransactionId 即为链上 signature。
     */
    private String executeTransferWithMemo(TradeSolanaSyncEntity entity, int changeType, PrivyTransactionEntity existing) {
        try {
            String toAddress = entity.getToAddress();
            if (changeType == 3 && (toAddress == null || toAddress.isEmpty())) {
                toAddress = cfWorkersApiConfig.getProtocolVaultAddress();
            }
            if (toAddress == null || toAddress.isEmpty()) {
                log.error("转账目标地址为空: syncId={}, changeType={}", entity.getId(), changeType);
                return null;
            }

            final String finalToAddress = toAddress;
            String fromAddress = entity.getFromAddress();
            if (changeType == 4 && (fromAddress == null || fromAddress.isEmpty())) {
                fromAddress = cfWorkersApiConfig.getProtocolVaultAddress();
            }
            final String finalFromAddress = fromAddress;
            java.math.BigDecimal transferAmount = entity.getAmount() != null
                ? entity.getAmount().abs()
                : java.math.BigDecimal.ZERO;

            // 幂等检查：已提交/成功则直接返回已有 signature
            if (existing != null
                    && (PrivyTransactionStatus.SUBMITTED.equals(existing.getStatus())
                        || PrivyTransactionStatus.SUCCESS.equals(existing.getStatus()))) {
                log.info("转账已提交，跳过重复调用: syncId={}, signature={}", entity.getId(), existing.getPrivyTransactionId());
                return existing.getPrivyTransactionId();
            }

            PrivyTransactionEntity txEntity = (existing != null) ? existing
                : privyTransactionService.createTransferTransaction(
                    entity.getId(), entity.getTradeAccountId(),
                    finalFromAddress, finalToAddress,
                    transferAmount, changeType, null, null);

            PrivyTransferRequest request = new PrivyTransferRequest();
            request.setTradeAccountId(entity.getTradeAccountId());
            request.setFromAddress(finalFromAddress);
            request.setToAddress(finalToAddress);
            request.setAmount(transferAmount);
            request.setChangeType(changeType);
            request.setRequestId(txEntity.getRequestId());
            if (changeType == 5) {
                request.setToken("MUSD");
            }
            // 将业务 Memo 合并进转账交易（backend 在同一笔 Solana 交易中附加 Memo 指令）
            String memoParam = entity.getMemoParam();
            if (memoParam != null && !memoParam.isEmpty()) {
                request.setMemo(compressMemoIfNeeded(memoParam));
            }

            PrivyTransferResponse response = cfWorkersApiService.transfer(request);

            if (response != null && response.getSuccess()) {
                String signature = response.getPrivyTransactionId();
                txEntity.setPrivyTransactionId(signature);
                txEntity.setStatus(PrivyTransactionStatus.SUBMITTED);
                privyTransactionService.updateById(txEntity);
                log.info("转账（含 Memo）提交成功: syncId={}, changeType={}, signature={}", entity.getId(), changeType, signature);
                return signature;
            } else {
                String err = response != null ? response.getError() : "Unknown error";
                txEntity.setStatus(PrivyTransactionStatus.RETRY);
                txEntity.setFailReason(err);
                privyTransactionService.updateById(txEntity);
                log.error("转账提交失败: syncId={}, changeType={}, error={}", entity.getId(), changeType, err);
                return null;
            }
        } catch (Exception e) {
            log.error("转账执行异常: syncId={}, changeType={}", entity.getId(), changeType, e);
            return null;
        }
    }

    /** 执行提现 Privy 调用（仅资金转移，无 Memo，供 executeFundTransfer 非 WITHDRAW 路径使用） */
    private boolean executeWithdraw(TradeSolanaSyncEntity entity, PrivyTransactionEntity existing) {
        try {
            java.math.BigDecimal withdrawAmount = entity.getAmount() != null
                ? entity.getAmount().abs()
                : java.math.BigDecimal.ZERO;

            PrivyTransactionEntity txEntity = (existing != null) ? existing
                : privyTransactionService.createWithdrawTransaction(
                    entity.getId(), entity.getTradeAccountId(),
                    entity.getFromAddress(), entity.getToAddress(),
                    withdrawAmount, null, null);

            PrivyWithdrawRequest request = new PrivyWithdrawRequest();
            request.setTradeAccountId(entity.getTradeAccountId());
            request.setFromAddress(entity.getFromAddress());
            request.setToAddress(entity.getToAddress());
            request.setAmount(withdrawAmount);
            request.setRequestId(txEntity.getRequestId());
            request.setIsSwap(entity.getIsSwap());
            request.setSwapChain(entity.getSwapChain());
            request.setSwapChainToken(entity.getSwapChainToken());

            PrivyWithdrawResponse response = cfWorkersApiService.withdraw(request);

            if (response != null && response.getSuccess()) {
                txEntity.setPrivyTransactionId(response.getPrivyTransactionId());
                txEntity.setStatus(PrivyTransactionStatus.SUBMITTED);
                privyTransactionService.updateById(txEntity);
                log.info("提现提交成功: syncId={}, privyTxId={}", entity.getId(), response.getPrivyTransactionId());
                return true;
            } else {
                String err = response != null ? response.getError() : "Unknown error";
                txEntity.setStatus(PrivyTransactionStatus.RETRY);
                txEntity.setFailReason(err);
                privyTransactionService.updateById(txEntity);
                log.error("提现提交失败: syncId={}, error={}", entity.getId(), err);
                return false;
            }
        } catch (Exception e) {
            log.error("提现执行异常: syncId={}", entity.getId(), e);
            return false;
        }
    }

    /** 执行转账（消费/退款）Privy 调用 */
    private boolean executeTransfer(TradeSolanaSyncEntity entity, int changeType, PrivyTransactionEntity existing) {
        try {
            String toAddress = entity.getToAddress();
            if (changeType == 3 && (toAddress == null || toAddress.isEmpty())) {
                toAddress = cfWorkersApiConfig.getProtocolVaultAddress();
            }
            if (toAddress == null || toAddress.isEmpty()) {
                log.error("转账目标地址为空: syncId={}, changeType={}", entity.getId(), changeType);
                return false;
            }

            final String finalToAddress = toAddress;
            // 退款时若 fromAddress 为空，补填协议金库地址（LD池 → 用户钱包）
            String fromAddress = entity.getFromAddress();
            if (changeType == 4 && (fromAddress == null || fromAddress.isEmpty())) {
                fromAddress = cfWorkersApiConfig.getProtocolVaultAddress();
            }
            final String finalFromAddress = fromAddress;
            // amount 在表里存的是负数，取绝对值传给 backend
            java.math.BigDecimal transferAmount = entity.getAmount() != null
                ? entity.getAmount().abs()
                : java.math.BigDecimal.ZERO;
            PrivyTransactionEntity txEntity = (existing != null) ? existing
                : privyTransactionService.createTransferTransaction(
                    entity.getId(), entity.getTradeAccountId(),
                    finalFromAddress, finalToAddress,
                    transferAmount, changeType, null, null);

            PrivyTransferRequest request = new PrivyTransferRequest();
            request.setTradeAccountId(entity.getTradeAccountId());
            request.setFromAddress(finalFromAddress);
            request.setToAddress(finalToAddress);
            request.setAmount(transferAmount);
            request.setChangeType(changeType);
            request.setRequestId(txEntity.getRequestId());
            if (changeType == 5) {
                request.setToken("MUSD"); // 划转：转移 MUSD token
            }

            PrivyTransferResponse response = cfWorkersApiService.transfer(request);

            if (response != null && response.getSuccess()) {
                txEntity.setPrivyTransactionId(response.getPrivyTransactionId());
                txEntity.setStatus(PrivyTransactionStatus.SUBMITTED);
                privyTransactionService.updateById(txEntity);
                log.info("转账提交成功: syncId={}, changeType={}, privyTxId={}", entity.getId(), changeType, response.getPrivyTransactionId());
                return true;
            } else {
                String err = response != null ? response.getError() : "Unknown error";
                txEntity.setStatus(PrivyTransactionStatus.RETRY);
                txEntity.setFailReason(err);
                privyTransactionService.updateById(txEntity);
                log.error("转账提交失败: syncId={}, changeType={}, error={}", entity.getId(), changeType, err);
                return false;
            }
        } catch (Exception e) {
            log.error("转账执行异常: syncId={}, changeType={}", entity.getId(), changeType, e);
            return false;
        }
    }

    /**
     * 链上交易确认（每 5 秒执行一次）
     * 
     * 扫描 status=20（等待确认）的记录，
     * 查询 Solana 链确认交易状态，
     * 成功后回调交易系统
     */
    @Scheduled(cron = "0/5 * * * * ?")
    public void confirmedTransaction() {
        try {
            List<Long> confirmedIds = new ArrayList<>();
            
            // 1. 查询等待确认的记录
            List<TradeSolanaSyncEntity> waitingList = tradeSolanaSyncService.getWaitingConfirmRecords();
            if (waitingList.isEmpty()) {
                return;
            }

            // 2. 获取 RPC 客户端
            RpcClient rpcClient = SolanajConnectUtil.connectMainnet();

            // 3. 遍历确认交易
            for (TradeSolanaSyncEntity entity : waitingList) {
                try {
                    String signature = entity.getSignature();
                    if (signature == null || signature.isEmpty()) {
                        continue;
                    }

                    // 查询链上交易
                    ConfirmedTransaction transaction = rpcClient.getApi().getTransaction(signature);
                    if (transaction == null || transaction.getMeta() == null) {
                        // 交易还未确认，继续等待
                        continue;
                    }

                    BigDecimal fee = new BigDecimal(transaction.getMeta().getFee());
                    Long slot = transaction.getSlot();

                    if (transaction.getMeta().getErr() == null) {
                        // ✅ 交易成功
                        tradeSolanaSyncService.updateSuccess(entity.getId(), signature, fee, slot);
                        confirmedIds.add(entity.getId());
                        
                        // 🔥 回调交易系统
                        tradeCoreCallbackService.callbackRecordStatusSuccess(
                            entity.getId(), signature, fee, slot);
                        
                        log.info("链上交易确认成功: id={}, signature={}", entity.getId(), signature);
                    } else {
                        // ❌ 交易失败
                        String errorMsg = transaction.getMeta().getErr().toString();
                        boolean isWithdraw = TradeSyncType.WITHDRAW.equals(entity.getType());
                        boolean isTransfer = TradeSyncType.ACCOUNT_TRANSFER.equals(entity.getType());
                        tradeSolanaSyncService.updateFailed(entity.getId(), errorMsg, isWithdraw);
                        
                        // 出金失败 → 回调 trade-core 退款
                        // 账户资金划转失败 → 回调 trade-core（Privy 资金已动，链上 Memo 未记录，账目需对齐）
                        // 成交记录/修改保证金 → 无资金转移，不回调，由 trade-core 决策是否重试上链
                        if (isWithdraw || isTransfer) {
                            tradeCoreCallbackService.callbackRecordStatusFailed(
                                entity.getId(), signature, errorMsg);
                        }
                        
                        log.error("链上交易确认失败: id={}, type={}, error={}", entity.getId(), entity.getType(), errorMsg);
                    }
                } catch (RpcException e) {
                    log.error("确认交易 RPC 异常: id={}", entity.getId(), e);
                }
            }

            if (!confirmedIds.isEmpty()) {
                log.info("链上交易确认完成: 数量={}, IDs={}", confirmedIds.size(), JSON.toJSONString(confirmedIds));
            }
        } catch (Exception e) {
            log.error("链上交易确认异常: ", e);
        }
    }

    /**
     * 压缩 memo（如果超过 Solana 限制）
     */
    private String compressMemoIfNeeded(String originalMemo) {
        if (originalMemo == null || originalMemo.isEmpty()) {
            return originalMemo;
        }

        int originalBytes = originalMemo.getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
        if (originalBytes <= SOLANA_MEMO_MAX_BYTES) {
            return originalMemo;
        }

        log.info("Memo 超过限制: {} 字节，开始压缩...", originalBytes);

        try {
            com.alibaba.fastjson.JSONObject json = com.alibaba.fastjson.JSONObject.parseObject(originalMemo);

            // 移除大字段
            String[] fieldsToRemove = {"trade_record", "inventory_fee", "transaction_fee", 
                "base_margin", "margin_type", "order_mode", "order_margin"};
            for (String field : fieldsToRemove) {
                if (json.containsKey(field)) {
                    json.remove(field);
                }
                String compressed = json.toJSONString();
                int compressedBytes = compressed.getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
                if (compressedBytes <= SOLANA_MEMO_MAX_BYTES) {
                    log.info("Memo 压缩成功: {} 字节", compressedBytes);
                    return compressed;
                }
            }

            // 最后手段：截断
            String compressed = json.toJSONString();
            if (compressed.length() > 500) {
                compressed = compressed.substring(0, 500);
            }
            return compressed;
        } catch (Exception e) {
            log.error("压缩 memo 失败: ", e);
            return originalMemo.substring(0, Math.min(originalMemo.length(), 500));
        }
    }

    /**
     * 异常重试定时任务（每 20 秒执行一次）
     * 处理 ABNORMAL_RETRY 状态的记录（如果有的话）
     * 注意：新表状态枚举没有 ABNORMAL_RETRY，此方法处理失败后需要重试的记录
     */
    @Scheduled(cron = "0/20 * * * * ?")
    public void syncSolanaAbnormalRetry() {
        try {
            // 查询失败状态但需要重试的记录（有 error 且 status 不是成功/退款）
            QueryWrapper<TradeSolanaSyncEntity> queryWrapper = new QueryWrapper<>();
            queryWrapper.isNotNull("error");
            queryWrapper.ne("error", "");
            queryWrapper.ne("status", TradeSyncStatus.SOLANA_SUCCESS.getCode());
            queryWrapper.ne("status", TradeSyncStatus.WITHDRAW_FAIL_REFUND.getCode());
            // 只重试更新时间超过 1 分钟的记录
            queryWrapper.apply("update_time < DATE_SUB(NOW(), INTERVAL 1 MINUTE)");
            queryWrapper.orderByAsc("id");
            queryWrapper.last("LIMIT 50");
            
            List<TradeSolanaSyncEntity> retryList = tradeSolanaSyncService.list(queryWrapper);
            if (retryList.isEmpty()) {
                return;
            }

            Set<Long> abnormalSet = new HashSet<>();
            int retrySize = retryList.size();
            int successSize = 0, failSize = 0;

            for (TradeSolanaSyncEntity syncEntity : retryList) {
                Long accountId = syncEntity.getTradeAccountId();
                if (abnormalSet.contains(accountId)) {
                    failSize++;
                    continue;
                }

                try {
                    // 重置状态为初始化，清空错误信息，重新上链
                    TradeSolanaSyncEntity updateEntity = new TradeSolanaSyncEntity();
                    updateEntity.setId(syncEntity.getId());
                    updateEntity.setStatus(TradeSyncStatus.INIT_CREATE);
                    updateEntity.setSignature(null);
                    updateEntity.setError(null);
                    boolean updated = tradeSolanaSyncService.updateById(updateEntity);
                    if (updated) {
                        successSize++;
                        log.info("异常重试记录已重置: id={}, tradeAccountId={}", 
                            syncEntity.getId(), accountId);
                    } else {
                        failSize++;
                        abnormalSet.add(accountId);
                    }
                } catch (Exception e) {
                    failSize++;
                    abnormalSet.add(accountId);
                    log.error("异常重试失败: id={}", syncEntity.getId(), e);
                }
            }

            if (retrySize > 0) {
                log.info("异常重试处理: 总数={}, 成功={}, 失败={}", retrySize, successSize, failSize);
            }
        } catch (Exception e) {
            log.error("异常重试任务异常: ", e);
        }
    }

    /**
     * 失败记录自动重置定时任务（每 10 分钟执行一次）
     * 将失败状态的记录在一定时间后重置为 INIT_CREATE，重新进入待上链队列
     */
    @Scheduled(cron = "0 */10 * * * ?")
    public void resetFailedRecords() {
        try {
            // 查询等待确认超时的记录（status=20 且超过 30 分钟）
            QueryWrapper<TradeSolanaSyncEntity> queryWrapper = new QueryWrapper<>();
            queryWrapper.eq("status", TradeSyncStatus.SOLANA_WAIT.getCode());
            queryWrapper.apply("create_time < DATE_SUB(NOW(), INTERVAL 30 MINUTE)");
            queryWrapper.orderByAsc("id");
            List<TradeSolanaSyncEntity> failedList = tradeSolanaSyncService.list(queryWrapper);

            int resetCount = 0;
            for (TradeSolanaSyncEntity syncEntity : failedList) {
                try {
                    // 重置为初始状态，重新进入待上链队列
                    TradeSolanaSyncEntity updateEntity = new TradeSolanaSyncEntity();
                    updateEntity.setId(syncEntity.getId());
                    updateEntity.setStatus(TradeSyncStatus.INIT_CREATE);
                    updateEntity.setSignature(null);
                    updateEntity.setError("超时重置");
                    boolean updated = tradeSolanaSyncService.updateById(updateEntity);
                    if (updated) {
                        resetCount++;
                        log.warn("自动重置超时记录: id={}, tradeAccountId={}", 
                            syncEntity.getId(), syncEntity.getTradeAccountId());
                    }
                } catch (Exception e) {
                    log.error("重置失败记录异常: id={}", syncEntity.getId(), e);
                }
            }

            if (resetCount > 0) {
                log.info("本次重置超时记录数量: {}", resetCount);
            }
        } catch (Exception e) {
            log.error("重置失败记录任务异常: ", e);
        }
    }

    /**
     * 更新关联业务表的 signature
     * 根据 correlation 字段解析关联的业务ID，更新对应表的 signature
     * 
     * @param correlation 关联信息 JSON
     * @param signature   交易签名
     */
    private void updateSignature(String correlation, String signature) {
        if (correlation == null || correlation.isEmpty() || !JSON.isValidObject(correlation)) {
            return;
        }

        try {
            JSONObject correlationJson = JSONObject.parseObject(correlation);

            // 更新成交记录表 signature
            if (correlationJson.containsKey("tradeRecords")) {
                JSONArray tradeRecords = correlationJson.getJSONArray("tradeRecords");
                for (int i = 0; i < tradeRecords.size(); i++) {
                    Long tradeRecordId = tradeRecords.getLong(i);
                    tradeSolanaSyncService.updateTradeRecordSignatureById(tradeRecordId, signature);
                }
            }

            // 更新持仓单表 signature（如果有 bagOrderId）
            if (correlationJson.containsKey("bagOrderId")) {
                Long bagOrderId = correlationJson.getLong("bagOrderId");
                tradeSolanaSyncService.updateBagOrderSignatureById(bagOrderId, signature);
            }

            // 更新资金变更记录表 signature
            if (correlationJson.containsKey("moneyRecords")) {
                JSONArray moneyRecords = correlationJson.getJSONArray("moneyRecords");
                for (int i = 0; i < moneyRecords.size(); i++) {
                    Long moneyRecordId = moneyRecords.getLong(i);
                    tradeSolanaSyncService.updateMoneyRecordSignatureById(moneyRecordId, signature);
                }
            }

            // 更新份额变更记录表 signature
            if (correlationJson.containsKey("followSharesRecords")) {
                JSONArray followSharesRecords = correlationJson.getJSONArray("followSharesRecords");
                for (int i = 0; i < followSharesRecords.size(); i++) {
                    Long followSharesRecordId = followSharesRecords.getLong(i);
                    tradeSolanaSyncService.updateSharesRecordSignatureById(followSharesRecordId, signature);
                }
            }

        } catch (Exception e) {
            log.error("更新关联业务表 signature 失败: correlation={}, signature={}", correlation, signature, e);
        }
    }
}
