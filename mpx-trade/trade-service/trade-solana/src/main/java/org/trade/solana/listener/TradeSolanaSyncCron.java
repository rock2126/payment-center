package org.trade.solana.listener;

import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.JSONArray;
import com.alibaba.fastjson.JSONObject;
import lombok.extern.slf4j.Slf4j;
import org.p2p.solanaj.rpc.RpcClient;
import org.p2p.solanaj.rpc.RpcException;
import org.p2p.solanaj.rpc.types.ConfirmedTransaction;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.trade.solana.entity.TradeSolanaSyncEntity;
import org.trade.solana.entity.WithdrawAutoApprovalStrategyEntity;
import org.trade.solana.enums.TradeSyncType;
import org.trade.solana.config.CfWorkersApiConfig;
import org.trade.solana.entity.PrivyTransactionEntity;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.enums.PrivyTransactionType;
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

    // 2026-08-30: 生产库 solana001 对 mullet_withdraw_audit 无 SELECT 权限，
    // 逐次查询会触发 Druid discard ERROR 日志刷屏；且 channel_code 反查仅用于
    // "自动放行额度同源联动"，暂不启用，L1/L2 路由统一回退 yml withdrawal.threshold。
    // 待 trade-core 授权后再恢复。见 resolveRoutingThreshold()。
    // @Autowired
    // private org.trade.solana.mapper.WithdrawAutoApprovalStrategyMapper withdrawAutoApprovalStrategyMapper;

    // @Autowired
    // private org.trade.solana.mapper.WithdrawAuditMapper withdrawAuditMapper;

    /** Solana memo 最大字节数限制 */
    private static final int SOLANA_MEMO_MAX_BYTES = 566;

    /**
     * 上链发送冷却时间上限（毫秒）：连续失败达上限后，同一条记录最多每 5 分钟重发一次。
     * 防止上链持续失败的"毒丸"记录被本调度器每 10 秒重新取到、每 10 秒重发一次
     * （getAccountInfo+getLatestBlockhash+sendTransaction 三连），疯狂烧 Ankr credits。
     *
     * ⚠️ 但"一律顶格 5 分钟"会误伤一类正常出金：出金第一步要回收用户 MUSD，若 MUSD 尚未结算上链
     * （onChain=0，reclaim insufficient），首次提交会失败——顶格 5 分钟冷却意味着"MUSD 到没到"每 5 分钟
     * 才检查一次，MUSD 早到了也要干等最多 5 分钟，导致出金真实 txHash 延迟数分钟才同步进资金流水。
     * 因此改为【梯度冷却】：见 {@link #effectiveCooldownMillis(int)}——首次失败很快重试，连续失败才逐步退到上限。
     */
    private static final long COOLDOWN_MILLIS = 300_000L;

    /** 已发送记录的冷却表：recordId -> 最后发送时间戳 */
    private final Map<Long, Long> sentCooldown = new ConcurrentHashMap<>();

    /** 连续失败次数表：recordId -> 连续失败次数（成功后清零）。用于梯度冷却，越失败越退避。 */
    private final Map<Long, Integer> failCounts = new ConcurrentHashMap<>();

    /**
     * 按连续失败次数计算冷却窗口（毫秒）。
     *   0 次（刚成功/首次）：{@link #COOLDOWN_MILLIS}——成功后的重发防抖，幂等重发无害，维持 5 分钟即可。
     *   1 次：30s、2 次：60s、3 次：120s——让"等 MUSD 到账"这类临时失败快速重试。
     *   ≥4 次：退回 5 分钟上限，压制真·毒丸记录的 Ankr 烧钱。
     */
    private long effectiveCooldownMillis(int failCount) {
        switch (failCount) {
            case 0:  return COOLDOWN_MILLIS;
            case 1:  return 30_000L;
            case 2:  return 60_000L;
            case 3:  return 120_000L;
            default: return COOLDOWN_MILLIS;
        }
    }

    /** 同一记录连续失败达到该次数后，向 trade-core 发 status=false 请求置失败终态 */
    private static final int POISON_REPORT_THRESHOLD = 5;

    /**
     * 记录上报：任何类型的记录连续失败达阈值后，回调 trade-core status=false 请求置失败终态。
     *
     * 背景：账内串行（getPendingRecords 每账户只取 MIN(id)）下，一条永远失败的队头记录
     * （如用户 MUSD 余额不足以扣结算）会队头阻塞同账户全部后续资金变更，除出金退款外
     * 这些失败原本没有任何终态出口。全类型覆盖：
     *   成交/返佣/赠金（资金转移类）——余额不足等的主发区；
     *   保证金/划转（纯 memo 类）——memo 异常等也可能；
     *   出金——提交 Safeheron 之前的持续失败（提交后的失败已有 Safeheron 轮询→退款置 40 链路），
     *         按契约 status=false 会触发 trade-core 退回出金金额，用户可重新发起。
     *
     * 交易上链对接文档 record-status-return：type 成交/保证金/划转 status 只能为 true。
     * 若 trade-core 按旧契约拒绝（R.success=false），本调用无任何副作用——记录维持 status=10
     * 继续梯度冷却重试，trade-core 返回的 msg 会打进日志（callbackRecordStatusFailed 内），
     * 用于确认其实际行为；若 trade-core 已支持并接受，记录被置终态离开队列，账户放行。
     * 达阈值后每 {@link #POISON_REPORT_THRESHOLD} 次失败重发一次，避免刷接口。
     */
    private void reportPoisonToTradeCore(TradeSolanaSyncEntity entity, String error) {
        TradeSyncType type = entity.getType();
        int fails = failCounts.getOrDefault(entity.getId(), 0);
        boolean isWithdraw = TradeSyncType.WITHDRAW.equals(type);
        // 出金的 privy_transaction 已置终态 FAILED（backend 侧 requestId 已是终态、拒绝重提，
        // 或 Safeheron 侧已失败且退款已闭环）→ 跳过 failCount 门槛直接上报 trade-core 置记录终态 40。
        // 背景：failCounts 是内存态，间隔 >5min 会被冷却清理清掉（见 processPendingRecords 开头 removeIf），
        // 重启后也清零，导致"终态失败"的单永远凑不齐 POISON_REPORT_THRESHOLD 次而无法收敛。
        // 终态失败本就不该重试，直接放行上报（如 MUSD 尚未退回会走 attemptMusdRefund 等待，不回刷接口）。
        PrivyTransactionEntity ptx = isWithdraw ? privyTransactionService.getBySyncSolanaId(entity.getId()) : null;
        boolean withdrawTerminalFailed = ptx != null && PrivyTransactionStatus.FAILED.equals(ptx.getStatus());

        // ⚠️ 热钱包资金不足（Safeheron 9026 Insufficient amount / 余额不足）：**不置终态、不 MUSD 退回**，
        // 保持 pending 卡着，等运维补仓后由本任务继续重试。资金不足是平台侧可恢复的临时状态，
        // 不应把用户出金单判死（判死会触发 trade-core 退回出金金额，用户需重新发起）。
        // 识别依据：privy_transaction.fail_reason 里含 9026 / Insufficient / 余额不足 / 资金不足。
        if (isWithdraw && ptx != null && ptx.getFailReason() != null
                && (ptx.getFailReason().contains("9026")
                    || ptx.getFailReason().toLowerCase().contains("insufficient")
                    || ptx.getFailReason().contains("余额不足")
                    || ptx.getFailReason().contains("资金不足"))) {
            log.warn("出金热钱包资金不足，保持 pending 等待补仓重试: syncId={}, requestId={}, fails={}, failReason={}",
                    entity.getId(), ptx.getRequestId(), fails,
                    ptx.getFailReason().length() > 200 ? ptx.getFailReason().substring(0, 200) : ptx.getFailReason());
            return;
        }

        // 出金放弃前要先完成 MUSD 退回（拿最终 hash 回调），达阈值后每轮都尝试推进（或终态失败直接放行），
        // 不按 %5 稀释（此时重试节奏已在梯度冷却上限，不会刷接口）；其余类型维持原节奏。
        if (isWithdraw ? (!withdrawTerminalFailed && fails < POISON_REPORT_THRESHOLD)
                       : (fails < POISON_REPORT_THRESHOLD || fails % POISON_REPORT_THRESHOLD != 0)) {
            return;
        }
        if (withdrawTerminalFailed) {
            log.warn("出金 privy_transaction 已终态失败，直接上报 trade-core 置终态: syncId={}, requestId={}, fails={}",
                    entity.getId(), ptx.getRequestId(), fails);
        }
        try {
            // 失败场景无链上交易，signature/realTxHash 用占位串过 trade-core 必填校验；
            // 出金例外：Step1 大概率已回收用户 MUSD（Worker /withdraw 先回收后建单），放弃前
            // 先把 MUSD 退回用户，signature/musd_tx_hash 用【退回发放的最终链上 hash】。
            String placeholder = "NO_TX_POISON_" + entity.getId();
            String signature = placeholder;
            if (isWithdraw && ptx != null) {
                if (ptx.getRequestId() != null && !ptx.getRequestId().isEmpty()) {
                    // allowUnsubmitted=true：本单从未在 Safeheron 建成单，Worker 校验回收已确认后放行退回；
                    // 退回建单后 Worker /withdraw 闸门会永久拒绝该 requestId 重提，无双花窗口
                    MusdRefundAttempt refund = attemptMusdRefund(ptx.getRequestId(), true);
                    if (refund.waiting) {
                        log.info("出金持续失败({}次)，等待 MUSD 退回最终 hash 后再回调 trade-core 置终态: syncId={}, requestId={}",
                                fails, entity.getId(), ptx.getRequestId());
                        return;
                    }
                    if (refund.txHash != null) {
                        signature = refund.txHash;
                    }
                } else {
                    log.warn("出金持续失败但 privy_transaction 无 requestId，无法退回 MUSD，按占位回调: syncId={}", entity.getId());
                }
            } else if (isWithdraw) {
                log.warn("出金持续失败但查不到 privy_transaction/requestId，无法退回 MUSD，按占位回调: syncId={}", entity.getId());
            }
            String msg = "连续上链失败 " + fails + " 次（队头阻塞账户 " + entity.getTradeAccountId() + "）: " + error;
            boolean accepted = tradeCoreCallbackService.callbackRecordStatusFailed(entity.getId(), signature, msg);
            if (accepted) {
                log.warn("【终态】trade-core 已接受失败回调，记录将离开待上链队列: id={}, type={}, tradeAccountId={}, fails={}",
                    entity.getId(), type, entity.getTradeAccountId(), fails);
                sentCooldown.remove(entity.getId());
                failCounts.remove(entity.getId());
            } else {
                log.error("【阻塞】trade-core 拒绝失败回调（返回 msg 见上一行日志），记录继续队头阻塞账户: id={}, type={}, tradeAccountId={}, fails={}",
                    entity.getId(), type, entity.getTradeAccountId(), fails);
            }
        } catch (Exception e) {
            log.error("上报 trade-core 异常: id={}", entity.getId(), e);
        }
    }

    /**
     * 触发 backend 每分钟 cron 任务集合（入金检测/任务重试/Safeheron 出金轮询/
      * MUSD 到账确认/策略驱动归集），把检测频率从 backend 原生 cron 的 1 分钟下限
      * 提到 5 秒。backend 侧原生 cron 仍按 1 分钟兜底跑一次，两边幂等、互不冲突，
     * 这边调用失败/超时不影响 backend 自己的节奏。
     *
      * backend 的 HTTP fast-tasks 已不再全量扫描钱包，5 秒触发只执行轻量轮询/对账任务，
      * 不会重复消耗钱包扫描所需的 Ankr credits。
     *
     * 用 fixedDelay（而非 fixedRate）：等上一次调用真正结束才开始计时下一次，
     * 避免 backend 响应变慢时在这条 HTTP 调用上堆积并发请求。
     */
    @Scheduled(fixedDelay = 5_000L)
    public void triggerBackendFastTasks() {
        try {
            boolean ok = cfWorkersApiService.triggerFastTasks();
            if (!ok) {
                log.warn("触发 backend fast-tasks 未成功（详情见 backend 自身日志）");
            }
        } catch (Exception e) {
            log.warn("触发 backend fast-tasks 异常: {}", e.getMessage());
        }
    }

    /**
     * 待上链记录处理（每 30 秒执行一次）
     *
     * 扫描 trade_solana_sync 表中 status=10 的记录，
     * 调用 backend API 发送 Memo 上链
     */
    /** 待上链单页取数条数 / 最大翻页数：整页被冷却或阻塞跳过时继续翻页，防止有毒账户占满配额饿死后续账户 */
    private static final int PENDING_PAGE_SIZE = 100;
    private static final int PENDING_MAX_PAGES = 5;

    @Scheduled(cron = "0/30 * * * * ?")
    public void processPendingRecords() {
        try {
            Set<Long> processedAccounts = new HashSet<>();  // 本批次已处理的账户
            Set<Long> blockedAccounts = new HashSet<>();    // 被阻塞的账户
            int processSize = 0;
            int successSize = 0, skipSize = 0, failSize = 0;

            // 清理过期冷却条目，防止内存泄漏（按上限清理；failCounts 随之清理，避免残留）
            long now = System.currentTimeMillis();
            sentCooldown.entrySet().removeIf(e -> {
                if (now - e.getValue() > COOLDOWN_MILLIS) {
                    failCounts.remove(e.getKey());
                    return true;
                }
                return false;
            });

            // 分页取待上链记录：正常情况第一页就有活干、只跑一页（行为与原来一致）；
            // 仅当整页都被冷却/阻塞跳过（有毒账户 id 靠前占满配额）时才翻下一页，
            // 把配额让给排在后面的无辜账户，最多翻 PENDING_MAX_PAGES 页兜底
            for (int page = 0; page < PENDING_MAX_PAGES; page++) {
                List<TradeSolanaSyncEntity> pendingList =
                    tradeSolanaSyncService.getPendingRecords(page * PENDING_PAGE_SIZE, PENDING_PAGE_SIZE);
                if (pendingList.isEmpty()) {
                    break;
                }
                processSize += pendingList.size();
                int attemptedThisPage = 0;  // 本页真实执行（成功+失败）条数

            for (TradeSolanaSyncEntity syncEntity : pendingList) {
                Long accountId = syncEntity.getTradeAccountId();

                // 冷却期内跳过（梯度冷却：按连续失败次数决定窗口，避免临时失败被顶格 5 分钟拖住）
                Long lastSent = sentCooldown.get(syncEntity.getId());
                if (lastSent != null) {
                    long cd = effectiveCooldownMillis(failCounts.getOrDefault(syncEntity.getId(), 0));
                    if (System.currentTimeMillis() - lastSent < cd) {
                        skipSize++;
                        continue;
                    }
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
                    attemptedThisPage++;
                    if (result) {
                        successSize++;
                        processedAccounts.add(accountId);
                        // 成功即清零失败计数：syncToSolana 内部已写 sentCooldown（成功防抖，failCount=0 → 5min），
                        // 下轮若该记录仍需处理按成功防抖节奏走，不受之前失败次数影响
                        failCounts.remove(syncEntity.getId());
                    } else {
                        failSize++;
                        blockedAccounts.add(accountId);
                        // 失败写冷却（梯度）：累加失败次数，effectiveCooldownMillis 首次只冷却 30s，
                        // 连续失败才逐步退到 5 分钟上限，压制毒丸的同时不拖住"等 MUSD 到账"这类临时失败
                        failCounts.merge(syncEntity.getId(), 1, Integer::sum);
                        sentCooldown.put(syncEntity.getId(), System.currentTimeMillis());
                        reportPoisonToTradeCore(syncEntity, "上链连续失败（业务失败，详见此前日志）");
                    }
                } catch (Exception e) {
                    attemptedThisPage++;
                    failSize++;
                    blockedAccounts.add(accountId);
                    // 异常同样按梯度冷却，防止毒丸记录每 10 秒重发
                    failCounts.merge(syncEntity.getId(), 1, Integer::sum);
                    sentCooldown.put(syncEntity.getId(), System.currentTimeMillis());
                    log.error("上链处理失败: id={}", syncEntity.getId(), e);
                    reportPoisonToTradeCore(syncEntity, "上链连续异常: " + e.getMessage());
                }
            }

                // 本页有真实执行、或本页未取满（后面没有更多记录）→ 结束；整页全跳过才翻下一页
                if (attemptedThisPage > 0 || pendingList.size() < PENDING_PAGE_SIZE) {
                    break;
                }
                log.info("待上链第 {} 页全部被冷却/阻塞跳过，翻页续取让位后续账户", page + 1);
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
                // changeType=3（亏损/手续费，用户钱包签名）：维持原逻辑，提交即回调 trade-core。
                // changeType=4（盈利，MUSD_LD 平台钱包 Safeheron 签名）：提交只拿到 Safeheron txKey，
                //   此处【不回调】，由 pollSafeheronSettlementAndCallback 拿到真实链上 txHash 后才回调（避免把 txKey 当签名）。
                if (changeType == 3) {
                    log.info("成交亏损/手续费（含 Memo）已提交: id={}, tradeAccountId={}, amount={}, signature={}",
                        entity.getId(), entity.getTradeAccountId(), tradeAmount, signature);
                    tradeCoreCallbackService.callbackMemoSent(
                        entity.getId(), signature, entity.getTradeAccountId());
                } else {
                    log.info("成交盈利（含 Memo）已提交 Safeheron，待确认后回调 trade-core: id={}, tradeAccountId={}, amount={}, txKey={}",
                        entity.getId(), entity.getTradeAccountId(), tradeAmount, signature);
                }
                return true;
            }

            // ── FIAT_DEPOSIT / FIAT_WITHDRAWAL / ADJUSTMENT：统一操作【MUSD 管理钱包 musd_manager】──
            // 正向发放：changeType=6 + 对应 bizType（Safeheron 管理钱包签名，确认后回调）
            // 负向回收：changeType=3 + 对应 bizType（用户 Privy 签名，提交即回调）
            // 法币 70/80 的方向由类型固定并校验符号；调账 90 直接按 amount 正负决定方向。
            if (isMusdManagerFlow(entity.getType())) {
                BigDecimal managerAmount = entity.getAmount();
                final int changeType;
                try {
                    changeType = resolveMusdManagerChangeType(entity.getType(), managerAmount);
                } catch (IllegalArgumentException invalid) {
                    log.error("MUSD 管理钱包资金变更拒绝上链: id={}, type={}, tradeAccountId={}, amount={}, reason={}",
                        entity.getId(), entity.getType(), entity.getTradeAccountId(), managerAmount, invalid.getMessage());
                    return false;
                }
                PrivyTransactionEntity existing = privyTransactionService.getBySyncSolanaId(entity.getId());
                String signature = executeTransferWithMemo(entity, changeType, existing, "MUSD");
                if (signature == null) {
                    // 完整告警已在 executeTransferWithMemo 内部打过，这里不重复弹告警，只留 debug 痕迹。
                    log.debug("MUSD 管理钱包资金变更失败，已在 executeTransferWithMemo 内告警: id={}, type={}",
                        entity.getId(), entity.getType());
                    return false;
                }
                sentCooldown.put(entity.getId(), System.currentTimeMillis());
                // changeType=3（负向回收，用户钱包 Privy 签名）提交即拿到真实链上签名并回调。
                // changeType=6（正向发放，管理钱包 Safeheron 签名）仅拿 Safeheron txKey，
                // 由 pollSafeheronSettlementAndCallback 拿最终 txHash 后回调。
                if (changeType == 3) {
                    log.info("MUSD 管理钱包回收（含 Memo）已提交: id={}, type={}, tradeAccountId={}, amount={}, signature={}",
                        entity.getId(), entity.getType(), entity.getTradeAccountId(), managerAmount, signature);
                    tradeCoreCallbackService.callbackMemoSent(
                        entity.getId(), signature, entity.getTradeAccountId());
                } else {
                    log.info("MUSD 管理钱包发放（含 Memo）已提交 Safeheron，待确认后回调 trade-core: id={}, type={}, tradeAccountId={}, amount={}, txKey={}",
                        entity.getId(), entity.getType(), entity.getTradeAccountId(), managerAmount, signature);
                }
                return true;
            }

            // ── COMMISSION / GIFT：返佣/赠金，协议金库 → toAddress（金额为正） ──
            if ((TradeSyncType.COMMISSION.equals(entity.getType()) || TradeSyncType.GIFT.equals(entity.getType()))
                    && needsFundTransfer(entity)) {
                String toAddr = entity.getToAddress();
                if (toAddr == null || toAddr.isEmpty()) {
                    log.error("返佣/赠金缺少到账地址: id={}, tradeAccountId={}, type={} | {}",
                        entity.getId(), entity.getTradeAccountId(), entity.getType(), changeTypeDesc(6, entity));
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
                // changeType=6（返佣/赠金，平台钱包 Safeheron 签名）：提交只拿到 Safeheron txKey，
                // 【不回调】，由 pollSafeheronSettlementAndCallback 拿真实链上 txHash 后才回调。
                log.info("返佣/赠金（含 Memo）已提交 Safeheron，待确认后回调 trade-core: id={}, type={}, tradeAccountId={}, toAddress={}, txKey={}",
                    entity.getId(), entity.getType(), entity.getTradeAccountId(), toAddr, signature);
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
                // changeType=3(消费)/5(划转)：用户 Privy 钱包签名，提交即拿到真实 Solana 签名 → 维持原逻辑提交即回调。
                // changeType=4(退款)：MUSD_LD 平台钱包 Safeheron 签名，提交只拿到 Safeheron txKey →
                //   【不回调】，由 pollSafeheronSettlementAndCallback 拿真实链上 txHash 后才回调。
                if (changeType == 3 || changeType == 5) {
                    log.info("消费/划转（含 Memo）已提交: id={}, tradeAccountId={}, changeType={}, signature={}",
                        entity.getId(), entity.getTradeAccountId(), changeType, signature);
                    tradeCoreCallbackService.callbackMemoSent(
                        entity.getId(), signature, entity.getTradeAccountId());
                } else {
                    log.info("退款（含 Memo）已提交 Safeheron，待确认后回调 trade-core: id={}, tradeAccountId={}, changeType={}, txKey={}",
                        entity.getId(), entity.getTradeAccountId(), changeType, signature);
                }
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
     * - FIAT_DEPOSIT/FIAT_WITHDRAWAL/ADJUSTMENT：统一操作 MUSD 管理钱包；调账按 amount 正负决定方向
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
        // 法币/调账：amount 非零即需要 MUSD 转移（方向/符号在管理钱包分支内校验）
        if (isMusdManagerFlow(entity.getType())) {
            return true;
        }
        // 消费/退款：无论 fromAddress 是否为空，资金转移都是必须的
        return TradeSyncType.ACCOUNT_TRANSFER.equals(entity.getType());
    }

    /**
     * MUSD 管理钱包资金流：法币入金、法币出金和资金调账共用同一条安全路由。
     */
    static boolean isMusdManagerFlow(TradeSyncType type) {
        return TradeSyncType.FIAT_DEPOSIT.equals(type)
            || TradeSyncType.FIAT_WITHDRAWAL.equals(type)
            || TradeSyncType.ADJUSTMENT.equals(type);
    }

    /**
     * 解析 MUSD 管理钱包资金方向：
     * 6 = MUSD_MANAGER -> 用户，3 = 用户 -> MUSD_MANAGER。
     *
     * 法币类型保持固定方向；ADJUSTMENT 按金额正负决定方向。零金额没有可上链资金流，直接拒绝。
     */
    static int resolveMusdManagerChangeType(TradeSyncType type, BigDecimal amount) {
        if (!isMusdManagerFlow(type)) {
            throw new IllegalArgumentException("非 MUSD 管理钱包资金类型: " + type);
        }
        if (amount == null || amount.compareTo(BigDecimal.ZERO) == 0) {
            throw new IllegalArgumentException("MUSD 管理钱包资金变更金额必须非零");
        }
        if (TradeSyncType.FIAT_DEPOSIT.equals(type)) {
            if (amount.signum() <= 0) {
                throw new IllegalArgumentException("法币入金金额必须为正数");
            }
            return 6;
        }
        if (TradeSyncType.FIAT_WITHDRAWAL.equals(type)) {
            if (amount.signum() >= 0) {
                throw new IllegalArgumentException("法币出金金额必须为负数");
            }
            return 3;
        }
        return amount.signum() > 0 ? 6 : 3;
    }

    /** backend 用 bizType 解析实际 MUSD 管理钱包，不能信任上游传入的钱包地址。 */
    static String resolveMusdManagerBizType(TradeSyncType type) {
        if (TradeSyncType.FIAT_DEPOSIT.equals(type)) {
            return "fiat_deposit";
        }
        if (TradeSyncType.FIAT_WITHDRAWAL.equals(type)) {
            return "fiat_withdrawal";
        }
        if (TradeSyncType.ADJUSTMENT.equals(type)) {
            return "adjustment";
        }
        throw new IllegalArgumentException("非 MUSD 管理钱包资金类型: " + type);
    }

    /**
     * L1/L2 出金路由阈值（与管理后台"自动放行额度"同源联动）。
     *
    * 通过 correlation.moneyTransfers 回查 mullet_withdraw_audit.channel_code，再读取
    * mullet_withdraw_auto_approval_strategy 当前生效的链上策略：单笔 < auto_approval_amount = trade-core 自动放行
     * 走 L1；>= 该值 = 人工审批后走 L2。管理后台改额度，路由无需发版自动跟随。
     * 表缺失/无匹配行/查询异常时回退 yml withdrawal.threshold（fail-safe，当前 100）。
     *
     * ⚠️ 2026-08-30: 生产库 solana001 对 mullet_withdraw_audit 无 SELECT 权限，联表反查会持续触发
     * Druid discard ERROR。已临时禁用本联动，直接回退 yml threshold；待 trade-core 授权后恢复。
     */
    private BigDecimal resolveRoutingThreshold(String chainForRoute, TradeSolanaSyncEntity entity) {
        BigDecimal fallback = cfWorkersApiConfig.getWithdrawal().getThreshold();
        // 临时禁用自动审批额度联动（见上方注释）
        return fallback;
        /*
        try {
            JSONObject correlation = JSON.parseObject(entity.getCorrelation());
            JSONArray moneyTransfers = correlation.getJSONArray("moneyTransfers");
            Long moneyTransferId = moneyTransfers == null || moneyTransfers.isEmpty()
                ? null : moneyTransfers.getLong(0);
            if (moneyTransferId == null) return fallback;

            String channelCode = withdrawAuditMapper.selectChannelCodeByMoneyTransferId(moneyTransferId);
            if (channelCode == null || channelCode.isEmpty()) return fallback;

            WithdrawAutoApprovalStrategyEntity strategy =
                withdrawAutoApprovalStrategyMapper.selectActiveOnChainByChannel(channelCode);
            if (strategy != null && strategy.getAutoApprovalAmount() != null
                    && strategy.getAutoApprovalAmount().signum() > 0) {
                return strategy.getAutoApprovalAmount();
            }
            log.warn("自动审批策略表无当前生效行（channelCode={}），L1/L2 路由回退 yml 阈值 {}",
                channelCode, fallback);
        } catch (Exception e) {
            log.warn("读取自动审批策略表失败，L1/L2 路由回退 yml 阈值 {}: {}", fallback, e.getMessage());
        }
        return fallback;
        */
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
            // 终态失败禁重提：backend 将 requestId 视为一次性幂等键，终态(failed)后
            // 再提会撞 500"requestId is terminal and cannot be reused"，且 MUSD 回收/退回
            // 已由失败链路闭环。这里直接返回 null（不留 signature），由 processPendingRecords
            // 的上报链路回调 trade-core 置记录终态(40)，避免无限重试刷告警。
            if (existing != null && PrivyTransactionStatus.FAILED.equals(existing.getStatus())) {
                log.warn("提现已终态失败，禁止重提: syncId={}, requestId={}", syncId, existing.getRequestId());
                return null;
            }

            java.math.BigDecimal withdrawAmount = entity.getAmount() != null
                ? entity.getAmount().abs()
                : java.math.BigDecimal.ZERO;

            // fromAddress 路由：
            // - 所有链（SOL/ETH/BSC/TRON）出金统一走 Safeheron 出金热钱包，按金额选 L1(<阈值) 或 L2(>=阈值)
            //   阈值见 CfWorkersApiConfig.WithdrawalConfig.threshold（当前 100 USDC：<100 走 L1 自动放行，>=100 走 L2 人工审批）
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
            // L1/L2 分档阈值与管理后台"自动放行额度"同源：优先读自动审批策略表，无匹配回退 yml threshold
            BigDecimal routingThreshold = resolveRoutingThreshold(chainForRoute, entity);
            String withdrawFromAddress = cfWorkersApiConfig.getWithdrawal()
                    .resolveFromAddress(chainForRoute, withdrawAmount, routingThreshold);
            if (withdrawFromAddress == null || withdrawFromAddress.isEmpty()) {
                log.error("出金来源热钱包未配置: syncId={}, chain={}（检查 withdrawal.l1-/l2- 配置）", syncId, chainForRoute);
                return null;
            }
            log.info("出金路由(Safeheron 热钱包): syncId={}, chain={}, amount={}, threshold={}, fromAddress={}",
                    syncId, chainForRoute, withdrawAmount, routingThreshold, withdrawFromAddress);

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

            long backendCallStart = System.currentTimeMillis();
            PrivyWithdrawResponse response = cfWorkersApiService.withdraw(request);
            long backendCallMs = System.currentTimeMillis() - backendCallStart;

            if (response != null && response.getSuccess()) {
                String signature = response.getPrivyTransactionId(); // txHash = signature
                txEntity.setPrivyTransactionId(signature);
                txEntity.setMusdTxHash(response.getMusdTxHash());
                txEntity.setStatus(PrivyTransactionStatus.SUBMITTED);
                privyTransactionService.updateById(txEntity);
                log.info("提现（含 Memo）提交成功: syncId={}, signature={}, musdTxHash={}, backendCallMs={}",
                        syncId, signature, response.getMusdTxHash(), backendCallMs);
                return signature;
            } else {
                String err = response != null ? response.getError() : "Unknown error";
                // 终态请求Id错误（requestId 已被 backend 判为终态=failed）→ 直接置 FAILED：
                // 该 requestId 已被一贯地拒绝，重试只会无限刷 500，且 MUSD 回收/退回已由失败链路闭环。
                // 置 FAILED 后 processPendingRecords 走上报回调 trade-core 置记录终态(40)。
                boolean terminalReuseErr = err != null
                        && (err.contains("requestId is terminal") || err.contains("cannot be reused")
                            || err.contains("already refunded") || err.contains("already submitted"));
                txEntity.setStatus(terminalReuseErr ? PrivyTransactionStatus.FAILED : PrivyTransactionStatus.RETRY);
                txEntity.setFailReason(err != null && err.length() > 500 ? err.substring(0, 500) : err);
                privyTransactionService.updateById(txEntity);
                log.error("提现提交失败: syncId={}, status={}, error={}, backendCallMs={}",
                        syncId, txEntity.getStatus(), err, backendCallMs);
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
     * changeType=6 时按 entity.type 细分返佣(50)/赠金(60)，二者出金平台钱包不同。
     * 钱包具体地址随环境配置漂移（测试/生产不同），此处只写钱包名，地址看日志的「从 … 到 …」行。
     */
    private String changeTypeDesc(int changeType, TradeSolanaSyncEntity entity) {
        switch (changeType) {
            case 3:
                if (entity != null && TradeSyncType.FIAT_WITHDRAWAL.equals(entity.getType())) {
                    return "changeType=3(法币出金,type=80): 用户MUSD钱包(Privy签) → 管理钱包musd_manager(backend按bizType解析)";
                }
                if (entity != null && TradeSyncType.ADJUSTMENT.equals(entity.getType())) {
                    return "changeType=3(资金调账扣减,type=90): 用户MUSD钱包(Privy签) → 管理钱包musd_manager(backend按bizType解析)";
                }
                return "changeType=3(成交亏损/手续费): 用户MUSD钱包(Privy签) → LD结算钱包musd_ld";
            case 4:
                return "changeType=4(成交盈利/退款): LD结算钱包musd_ld(Safeheron签) → 用户MUSD钱包";
            case 5:
                return "changeType=5(划转): 用户↔用户(MUSD) + 源侧转 MUSD(Privy签)";
            case 6:
                if (entity != null && TradeSyncType.FIAT_DEPOSIT.equals(entity.getType())) {
                    return "changeType=6(法币入金,type=70): 管理钱包musd_manager(Safeheron签) → 用户MUSD钱包";
                }
                if (entity != null && TradeSyncType.ADJUSTMENT.equals(entity.getType())) {
                    return "changeType=6(资金调账补发,type=90): 管理钱包musd_manager(Safeheron签) → 用户MUSD钱包";
                }
                if (entity != null && TradeSyncType.GIFT.equals(entity.getType())) {
                    return "changeType=6(赠金,type=60): 平台钱包musd_activity(Safeheron签) → 用户MUSD钱包";
                }
                if (entity != null && TradeSyncType.COMMISSION.equals(entity.getType())) {
                    return "changeType=6(返佣,type=50): 平台钱包musd_agent(Safeheron签) → 用户MUSD钱包";
                }
                return "changeType=6(返佣/赠金): 平台钱包musd_agent或musd_activity(Safeheron签) → 用户MUSD钱包";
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
            final boolean managerPayout = changeType == 6
                && (TradeSyncType.FIAT_DEPOSIT.equals(entity.getType())
                    || TradeSyncType.ADJUSTMENT.equals(entity.getType()));
            final boolean managerReclaim = changeType == 3
                && (TradeSyncType.FIAT_WITHDRAWAL.equals(entity.getType())
                    || TradeSyncType.ADJUSTMENT.equals(entity.getType()));
            // 成交结算收/付方 = MUSD LD 结算钱包（取代原协议金库）；未配置 musd-ld-address 时回退协议金库
            String settlementVault = cfWorkersApiConfig.getMusdLdAddress();
            String toAddress = entity.getToAddress();
            // 消费(3 用户→LD)：MUSD 一律收至 MUSD LD 结算钱包（不再走协议金库）。
            // 法币出金(type=80)/负向调账(type=90)同样填此占位过 backend 的 toAddress 必填校验——实际收款方
            // 由 backend 按 bizType 解析为管理钱包 musd_manager，忽略此值。
            if (changeType == 3) {
                toAddress = settlementVault;
            }
            // changeType=4：trade-core 把用户钱包写在 from_address（to 留空），取它补全 toAddress，
            // 让日志和 privy_transaction 记录不再是 null。仅作展示——backend 的 changeType=4 分支
            // 按 tradeAccountId 自行解析实际收款地址，不信任这里传的值（表内地址出现过与 D1
            // 不一致的脏数据，如 syncId=421 的 87Zxz7…）。
            if (changeType == 4 && (toAddress == null || toAddress.isEmpty())
                    && entity.getFromAddress() != null && !entity.getFromAddress().isEmpty()
                    && !entity.getFromAddress().equals(settlementVault)) {
                toAddress = entity.getFromAddress();
            }
            // changeType=4（退款/盈利发放）或 changeType=6 管理钱包发放且 tradeAccountId 存在时，
            // toAddress 可为空——backend 会通过 tradeAccountId 自动解析用户 MUSD 钱包地址
            boolean backendResolvesToAddress = entity.getTradeAccountId() != null
                && (changeType == 4 || managerPayout);
            if ((toAddress == null || toAddress.isEmpty()) && !backendResolvesToAddress) {
                log.error("❌ 转账目标地址为空\n  syncId: {}  tradeAccountId: {}\n  流向: {}",
                    entity.getId(), entity.getTradeAccountId(), changeTypeDesc(changeType, entity));
                return null;
            }

            final String finalToAddress = toAddress;
            String fromAddress = entity.getFromAddress();
            // changeType=4（LB→用户，盈利发放/退款）：from 始终是 MUSD LD 结算钱包，忽略 sync 记录里的地址
            // trade-core 可能将用户地址写入 from_address，但实际资金来自 LD 结算钱包（backend 由 Safeheron 签名发出）
            if (changeType == 4) {
                fromAddress = settlementVault;
            }
            final String finalFromAddress = fromAddress;
            // 日志展示用的转出方：changeType=6 无 fromAddress（backend 按 bizType 选平台钱包），
            // 打「null」会让人误以为脏数据，这里直接写明实际出金的平台钱包名。
            final String fromDisplay = (changeType == 6)
                ? (managerPayout ? "musd_manager(管理钱包)"
                    : TradeSyncType.GIFT.equals(entity.getType()) ? "musd_activity(赠金平台钱包)" : "musd_agent(返佣平台钱包)")
                : shortAddr(finalFromAddress);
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
            if (TradeSyncType.ADJUSTMENT.equals(entity.getType())) {
                txEntity.setType(PrivyTransactionType.TRANSFER_ADJUSTMENT);
                // 外部签名/广播前先固化调账审计类型和幂等 requestId；落库失败则禁止提交资金操作。
                if (!privyTransactionService.updateById(txEntity)) {
                    log.error("资金调账审计记录预落库失败，拒绝提交: syncId={}, requestId={}",
                        entity.getId(), txEntity.getRequestId());
                    return null;
                }
            }

            PrivyTransferRequest request = new PrivyTransferRequest();
            request.setTradeAccountId(entity.getTradeAccountId());
            request.setFromAddress(finalFromAddress);
            request.setToAddress(finalToAddress);
            request.setAmount(transferAmount);
            request.setChangeType(changeType);
            request.setRequestId(txEntity.getRequestId());
            request.setToken(token);
            // changeType=6（返佣/赠金/法币入金/正向调账）：平台钱包发放，无 fromAddress；传 bizType 让后端选源钱包
            // （commission→MUSD_AGENT，gift→MUSD_ACTIVITY，fiat_deposit/adjustment→MUSD_MANAGER）。
            if (changeType == 6) {
                request.setBizType(managerPayout ? resolveMusdManagerBizType(entity.getType())
                    : TradeSyncType.GIFT.equals(entity.getType()) ? "gift" : "commission");
            }
            // changeType=3 法币出金/负向调账：传 bizType 让后端把收款方解析为管理钱包（而非 MUSD_LD）
            if (managerReclaim) {
                request.setBizType(resolveMusdManagerBizType(entity.getType()));
            }
            // 将业务 Memo 合并进转账交易（backend 在同一笔 Solana 交易中附加 Memo 指令）
            String memoParam = entity.getMemoParam();
            if (memoParam != null && !memoParam.isEmpty()) {
                request.setMemo(compressMemoIfNeeded(memoParam));
            }

            long backendCallStart = System.currentTimeMillis();
            PrivyTransferResponse response = cfWorkersApiService.transfer(request);
            long backendCallMs = System.currentTimeMillis() - backendCallStart;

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
                        changeTypeDesc(changeType, entity), fromDisplay, shortAddr(finalToAddress), dbEx);
                }
                log.info("转账（含 Memo）提交成功: syncId={}, changeType={}, signature={}, backendCallMs={}",
                        entity.getId(), changeType, signature, backendCallMs);
                return signature;
            } else {
                String err = response != null ? response.getError() : "Unknown error";
                txEntity.setStatus(PrivyTransactionStatus.RETRY);
                txEntity.setFailReason(err != null && err.length() > 500 ? err.substring(0, 500) : err);
                try {
                    privyTransactionService.updateById(txEntity);
                } catch (Exception dbEx) {
                    log.error("❌ 转账失败且 DB 更新异常\n  syncId: {}  tradeAccountId: {}\n  流向: {}",
                        entity.getId(), entity.getTradeAccountId(), changeTypeDesc(changeType, entity), dbEx);
                }
                log.error("❌ MUSD转账提交失败\n" +
                        "  syncId: {}  tradeAccountId: {}\n" +
                        "  金额: {} {}\n" +
                        "  流向: {}\n" +
                        "  从 {} 到 {}\n" +
                        "  原因: {}\n" +
                        "  详情: {}\n" +
                        "  backendCallMs: {}",
                    entity.getId(), entity.getTradeAccountId(), transferAmount, token,
                    changeTypeDesc(changeType, entity), fromDisplay, shortAddr(finalToAddress),
                    friendlyReason(err), err, backendCallMs);
                return null;
            }
        } catch (Exception e) {
            log.error("❌ 转账执行异常\n  syncId: {}  tradeAccountId: {}\n  流向: {}\n  原因: {}",
                entity.getId(), entity.getTradeAccountId(), changeTypeDesc(changeType, entity), friendlyReason(e.getMessage()), e);
            return null;
        }
    }

    /**
     * 成交盈利/返佣/赠金/法币入金/正向调账的 Safeheron 终态确认 + 回调 trade-core（每 30 秒执行一次）
     *
     * 背景：这些结算(changeType 4/6)经 Safeheron 平台钱包签名，提交只拿到 Safeheron txKey（非真实链上签名），
     * 故提交时【不回调】trade-core（见 syncToSolana）。本任务与出金同理：查 Safeheron 通用状态接口拿真实链上 txHash，
     * 再做一次 Solana RPC 确认取 fee/slot，只有【真正链上成功】才回调 trade-core（带真实 signature+fee/slot → trade-core status=30）。
     *
     * - Safeheron success + 真实 txHash：RPC 确认无误 → callbackRecordStatusSuccess（唯一一次终态回调）→ privy_transaction 置 SUCCESS。
     * - Safeheron failed/rejected，或链上 err：callbackRecordStatusFailed（trade-core 账目对齐）→ 置 FAILED，不自动重发（避免双花）。
     * - 其它(pending/processing/broadcasting)：不动，下一轮再查。
     */
    @Scheduled(cron = "0/30 * * * * ?")
    public void pollSafeheronSettlementAndCallback() {
        try {
            List<PrivyTransactionEntity> list = privyTransactionService.getPendingSettlements(50);
            if (list.isEmpty()) {
                return;
            }
            RpcClient rpcClient = SolanajConnectUtil.connectMainnet();
            for (PrivyTransactionEntity ptx : list) {
                Long syncId = ptx.getSyncSolanaId();
                try {
                    String sfTxId = ptx.getPrivyTransactionId(); // Safeheron txKey
                    if (syncId == null || sfTxId == null || sfTxId.isEmpty()) {
                        continue;
                    }
                    // 1. 查 Safeheron 真实链上 txHash（webhook 回填后才有值）
                    org.trade.solana.vo.privy.PrivyWithdrawStatusResponse st =
                            cfWorkersApiService.getSafeheronTxStatus(ptx.getRequestId(), sfTxId);
                    if (st == null) {
                        continue;
                    }
                    String chainStatus = st.getData() != null ? st.getData().getStatus() : null;

                    if (st.isSuccess() && st.getTxHash() != null && !st.getTxHash().isEmpty()) {
                        String realTxHash = st.getTxHash();
                        // 2. Solana RPC 二次确认 + 取 fee/slot（fee/slot 非空 trade-core 才置为终态 30）
                        ConfirmedTransaction tx;
                        try {
                            tx = rpcClient.getApi().getTransaction(realTxHash);
                        } catch (RpcException e) {
                            log.warn("结算确认 RPC 异常，下一轮重试: syncId={}, txHash={}", syncId, realTxHash, e);
                            continue;
                        }
                        if (tx == null || tx.getMeta() == null) {
                            continue; // 链上尚未可查，下一轮再试
                        }
                        BigDecimal fee = new BigDecimal(tx.getMeta().getFee());
                        Long slot = tx.getSlot();
                        if (tx.getMeta().getErr() == null) {
                            // ✅ 真正链上成功 → 唯一一次终态回调
                            boolean done = tradeCoreCallbackService.callbackRecordStatusSuccess(syncId, realTxHash, fee, slot);
                            if (done) {
                                long confirmedAt = System.currentTimeMillis();
                                ptx.setStatus(PrivyTransactionStatus.SUCCESS);
                                ptx.setTxHash(realTxHash);
                                ptx.setFee(fee);
                                ptx.setSlot(slot);
                                ptx.setUpdatedAt(confirmedAt);
                                ptx.setConfirmedAt(confirmedAt);
                                privyTransactionService.updateById(ptx);
                                long elapsedMs = ptx.getCreatedAt() != null ? confirmedAt - ptx.getCreatedAt() : -1;
                                log.info("结算最终成功并回调 trade-core: syncId={}, changeType={}, txHash={}, elapsedMs={}",
                                        syncId, ptx.getChangeType(), realTxHash, elapsedMs);
                            } else {
                                log.warn("结算回调 trade-core 失败(可重试)，下一轮重试: syncId={}, txHash={}", syncId, realTxHash);
                            }
                        } else {
                            // ❌ 链上执行失败 → 回调失败让 trade-core 账目对齐，置 FAILED 不再重发
                            String errorMsg = tx.getMeta().getErr().toString();
                            tradeCoreCallbackService.callbackRecordStatusFailed(syncId, realTxHash, errorMsg);
                            ptx.setStatus(PrivyTransactionStatus.FAILED);
                            ptx.setTxHash(realTxHash);
                            ptx.setFailReason(errorMsg.length() > 500 ? errorMsg.substring(0, 500) : errorMsg);
                            ptx.setUpdatedAt(System.currentTimeMillis());
                            privyTransactionService.updateById(ptx);
                            log.error("【结算链上失败，已回调 trade-core 对齐】syncId={}, changeType={}, txHash={}, error={}",
                                    syncId, ptx.getChangeType(), realTxHash, errorMsg);
                        }
                    } else if ("failed".equalsIgnoreCase(chainStatus) || "rejected".equalsIgnoreCase(chainStatus)) {
                        // Safeheron 侧失败/拒绝 → 回调失败对齐，置 FAILED（人工核实，不自动重发避免双花）
                        tradeCoreCallbackService.callbackRecordStatusFailed(syncId, sfTxId, "Safeheron " + chainStatus);
                        ptx.setStatus(PrivyTransactionStatus.FAILED);
                        ptx.setFailReason("Safeheron " + chainStatus);
                        ptx.setUpdatedAt(System.currentTimeMillis());
                        privyTransactionService.updateById(ptx);
                        log.error("【结算 Safeheron 失败，已回调 trade-core 对齐，需人工核实】syncId={}, requestId={}, status={}, txKey={}",
                                syncId, ptx.getRequestId(), chainStatus, sfTxId);
                    }
                    // pending/processing/broadcasting → 不动，下一轮再查
                } catch (Exception e) {
                    log.error("结算轮询回调异常: syncId={}", syncId, e);
                }
            }
        } catch (Exception e) {
            log.error("结算轮询回调任务异常: ", e);
        }
    }

    /**
     * Safeheron 出金最终确认 + 回调 trade-core（每 5 秒执行一次）
     *
     * 新出金流程的确认环节。背景：trade-core 收到第一次完成回调后即把记录置"完成态"、之后拒绝任何更新
     * （"上链记录状态已完成"）。所以提交时【不能】把 Safeheron txKey 回调给它，否则真实 txHash 再也写不进去。
     * 改为：提交时不回调，出金记录以 privy_transaction 为准（非终态），由本任务查 Safeheron /withdraw/status：
     *   - success + 真实 txHash → 用【真实 txHash】回调 trade-core（首次且唯一一次完成回调）；
     *                             回调成功（或旧记录已完成）→ 把真实 txHash 写回 privy_transaction 并置 SUCCESS，停止轮询。
     *   - failed / rejected     → 回调 trade-core 失败态（RecordStatusReturnDTO.fail），由 trade-core 按文档表退回出金金额；
     *                             回调成功（或旧记录已完成）→ 置 privy_transaction FAILED，停止轮询。信任 Safeheron 自己
     *                             上报的终态（txHash 为空即未广播），不做链上二次确认。
     *   - 其它（pending 等）     → 不动，下一轮再查。
     *
     * 出金已从 PrivyStatusPollCron / PrivyDepositPollingTask 的 Privy 轮询中排除（见 getPendingTransactions），
     * 不会再被用 Privy 端点查 Safeheron txKey 而把状态写乱。不设时间窗（出金可能挂人工审核 >24h 仍需确认），
     * 历史旧记录由"回调被拒已完成→自愈置 SUCCESS"一轮清理。完全信任 Safeheron 状态，不做链上 RPC 确认。
     */
    @Scheduled(cron = "0/5 * * * * ?")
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
                            long confirmedAt = System.currentTimeMillis();
                            ptx.setStatus(PrivyTransactionStatus.SUCCESS);
                            ptx.setTxHash(realTxHash);
                            ptx.setUpdatedAt(confirmedAt);
                            ptx.setConfirmedAt(confirmedAt);
                            privyTransactionService.updateById(ptx);
                            long elapsedMs = ptx.getCreatedAt() != null ? confirmedAt - ptx.getCreatedAt() : -1;
                            log.info("出金最终成功并回调 trade-core 完成: syncId={}, txHash={}, elapsedMs={}", syncId, realTxHash, elapsedMs);
                        } else {
                            log.warn("出金真实 txHash 回调 trade-core 失败(可重试)，下一轮重试: syncId={}, txHash={}", syncId, realTxHash);
                        }
                    } else if ("failed".equalsIgnoreCase(chainStatus) || "rejected".equalsIgnoreCase(chainStatus)) {
                        // 最终失败 → 先把 Step1 回收的 MUSD 从管理钱包退回用户（给用户重新入金），
                        // 拿到退回发放的【最终链上 hash】后才回调 trade-core 失败态（触发账本退款）：
                        // musd_tx_hash/signature 用退回发放 hash，而非回收 hash/txKey 占位。
                        // Worker 端退回全幂等（musd-refund:{requestId}），hash 未回填前每轮重查。
                        String errorMsg = "Safeheron withdrawal " + chainStatus + " (txKey=" + ptx.getPrivyTransactionId() + ")";
                        String signature;
                        if (ptx.getMusdTxHash() != null && !ptx.getMusdTxHash().isEmpty()) {
                            MusdRefundAttempt refund = attemptMusdRefund(ptx.getRequestId(), false);
                            if (refund.waiting) {
                                log.info("出金最终失败，等待 MUSD 退回最终 hash 后再回调 trade-core: syncId={}, requestId={}, status={}",
                                        syncId, ptx.getRequestId(), chainStatus);
                                continue;
                            }
                            // 不可退（如回收记录缺失）→ 退化用回收 hash，保持旧行为不阻塞退款
                            signature = refund.txHash != null ? refund.txHash : ptx.getMusdTxHash();
                        } else {
                            // Step1 没回收过 MUSD → 无退回，txKey 占位（@NotBlank 必填）
                            signature = ptx.getPrivyTransactionId();
                        }
                        boolean done = tradeCoreCallbackService.callbackRecordStatusFailed(syncId, signature, errorMsg);
                        if (done) {
                            ptx.setStatus(PrivyTransactionStatus.FAILED);
                            ptx.setFailReason(errorMsg);
                            ptx.setUpdatedAt(System.currentTimeMillis());
                            privyTransactionService.updateById(ptx);
                            log.error("【出金最终失败，已回调 trade-core 退款】syncId={}, requestId={}, status={}, txKey={}, 回调signature(MUSD退回hash)={}",
                                    syncId, ptx.getRequestId(), chainStatus, ptx.getPrivyTransactionId(), signature);
                        } else {
                            log.warn("出金失败回调 trade-core 未成功(可重试)，下一轮重试: syncId={}, requestId={}, status={}",
                                    syncId, ptx.getRequestId(), chainStatus);
                        }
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
     * MUSD 退回尝试结果（出金最终失败 → 给用户重新入金的那笔发放）。
     *   waiting=true          → 退回已提交但最终链上 hash 未回填（或暂时性失败），本轮不回调，下轮重试；
     *   waiting=false, txHash → 退回完成，回调 trade-core 时 signature/musd_tx_hash 用它；
     *   waiting=false, null   → 不可退（如 Step1 无回收记录），调用方退化用旧占位回调。
     */
    private static final class MusdRefundAttempt {
        final boolean waiting;
        final String txHash;
        private MusdRefundAttempt(boolean waiting, String txHash) { this.waiting = waiting; this.txHash = txHash; }
        static MusdRefundAttempt waitNextRound() { return new MusdRefundAttempt(true, null); }
        static MusdRefundAttempt ready(String txHash) { return new MusdRefundAttempt(false, txHash); }
        static MusdRefundAttempt notRefundable() { return new MusdRefundAttempt(false, null); }
    }

    /**
     * 触发/查询 Worker 的 MUSD 退回（POST /api/v1/withdraw/refund-musd，全幂等）。
     * 提交后 Safeheron 异步确认，data.txHash 由 webhook 回填——拿不到就 waiting，
     * 调用方下轮（5s/重试节奏）再来，直到用退回最终 hash 回调 trade-core。
     *
     * @param allowUnsubmitted 仅提交 Safeheron 前持续失败已放弃的 poison 链路传 true
     */
    private MusdRefundAttempt attemptMusdRefund(String requestId, boolean allowUnsubmitted) {
        try {
            com.alibaba.fastjson.JSONObject resp = cfWorkersApiService.refundWithdrawMusd(requestId, allowUnsubmitted);
            com.alibaba.fastjson.JSONObject data = resp != null ? resp.getJSONObject("data") : null;
            if (data == null) {
                return MusdRefundAttempt.waitNextRound();  // 传输/服务异常 → 下轮再试
            }
            if (data.getBooleanValue("refunded")) {
                String txHash = data.getString("txHash");
                if (txHash != null && !txHash.isEmpty()) {
                    log.info("【出金失败 MUSD 退回完成】requestId={}, 退回txHash={}, amountMicro={}, toAddress={}",
                            requestId, txHash, data.getString("amountMicro"), data.getString("toAddress"));
                    return MusdRefundAttempt.ready(txHash);
                }
                log.info("出金失败 MUSD 退回已提交，等待 Safeheron 回填最终 hash: requestId={}, txKey={}",
                        requestId, data.getString("txKey"));
                return MusdRefundAttempt.waitNextRound();
            }
            if (data.getBooleanValue("retryable")) {
                log.info("出金失败 MUSD 退回条件暂不满足(可重试): requestId={}, reason={}", requestId, data.getString("reason"));
                return MusdRefundAttempt.waitNextRound();
            }
            log.warn("出金失败 MUSD 不可退回（回调将退化用回收hash/占位）: requestId={}, reason={}",
                    requestId, data.getString("reason"));
            return MusdRefundAttempt.notRefundable();
        } catch (Exception e) {
            log.warn("出金失败 MUSD 退回请求异常，下轮重试: requestId={}", requestId, e);
            return MusdRefundAttempt.waitNextRound();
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

    // trade_solana_sync 实际只有 10/30/40 三个状态（新流程无任何地方置 status=20 中间态，见下）：
    //   10 态无论有无 error 都会被主调度器自然重试（getPendingRecords 只看 status），无需重置；
    //   30/40 是终态（40 已退款闭环，重置会二次执行）。
    // 删除后本服务对 trade_solana_sync 仅剩 SELECT，无需 UPDATE 权限。
    //
    // 新流程无任何地方置 status=20，且 Safeheron 异步确认可能 >30 分钟，超时重发会有双花风险；
    // 结算终态由 pollSafeheronSettlementAndCallback 依据 Safeheron 状态驱动。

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
}
