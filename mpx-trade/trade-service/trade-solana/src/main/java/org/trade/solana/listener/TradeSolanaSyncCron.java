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

    /**
     * 上链发送冷却时间（毫秒）：5 分钟内同一条记录不重复发送。
     * 不仅防止状态未更新时重复上链，更关键的是：上链持续失败的"毒丸"记录会被本调度器每 10 秒重新取到，
     * 若失败不冷却则每 10 秒重发一次（getAccountInfo+getLatestBlockhash+sendTransaction 三连），疯狂烧 Ankr credits。
     * 因此成功/失败都写冷却，并把窗口从 60s 提到 5min，把毒丸记录的重发频率降到每 5 分钟最多一次（≈降 30 倍）。
     */
    private static final long COOLDOWN_MILLIS = 300_000L;

    /** 已发送记录的冷却表：recordId -> 最后发送时间戳 */
    private final Map<Long, Long> sentCooldown = new ConcurrentHashMap<>();

    /**
     * 待上链记录处理（每 30 秒执行一次）
     *
     * 扫描 trade_solana_sync 表中 status=10 的记录，
     * 调用 backend API 发送 Memo 上链
     */
    @Scheduled(cron = "0/30 * * * * ?")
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
                        // 失败也写冷却：否则状态停在 10 的毒丸记录会被每 10 秒重发，疯狂烧 Ankr credits
                        sentCooldown.put(syncEntity.getId(), System.currentTimeMillis());
                    }
                } catch (Exception e) {
                    failSize++;
                    blockedAccounts.add(accountId);
                    // 异常同样写冷却，防止毒丸记录每 10 秒重发
                    sentCooldown.put(syncEntity.getId(), System.currentTimeMillis());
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
            // 提交成功只拿到 Safeheron 内部 txKey，此处【不回调 trade-core】。
            // trade-core 收到回调即把记录置为完成态、之后拒绝任何更新（"上链记录状态已完成"），
            // 故若此时发 txKey，真实 txHash 就再也写不进去了。
            // 改为：提交后记录留在 privy_transaction（SUBMITTED），由 pollSafeheronWithdrawAndCallback
            // 轮询 Safeheron，最终成功后才用【真实 txHash】回调 trade-core（首次且唯一一次完成回调）。
            if (TradeSyncType.WITHDRAW.equals(entity.getType()) && needsFundTransfer(entity)) {
                String signature = executeWithdrawWithMemo(entity);
                if (signature == null) {
                    log.error("提现失败: id={}", entity.getId());
                    return false;
                }
                sentCooldown.put(entity.getId(), System.currentTimeMillis());
                log.info("提现已提交（待 Safeheron 确认，暂不回调 trade-core）: id={}, tradeAccountId={}, txKey={}",
                    entity.getId(), entity.getTradeAccountId(), signature);
                return true;
            }

            // ── TRADE_RECORD：成交记录，根据 amount 正负转移 MUSD ──────────
            // amount > 0: LB（协议金库）→ 用户（盈利）changeType=4
            // amount < 0: 用户 → LB（协议金库）（亏损）changeType=3
            if (TradeSyncType.TRADE_RECORD.equals(entity.getType()) && needsFundTransfer(entity)) {
                BigDecimal tradeAmount = entity.getAmount();
                int changeType = tradeAmount.compareTo(BigDecimal.ZERO) > 0 ? 4 : 3;
                PrivyTransactionEntity existing = privyTransactionService.getBySyncSolanaId(entity.getId());
                String signature = executeTransferWithMemo(entity, changeType, existing, "MUSD");
                if (signature == null) {
                    // 完整告警已在 executeTransferWithMemo 内部打过，这里不重复弹告警，只留 debug 痕迹。
                    log.debug("成交记录 MUSD 转账失败，已在 executeTransferWithMemo 内告警: id={}", entity.getId());
                    return false;
                }
                sentCooldown.put(entity.getId(), System.currentTimeMillis());
                log.info("成交记录（含 Memo）上链成功: id={}, tradeAccountId={}, amount={}, changeType={}, signature={}",
                    entity.getId(), entity.getTradeAccountId(), tradeAmount, changeType, signature);
                tradeCoreCallbackService.callbackMemoSent(
                    entity.getId(), signature, entity.getTradeAccountId());
                return true;
            }

            // ── COMMISSION / GIFT：返佣/赠金，协议金库 → toAddress（金额为正） ──
            if ((TradeSyncType.COMMISSION.equals(entity.getType()) || TradeSyncType.GIFT.equals(entity.getType()))
                    && needsFundTransfer(entity)) {
                String toAddr = entity.getToAddress();
                if (toAddr == null || toAddr.isEmpty()) {
                    log.error("返佣/赠金缺少到账地址: id={}, tradeAccountId={}, type={} | {}",
                        entity.getId(), entity.getTradeAccountId(), entity.getType(), changeTypeDesc(6));
                    return false;
                }
                PrivyTransactionEntity existing = privyTransactionService.getBySyncSolanaId(entity.getId());
                // 复用 refund 通道：fromAddress 为空时 executeTransferWithMemo 会自动填充协议金库地址
                // COMMISSION/GIFT 使用 MUSD 代币进行转账，changeType=6 跳过 backend mintMusdDirect
                String signature = executeTransferWithMemo(entity, 6, existing, "MUSD");
                if (signature == null) {
                    // 完整告警已在 executeTransferWithMemo 内部打过，这里不重复弹告警，只留 debug 痕迹。
                    log.debug("返佣/赠金失败，已在 executeTransferWithMemo 内告警: id={}", entity.getId());
                    return false;
                }
                sentCooldown.put(entity.getId(), System.currentTimeMillis());
                log.info("返佣/赠金（含 Memo）上链成功: id={}, type={}, tradeAccountId={}, toAddress={}, signature={}",
                    entity.getId(), entity.getType(), entity.getTradeAccountId(), toAddr, signature);
                tradeCoreCallbackService.callbackMemoSent(
                    entity.getId(), signature, entity.getTradeAccountId());
                return true;
            }

            // ── ACCOUNT_TRANSFER：转账 + Memo 合并为一笔交易 ─────────────
            if (TradeSyncType.ACCOUNT_TRANSFER.equals(entity.getType()) && needsFundTransfer(entity)) {
                // 结算金库识别：成交结算收/付方 = MUSD LD 结算钱包。
                // trade-core 在 from/to 写入结算钱包地址以标记消费/退款方向。
                String musdLd = cfWorkersApiConfig.getMusdLdAddress();
                String fromAddr = entity.getFromAddress();
                String toAddr = entity.getToAddress();
                boolean fromIsVault = musdLd != null && musdLd.equals(fromAddr);
                boolean toIsVault = musdLd != null && musdLd.equals(toAddr);
                int changeType;
                if (fromAddr != null && !fromAddr.isEmpty()
                        && toAddr != null && !toAddr.isEmpty()
                        && !fromIsVault && !toIsVault) {
                    changeType = 5; // 划转
                } else if (fromIsVault) {
                    changeType = 4; // 退款
                } else if (fromAddr == null || fromAddr.isEmpty()) {
                    if (toIsVault) {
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
                // 退款使用 MUSD 直接转账，backend 不再 mint（vault 持有 MUSD，直接发给用户）
                String signature = executeTransferWithMemo(entity, changeType, existing, "MUSD");
                if (signature == null) {
                    // 完整告警已在 executeTransferWithMemo 内部打过，这里不重复弹告警，只留 debug 痕迹。
                    log.debug("转账失败，已在 executeTransferWithMemo 内告警: id={}", entity.getId());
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
     * - TRADE_RECORD（成交记录）：amount 非零时需要 MUSD 转移（正=LB→用户，负=用户→LB）
     * - COMMISSION/GIFT（返佣/赠金）：金额为正，必须存在到账地址
     * - 其他类型（修改保证金等）：无需资金转移
     */
    private boolean needsFundTransfer(TradeSolanaSyncEntity entity) {
        if (entity.getAmount() == null
                || entity.getAmount().compareTo(java.math.BigDecimal.ZERO) == 0) {
            return false;
        }
        if (TradeSyncType.WITHDRAW.equals(entity.getType())) {
            return entity.getFromAddress() != null && !entity.getFromAddress().isEmpty();
        }
        // 返佣/赠金：金额为正，必须存在到账地址
        if (TradeSyncType.COMMISSION.equals(entity.getType()) || TradeSyncType.GIFT.equals(entity.getType())) {
            return entity.getToAddress() != null && !entity.getToAddress().isEmpty();
        }
        // 成交记录：amount 非零即需要 MUSD 转移
        if (TradeSyncType.TRADE_RECORD.equals(entity.getType())) {
            return true;
        }
        // 消费/退款：无论 fromAddress 是否为空，资金转移都是必须的
        return TradeSyncType.ACCOUNT_TRANSFER.equals(entity.getType());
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

            // fromAddress 路由：
            // - 所有链（SOL/ETH/BSC/TRON）出金统一走 Safeheron 出金热钱包，按金额选 L1(<阈值) 或 L2(>=阈值)
            //   阈值见 CfWorkersApiConfig.WithdrawalConfig.threshold（默认 1亿，即正常一律 L1）
            //
            // 链推断优先级：chainNetwork 字段 > toAddress 格式（直提时 chainNetwork 可能为空）
            //   ETH/BSC EVM: "0x" + 40 hex = 42 chars
            //   TRON:        "T"  + 33 chars = 34 chars
            // chainNetwork 可能是 Ethereum/Tron/Solana 全名，归一化为 ETH/TRON/SOL 供路由与热钱包选择
            String swapChainForRoute = normalizeChainNetwork(entity.getChainNetwork());
            if ((swapChainForRoute == null || swapChainForRoute.isEmpty()) && entity.getToAddress() != null) {
                String toAddr = entity.getToAddress().trim();
                if (toAddr.startsWith("0x") && toAddr.length() == 42) {
                    swapChainForRoute = "ETH";  // EVM 直提（含 ETH/BSC，Worker 按 coinKey 区分）
                } else if (toAddr.startsWith("T") && toAddr.length() == 34) {
                    swapChainForRoute = "TRON";
                }
            }
            // 所有链（含 SOL）出金统一走 Safeheron 出金热钱包 L1/L2（按金额阈值选择），不再使用协议金库。
            // Worker /withdraw 的 isSafeheronHotWallet 分支会先回收用户 MUSD，再从该热钱包付 USDC。
            String chainForRoute = (swapChainForRoute == null || swapChainForRoute.isEmpty())
                    ? "SOL" : swapChainForRoute;
            String withdrawFromAddress = cfWorkersApiConfig.getWithdrawal()
                    .resolveFromAddress(chainForRoute, withdrawAmount);
            if (withdrawFromAddress == null || withdrawFromAddress.isEmpty()) {
                log.error("出金来源热钱包未配置: syncId={}, chain={}（检查 withdrawal.l1-/l2- 配置）", syncId, chainForRoute);
                return null;
            }
            log.info("出金路由(Safeheron 热钱包): syncId={}, chain={}, amount={}, fromAddress={}",
                    syncId, chainForRoute, withdrawAmount, withdrawFromAddress);

            PrivyTransactionEntity txEntity = (existing != null) ? existing
                : privyTransactionService.createWithdrawTransaction(
                    syncId, entity.getTradeAccountId(),
                    withdrawFromAddress, entity.getToAddress(),
                    withdrawAmount, null, null);

            PrivyWithdrawRequest request = new PrivyWithdrawRequest();
            request.setTradeAccountId(entity.getTradeAccountId());
            request.setFromAddress(withdrawFromAddress);
            request.setToAddress(entity.getToAddress());
            request.setAmount(withdrawAmount);
            request.setRequestId(txEntity.getRequestId());
            request.setCoinKey(entity.getCoinKey());
            request.setChainNetwork(entity.getChainNetwork());
            request.setContractAddress(entity.getContractAddress());
            // 出金服务费：Worker 回收 MUSD 按 amount，付 USDC 按 amount - serviceFee
            request.setServiceFee(entity.getServiceFee());
            // token（coinKey）优先用 entity.coinKey；为空时从 toAddress/链推断兜底
            String coinKey = entity.getCoinKey();
            request.setToken((coinKey != null && !coinKey.isEmpty())
                ? coinKey
                : resolveWithdrawToken(entity.getToAddress(), swapChainForRoute, null));
            // 将业务 Memo 合并进提现交易（backend 在同一笔 Solana 交易中附加 Memo 指令）
            String memoParam = entity.getMemoParam();
            if (memoParam != null && !memoParam.isEmpty()) {
                request.setMemo(compressMemoIfNeeded(memoParam));
            }

            PrivyWithdrawResponse response = cfWorkersApiService.withdraw(request);

            if (response != null && response.getSuccess()) {
                String signature = response.getPrivyTransactionId(); // txHash = signature
                txEntity.setPrivyTransactionId(signature);
                txEntity.setMusdTxHash(response.getMusdTxHash());
                txEntity.setStatus(PrivyTransactionStatus.SUBMITTED);
                privyTransactionService.updateById(txEntity);
                log.info("提现（含 Memo）提交成功: syncId={}, signature={}, musdTxHash={}", syncId, signature, response.getMusdTxHash());
                return signature;
            } else {
                String err = response != null ? response.getError() : "Unknown error";
                txEntity.setStatus(PrivyTransactionStatus.RETRY);
                txEntity.setFailReason(err != null && err.length() > 500 ? err.substring(0, 500) : err);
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
     * changeType 业务含义 + 资金流向速查，用于告警日志（doc/MUSD四钱包-资金流与对接.md 表四）。
     * 3=消费(用户→LD结算) / 4=盈利或退款(LD结算→用户) / 5=划转(用户↔用户) / 6=返佣或赠金(平台→用户)。
     */
    private String changeTypeDesc(int changeType) {
        switch (changeType) {
            case 3:
                return "changeType=3(成交亏损/手续费): 用户MUSD钱包(Privy签) → LD结算钱包musd_ld(52qD88k)";
            case 4:
                return "changeType=4(成交盈利/退款): LD结算钱包musd_ld(52qD88k,Safeheron签) → 用户MUSD钱包";
            case 5:
                return "changeType=5(划转): 用户↔用户(USDC) + 源侧burn MUSD(Privy签)";
            case 6:
                return "changeType=6(返佣/赠金): 平台钱包musd_agent(9SkJZ8)或musd_activity(GyZg,Safeheron签) → 用户MUSD钱包";
            default:
                return "未知changeType=" + changeType;
        }
    }

    /**
     * 把常见的技术错误签名翻译成人话，方便一眼看懂告警原因；未识别的原样截断返回。
     */
    private String friendlyReason(String rawError) {
        if (rawError == null || rawError.isEmpty()) {
            return "未知错误";
        }
        if (rawError.contains("custom program error: 0x1")) {
            return "余额不足（InsufficientFunds）：转出账户当前代币余额不够支付这笔金额";
        }
        if (rawError.contains("Blockhash not found")) {
            return "区块哈希已过期：网络延迟导致交易过期，下一轮重试通常能自行恢复";
        }
        if (rawError.toLowerCase().contains("rate limit") || rawError.contains("429") || rawError.contains("max usage")) {
            return "RPC 被限流，非转账本身的问题";
        }
        return rawError.length() > 200 ? rawError.substring(0, 200) + "..." : rawError;
    }

    /**
     * 截断地址便于扫读（如 GPDog...obyU），完整地址仍保留在详情字段里。
     */
    private String shortAddr(String address) {
        if (address == null || address.length() <= 12) {
            return address;
        }
        return address.substring(0, 6) + "…" + address.substring(address.length() - 4);
    }

    /**
     * 执行转账（消费/退款/划转）+ Memo 合并交易（返回 signature，null 表示失败）
     * backend /api/v1/transfer 接口已将 Memo 指令合并进同一笔 Solana 交易，
     * 返回的 privyTransactionId 即为链上 signature。
     */
    private String executeTransferWithMemo(TradeSolanaSyncEntity entity, int changeType, PrivyTransactionEntity existing, String token) {
        try {
            // 成交结算收/付方 = MUSD LD 结算钱包（取代原协议金库）；未配置 musd-ld-address 时回退协议金库
            String settlementVault = cfWorkersApiConfig.getMusdLdAddress();
            String toAddress = entity.getToAddress();
            // 消费(3 用户→LD)：MUSD 一律收至 MUSD LD 结算钱包（不再走协议金库）
            if (changeType == 3) {
                toAddress = settlementVault;
            }
            // changeType=4（退款/盈利发放）且 tradeAccountId 存在时，toAddress 可为空——
            // backend 会通过 tradeAccountId 自动解析用户 Solana 钱包地址
            if ((toAddress == null || toAddress.isEmpty())
                    && !(changeType == 4 && entity.getTradeAccountId() != null)) {
                log.error("❌ 转账目标地址为空\n  syncId: {}  tradeAccountId: {}\n  流向: {}",
                    entity.getId(), entity.getTradeAccountId(), changeTypeDesc(changeType));
                return null;
            }

            final String finalToAddress = toAddress;
            String fromAddress = entity.getFromAddress();
            // changeType=4（LB→用户，盈利发放/退款）：from 始终是 MUSD LD 结算钱包，忽略 sync 记录里的地址
            // trade-core 可能将用户地址写入 from_address，但实际资金来自 LD 结算钱包（backend 由温钱包签名发出）
            if (changeType == 4) {
                fromAddress = settlementVault;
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
            // 确保 DB 记录的 token 与实际转账一致（createTransferTransaction 默认写 USDC）
            txEntity.setToken(token);

            PrivyTransferRequest request = new PrivyTransferRequest();
            request.setTradeAccountId(entity.getTradeAccountId());
            request.setFromAddress(finalFromAddress);
            request.setToAddress(finalToAddress);
            request.setAmount(transferAmount);
            request.setChangeType(changeType);
            request.setRequestId(txEntity.getRequestId());
            request.setToken(token);
            // changeType=6（返佣/赠金）：平台钱包发放，无 fromAddress；传 bizType 让后端选源钱包
            // （commission→MUSD_AGENT，gift→MUSD_ACTIVITY）。
            if (changeType == 6) {
                request.setBizType(TradeSyncType.GIFT.equals(entity.getType()) ? "gift" : "commission");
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
                try {
                    privyTransactionService.updateById(txEntity);
                } catch (Exception dbEx) {
                    // 转账已成功上链，即使 DB 更新失败也必须返回 signature
                    // 确保调用方设置 sentCooldown，防止再次重试
                    log.error("🔥【严重，需人工核查】转账已上链但 DB 更新失败\n" +
                            "  syncId: {}  tradeAccountId: {}\n" +
                            "  金额: {}  signature: {}\n" +
                            "  流向: {}\n" +
                            "  从 {} 到 {}",
                        entity.getId(), entity.getTradeAccountId(), transferAmount, signature,
                        changeTypeDesc(changeType), shortAddr(finalFromAddress), shortAddr(finalToAddress), dbEx);
                }
                log.info("转账（含 Memo）提交成功: syncId={}, changeType={}, signature={}", entity.getId(), changeType, signature);
                return signature;
            } else {
                String err = response != null ? response.getError() : "Unknown error";
                txEntity.setStatus(PrivyTransactionStatus.RETRY);
                txEntity.setFailReason(err != null && err.length() > 500 ? err.substring(0, 500) : err);
                try {
                    privyTransactionService.updateById(txEntity);
                } catch (Exception dbEx) {
                    log.error("❌ 转账失败且 DB 更新异常\n  syncId: {}  tradeAccountId: {}\n  流向: {}",
                        entity.getId(), entity.getTradeAccountId(), changeTypeDesc(changeType), dbEx);
                }
                log.error("❌ MUSD转账提交失败\n" +
                        "  syncId: {}  tradeAccountId: {}\n" +
                        "  金额: {} {}\n" +
                        "  流向: {}\n" +
                        "  从 {} 到 {}\n" +
                        "  原因: {}\n" +
                        "  详情: {}",
                    entity.getId(), entity.getTradeAccountId(), transferAmount, token,
                    changeTypeDesc(changeType), shortAddr(finalFromAddress), shortAddr(finalToAddress),
                    friendlyReason(err), err);
                return null;
            }
        } catch (Exception e) {
            log.error("❌ 转账执行异常\n  syncId: {}  tradeAccountId: {}\n  流向: {}\n  原因: {}",
                entity.getId(), entity.getTradeAccountId(), changeTypeDesc(changeType), friendlyReason(e.getMessage()), e);
            return null;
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

                    // Safeheron 出金：privyTransactionId 是 Safeheron 内部 key（非 Solana 88位base58签名）
                    // 需向 Worker 查询真实链上 txHash，获得后替换 signature 再走正常确认路径
                    if (!isSolanaSignature(signature)) {
                        String txHash = fetchSafeheronWithdrawTxHash(entity.getId(), signature);
                        if (txHash == null) {
                            continue; // 未完成，继续等待
                        }
                        entity.setSignature(txHash);
                        tradeSolanaSyncService.updateById(entity);
                        signature = txHash;
                        log.info("Safeheron 出金获得 txHash: syncId={}, txHash={}", entity.getId(), txHash);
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
                        boolean isTransfer = TradeSyncType.ACCOUNT_TRANSFER.equals(entity.getType())
                                || TradeSyncType.COMMISSION.equals(entity.getType())
                                || TradeSyncType.GIFT.equals(entity.getType())
                                || TradeSyncType.TRADE_RECORD.equals(entity.getType());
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
     * Safeheron 出金最终确认 + 回调 trade-core（每 30 秒执行一次）
     *
     * 新出金流程的确认环节。背景：trade-core 收到第一次完成回调后即把记录置"完成态"、之后拒绝任何更新
     * （"上链记录状态已完成"）。所以提交时【不能】把 Safeheron txKey 回调给它，否则真实 txHash 再也写不进去。
     * 改为：提交时不回调，出金记录以 privy_transaction 为准（非终态），由本任务查 Safeheron /withdraw/status：
     *   - success + 真实 txHash → 用【真实 txHash】回调 trade-core（首次且唯一一次完成回调）；
     *                             回调成功（或旧记录已完成）→ 把真实 txHash 写回 privy_transaction 并置 SUCCESS，停止轮询。
     *   - failed / rejected     → 仅告警，留人工处理（退款涉及资金，不自动触发，避免误判 status 造成双花）。
     *   - 其它（pending 等）     → 不动，下一轮再查。
     *
     * 出金已从 PrivyStatusPollCron / PrivyDepositPollingTask 的 Privy 轮询中排除（见 getPendingTransactions），
     * 不会再被用 Privy 端点查 Safeheron txKey 而把状态写乱。不设时间窗（出金可能挂人工审核 >24h 仍需确认），
     * 历史旧记录由"回调被拒已完成→自愈置 SUCCESS"一轮清理。完全信任 Safeheron 状态，不做链上 RPC 确认。
     */
    @Scheduled(cron = "0/30 * * * * ?")
    public void pollSafeheronWithdrawAndCallback() {
        try {
            List<PrivyTransactionEntity> list = privyTransactionService.getPendingWithdrawals(50);
            if (list.isEmpty()) {
                return;
            }
            for (PrivyTransactionEntity ptx : list) {
                Long syncId = ptx.getSyncSolanaId();
                try {
                    if (syncId == null || ptx.getRequestId() == null || ptx.getRequestId().isEmpty()) {
                        continue;
                    }
                    org.trade.solana.vo.privy.PrivyWithdrawStatusResponse st =
                            cfWorkersApiService.getWithdrawStatus(ptx.getRequestId());
                    if (st == null) {
                        continue;
                    }
                    String chainStatus = st.getData() != null ? st.getData().getStatus() : null;

                    if (st.isSuccess() && st.getTxHash() != null && !st.getTxHash().isEmpty()) {
                        // 最终成功 → 用真实 txHash 回调 trade-core（首次/唯一一次完成回调）
                        String realTxHash = st.getTxHash();
                        boolean done = tradeCoreCallbackService.callbackWithdrawFinalSuccess(
                                syncId, ptx.getMusdTxHash(), realTxHash, ptx.getTradeAccountId());
                        if (done) {
                            // done=true：trade-core 已接受成功，或旧记录已完成（均为终态）→ 真实 hash 落 privy_transaction、置 SUCCESS，停止轮询
                            ptx.setStatus(PrivyTransactionStatus.SUCCESS);
                            ptx.setTxHash(realTxHash);
                            ptx.setUpdatedAt(System.currentTimeMillis());
                            privyTransactionService.updateById(ptx);
                            log.info("出金最终成功并回调 trade-core 完成: syncId={}, txHash={}", syncId, realTxHash);
                        } else {
                            log.warn("出金真实 txHash 回调 trade-core 失败(可重试)，下一轮重试: syncId={}, txHash={}", syncId, realTxHash);
                        }
                    } else if ("failed".equalsIgnoreCase(chainStatus) || "rejected".equalsIgnoreCase(chainStatus)) {
                        // 最终失败 → 仅告警，人工核实后处理退款（不自动回调，避免误判双花）
                        log.error("【出金最终失败，需人工处理退款】syncId={}, requestId={}, status={}, txKey={}",
                                syncId, ptx.getRequestId(), chainStatus, ptx.getPrivyTransactionId());
                    }
                    // pending/processing/broadcasting → 不动，下一轮再查
                } catch (Exception e) {
                    log.error("出金轮询回调异常: syncId={}", syncId, e);
                }
            }
        } catch (Exception e) {
            log.error("出金轮询回调任务异常: ", e);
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

    /**
     * 组合目标链 + 币种，生成 Worker token 字段（格式: chainId_tokenSymbol）。
     *
     * 优先级：
     *   1. isSwap=1 路径：swapChain 字段明确标注目标链（ETH / TRON / BSC），
     *      swapChainToken 标注目标币种（USDT / USDC）→ 直接拼接。
     *   2. isSwap=0 直提路径：swapChain/swapChainToken 均为 null，
     *      从 toAddress 地址格式推断链，默认 USDC。
     *      - ETH  : "0x" + 40 hex（共 42 位）
     *      - Tron : "T" 开头，共 34 位
     *      - Solana: 其他
     */
    /** 链网络归一化：Ethereum→ETH / Tron→TRON / Solana→SOL / BSC|BNB→BSC（兼容全名与缩写） */
    private static String normalizeChainNetwork(String network) {
        if (network == null || network.isEmpty()) return null;
        switch (network.trim().toUpperCase()) {
            case "ETHEREUM": case "ETH":            return "ETH";
            case "TRON":     case "TRX":            return "TRON";
            case "SOLANA":   case "SOL":            return "SOL";
            case "BSC":      case "BNB": case "BSC_BNB": return "BSC";
            default: return network.trim().toUpperCase();
        }
    }

    private static String resolveWithdrawToken(String toAddress, String swapChain, String swapChainToken) {
        // isSwap=1：swapChain 有值（ETH / TRON / BSC / SOL 等），直接用
        if (swapChain != null && !swapChain.isEmpty()) {
            String chainPrefix = swapChain.toUpperCase();
            String tokenSymbol = (swapChainToken != null && !swapChainToken.isEmpty())
                    ? swapChainToken.toUpperCase()
                    : "USDC";
            return chainPrefix + "_" + tokenSymbol;
        }

        // isSwap=0 直提：从 toAddress 格式推断链（默认 USDC）
        if (toAddress != null) {
            if (toAddress.startsWith("0x") && toAddress.length() == 42) {
                return "ETH_USDC";
            }
            if (toAddress.startsWith("T") && toAddress.length() == 34) {
                return "TRON_USDT"; // Tron 直提通常是 USDT
            }
        }
        return "SOL_USDC"; // 默认 Solana USDC
    }

    /**
     * 判断字符串是否为合法的 Solana 交易签名（64字节 base58 编码，固定 88 字符）。
     * Safeheron 内部 txKey（如 txsoqxh3b83181580...）长度远小于 88，可靠区分。
     */
    private static boolean isSolanaSignature(String s) {
        return s != null && s.length() == 88;
    }

    /**
     * 向 Worker 查询 Safeheron 出金的真实链上 txHash。
     * 仅在 Safeheron 完成 MPC 签名并广播后，Worker webhook 才会回填 txHash。
     *
     * @param syncId    trade_solana_sync 主键（用于日志）
     * @param sfTxKey   Safeheron 内部 txKey（privyTransactionId 字段值）
     * @return 真实链上 txHash（Solana 88位/ETH 0x开头），未完成时返回 null
     */
    private String fetchSafeheronWithdrawTxHash(Long syncId, String sfTxKey) {
        // 从 PrivyTransactionEntity 取 requestId（与发起提现时的 requestId 一致）
        PrivyTransactionEntity ptx = privyTransactionService.getBySyncSolanaId(syncId);
        if (ptx == null || ptx.getRequestId() == null || ptx.getRequestId().isEmpty()) {
            log.debug("Safeheron 出金等待: syncId={}, sfTxKey={}, PrivyTransactionEntity 或 requestId 未找到",
                    syncId, sfTxKey);
            return null;
        }
        try {
            org.trade.solana.vo.privy.PrivyWithdrawStatusResponse status =
                    cfWorkersApiService.getWithdrawStatus(ptx.getRequestId());
            if (status != null && status.isSuccess()) {
                String txHash = status.getTxHash();
                if (txHash != null && !txHash.isEmpty()) {
                    return txHash;
                }
            }
            log.debug("Safeheron 出金 txHash 未就绪: syncId={}, requestId={}, status={}",
                    syncId, ptx.getRequestId(),
                    status != null && status.getData() != null ? status.getData().getStatus() : "unknown");
        } catch (Exception e) {
            log.warn("查询 Safeheron 出金状态失败: syncId={}, requestId={}",
                    syncId, ptx.getRequestId(), e);
        }
        return null;
    }
}
