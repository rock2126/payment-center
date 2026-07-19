package org.trade.solana.service;

import org.trade.solana.vo.privy.*;

import java.util.List;

/**
 * Cloudflare Workers Backend API 服务接口
 * 用于调用 Privy 钱包相关的 backend API
 */
public interface ICfWorkersApiService {

    // ==================== Solana Memo 上链 ====================

    /**
     * 发送 Solana Memo 交易
     * Java 侧只传递 tradeAccountId + memo 内容
     * backend 负责：查找钱包 → 构造 Memo 指令 → Privy 签名 → 发送到 Solana
     * 
     * @param request 包含 tradeAccountId 和 memo 内容
     * @return 包含 signature 的响应
     */
    SolanaMemoResponse sendMemoTransaction(SolanaMemoRequest request);

    // ==================== 钱包管理 ====================

    /**
     * 创建钱包地址
     * @param request 创建钱包请求
     * @return 创建结果，包含钱包地址
     */
    PrivyWalletCreateResponse createWallet(PrivyWalletCreateRequest request);

    /**
     * 查询钱包余额
     * @param address 钱包地址
     * @return 余额信息
     */
    PrivyBalanceResponse getBalance(String address);

    // ==================== 交易操作 ====================

    /**
     * 发起提现
     * @param request 提现请求
     * @return 提现结果，包含 requestId
     */
    PrivyWithdrawResponse withdraw(PrivyWithdrawRequest request);

    /**
     * 发起转账（消费/退款）
     * @param request 转账请求
     * @return 转账结果，包含 requestId
     */
    PrivyTransferResponse transfer(PrivyTransferRequest request);

    // ==================== 状态查询（轮询用） ====================

    /**
     * 查询单笔交易状态
     * @param requestId 请求ID
     * @return 交易状态
     */
    PrivyTransactionStatusResponse getTransactionStatus(String requestId);

    /**
     * 查询 Safeheron 出金状态（GET /api/v1/withdraw/status?requestId=xxx）
     * 当 privyTransactionId 是 Safeheron 内部 key（非 Solana 88位签名）时使用，
     * 拿到 txHash 后可进行正常 Solana RPC 确认。
     *
     * @param requestId 出金业务请求 ID（与发起提现时的 requestId 一致）
     * @return 出金状态，data.txHash 在 Safeheron 完成并广播后由 webhook 回填
     */
    PrivyWithdrawStatusResponse getWithdrawStatus(String requestId);

    /**
     * 通用 Safeheron 交易状态查询（GET /api/v1/transaction/status）。
     * 不限于出金：成交(4)/返佣赠金(6)/划转(5) 结算的 Safeheron 交易均可用它按
     * requestId（跨 txKey 前缀）或 safeheronTxId 拿真实链上 txHash + status。
     *
     * @param requestId     业务请求 ID（与发起时的 requestId 一致，可为 null）
     * @param safeheronTxId Safeheron 内部 txId（即 privyTransactionId，优先精确匹配，可为 null）
     * @return 交易状态，data.txHash 在 Safeheron 完成并广播后由 webhook 回填
     */
    PrivyWithdrawStatusResponse getSafeheronTxStatus(String requestId, String safeheronTxId);

    /**
     * 出金最终失败后触发 MUSD 退回（POST /api/v1/withdraw/refund-musd）。
     * Worker 将 Step1 回收进管理钱包的 MUSD 原路退回用户（等价一笔入金发放），
     * 转账 note 携带原单号 + 回收 txHash。Worker 侧全幂等（musd-refund:{requestId}），
     * 重复调用安全；退回提交后 data.txHash 由 Safeheron webhook 回填，轮询本方法
     * 直到非空即拿到退回最终链上 hash（回调 trade-core 的 musd_tx_hash 用它）。
     *
     * @param requestId        出金业务请求 ID
     * @param allowUnsubmitted 仅「提交 Safeheron 前持续失败、已放弃」的 poison 链路传 true，
     *                         放行从未建成单的退回；Worker /withdraw 已退回闸门防其后双花
     * @return Worker 原始响应 JSON（ok/data.refunded/data.txHash/data.retryable/data.reason...)，传输异常返回 null
     */
    com.alibaba.fastjson.JSONObject refundWithdrawMusd(String requestId, boolean allowUnsubmitted);

    /**
     * 查询所有待处理的充值记录
     * @param addresses 钱包地址列表
     * @param since 开始时间戳（毫秒）
     * @return 充值记录列表
     */
    PrivyDepositsResponse getPendingDeposits(List<String> addresses, Long since);

    /**
     * 获取待处理充值（带分页）
     * @param addresses 钱包地址列表
     * @param since 开始时间戳（毫秒）
     * @param limit 每页数量
     * @return 充值记录列表
     */
    PrivyDepositsResponse getPendingDeposits(List<String> addresses, Long since, Integer limit);

    /**
     * 查询已确认待通知的 MUSD 到账（供充值回调 trade-core）。
     * 返回的 deposit.address = 用户 MUSD 钱包地址、txHash = MUSD 发放 tx。
     * @param limit 每页数量
     */
    PrivyDepositsResponse getPendingMusdDeposits(Integer limit);

    /**
     * 标记 MUSD 到账已通知 trade-core（回调成功后调用，防重复回调）。
     * @param depositTxHash 关联入金 tx（musd_deposit.deposit_tx_hash）
     * @return 是否成功
     */
    boolean markMusdDepositNotified(String depositTxHash);

    // ==================== 交易记录查询 ====================

    /**
     * 查询交易记录
     * @param address 钱包地址
     * @param page 页码
     * @param size 每页数量
     * @return 交易记录列表
     */
    PrivyTransactionsResponse getTransactions(String address, Integer page, Integer size);

    // ==================== 钱包地址查询 ====================

    /**
     * 获取所有钱包地址（用于充值轮询）
     * @return 钱包地址列表
     */
    PrivyAddressesResponse getAllAddresses();

    // ==================== 高频任务触发（管理接口） ====================

    /**
     * 触发 backend 每分钟 cron 的任务集合（入金检测/任务重试/Safeheron 出金轮询/
     * MUSD 到账确认/策略驱动归集），供本服务按更高频率（如每 10 秒）主动调用，
     * 不受 Cloudflare Cron Triggers 1 分钟下限约束。backend 侧原生 cron 仍按 1 分钟
     * 兜底运行，两边幂等，互不冲突。
     *
     * @return 是否触发成功（HTTP 200 + success=true）
     */
    boolean triggerFastTasks();
}
