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
}
