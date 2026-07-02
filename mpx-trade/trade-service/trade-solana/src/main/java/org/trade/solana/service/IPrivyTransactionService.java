package org.trade.solana.service;

import com.baomidou.mybatisplus.extension.service.IService;
import org.trade.solana.entity.PrivyTransactionEntity;

import java.util.List;

/**
 * Privy 交易记录服务接口
 */
public interface IPrivyTransactionService extends IService<PrivyTransactionEntity> {

    // ==================== 充值相关 ====================

    /**
     * 获取所有活跃的钱包地址（用于轮询充值）
     */
    List<String> getActiveWalletAddresses();

    /**
     * 将新钱包地址加入缓存（创建钱包成功后调用）
     */
    void addWalletToCache(String walletAddress);

    /**
     * 获取上次充值轮询时间
     */
    Long getLastDepositPollTime();

    /**
     * 更新充值轮询时间
     */
    void updateLastDepositPollTime(Long timestamp);

    /**
     * 检查充值是否已处理
     */
    boolean isDepositProcessed(String privyTransactionId);

    /**
     * 保存充值记录
     */
    boolean saveDeposit(PrivyTransactionEntity entity);

    /**
     * 通知充值成功
     * @param entity 充值实体
     * @param tradeAccountId 交易账户ID
     */
    void notifyDepositSuccess(PrivyTransactionEntity entity, String tradeAccountId);

    // ==================== 交易状态相关 ====================

    /**
     * 获取所有待确认的交易
     */
    List<PrivyTransactionEntity> getPendingTransactions();

    /**
     * 通知交易成功
     */
    void notifyTransactionSuccess(PrivyTransactionEntity entity);

    /**
     * 通知交易失败
     */
    void notifyTransactionFailed(PrivyTransactionEntity entity);

    // ==================== 重试相关 ====================

    /**
     * 获取需要重试的交易
     */
    List<PrivyTransactionEntity> getRetryTransactions();

    /**
     * 查询尚未到终态、待 Safeheron 确认的出金交易（type=WITHDRAW，status 非 SUCCESS/FAILED，且已有 Safeheron txKey）。
     *
     * 新出金流程：提交时不回调 trade-core（不发 txKey），出金记录以 privy_transaction 为准；
     * 由 pollSafeheronWithdrawAndCallback 查 Safeheron /withdraw/status，成功后用真实 txHash 回调 trade-core，
     * 并把本记录置 SUCCESS（终态）停止轮询。不设时间窗（出金可能挂人工审核 >24h），历史旧记录由
     * "回调被拒已完成 → 自愈置 SUCCESS"一轮清理，不会持续刷屏。
     *
     * @param limit 最大数量
     * @return 待确认的出金交易列表
     */
    List<PrivyTransactionEntity> getPendingWithdrawals(int limit);

    /**
     * 待确认的结算类交易：成交盈利/退款(changeType=4)、返佣赠金(6)。
     * 这些经 Safeheron 平台钱包签名，privy_transaction_id 是 Safeheron txKey（非 Solana 签名），
     * 由 pollSafeheronSettlementAndCallback 查通用状态接口拿真实 txHash 后再 RPC 确认、回调 trade-core。
     * 不含 changeType=3(消费/亏损) 与 5(划转)——两者由用户 Privy 钱包签名（真实签名），仍走原提交即回调路径。
     *
     * @param limit 最大数量
     * @return 待确认的结算交易列表
     */
    List<PrivyTransactionEntity> getPendingSettlements(int limit);

    /**
     * 重试交易
     */
    boolean retryTransaction(PrivyTransactionEntity entity);

    // ==================== 业务操作 ====================

    /**
     * 根据 requestId 查询交易
     */
    PrivyTransactionEntity getByRequestId(String requestId);

    /**
     * 根据 privyTransactionId 查询交易
     */
    PrivyTransactionEntity getByCoboTransactionId(String privyTransactionId);

    /**
     * 创建提现交易记录
     */
    PrivyTransactionEntity createWithdrawTransaction(Long syncSolanaId, Long tradeAccountId, String fromAddress, 
        String toAddress, java.math.BigDecimal amount, String requestId, String memo);

    /**
     * 创建转账交易记录（消费/退款）
     */
    PrivyTransactionEntity createTransferTransaction(Long syncSolanaId, Long tradeAccountId, String fromAddress,
        String toAddress, java.math.BigDecimal amount, Integer changeType, String requestId, String memo);

    // ==================== 上链结果记录相关 ====================

    /**
     * 创建 Memo 上链交易记录（上链提交成功后调用）
     * @param syncSolanaId 关联的 trade_sync_solana.id
     * @param tradeAccountId 交易账户ID
     * @param signature Solana 交易签名
     * @param fromAddress 发送地址
     * @param memo Memo 内容
     * @param correlation 关联信息
     * @return 创建的实体
     */
    PrivyTransactionEntity createMemoTransaction(Long syncSolanaId, Long tradeAccountId, String signature,
        String fromAddress, String memo, String correlation);

    /**
     * 更新交易确认结果（链上确认成功后调用）
     * @param signature 交易签名
     * @param slot 区块 slot
     * @param fee 手续费
     * @return 是否更新成功
     */
    boolean confirmTransactionSuccess(String signature, Long slot, java.math.BigDecimal fee);

    /**
     * 更新交易失败结果（链上确认失败后调用）
     * @param signature 交易签名
     * @param failReason 失败原因
     * @return 是否更新成功
     */
    boolean confirmTransactionFailed(String signature, String failReason);

    /**
     * 根据 signature 查询交易
     */
    PrivyTransactionEntity getBySignature(String signature);

    /**
     * 根据 syncSolanaId 查询交易
     */
    PrivyTransactionEntity getBySyncSolanaId(Long syncSolanaId);
}
