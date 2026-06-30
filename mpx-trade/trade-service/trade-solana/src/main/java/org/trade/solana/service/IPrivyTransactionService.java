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
     * 查询近期已提交（SUBMITTED）但尚未回调 trade-core 的出金交易。
     *
     * 新出金流程：提交时不回调 trade-core（不发 txKey），记录留在 SUBMITTED；
     * 由轮询任务查 Safeheron 最终状态，成功后才用真实 txHash 回调 trade-core 完成。
     * sinceMillis 时间窗用于排除历史（旧流程已完成）记录，避免对已完成记录重复回调刷屏。
     *
     * @param limit       最大数量
     * @param sinceMillis 仅取 created_at 大于此时间戳（epoch ms）的记录
     * @return 待轮询确认的出金交易列表
     */
    List<PrivyTransactionEntity> getSubmittedWithdrawals(int limit, long sinceMillis);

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
