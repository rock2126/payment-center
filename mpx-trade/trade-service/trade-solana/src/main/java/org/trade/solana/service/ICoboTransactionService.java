package org.trade.solana.service;

import com.baomidou.mybatisplus.extension.service.IService;
import org.trade.solana.entity.CoboTransactionEntity;

import java.util.List;

/**
 * Cobo 交易记录服务接口
 */
public interface ICoboTransactionService extends IService<CoboTransactionEntity> {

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
    boolean isDepositProcessed(String coboTransactionId);

    /**
     * 保存充值记录
     */
    boolean saveDeposit(CoboTransactionEntity entity);

    /**
     * 通知充值成功
     * @param entity 充值实体
     * @param tradeAccountId 交易账户ID
     */
    void notifyDepositSuccess(CoboTransactionEntity entity, String tradeAccountId);

    // ==================== 交易状态相关 ====================

    /**
     * 获取所有待确认的交易
     */
    List<CoboTransactionEntity> getPendingTransactions();

    /**
     * 通知交易成功
     */
    void notifyTransactionSuccess(CoboTransactionEntity entity);

    /**
     * 通知交易失败
     */
    void notifyTransactionFailed(CoboTransactionEntity entity);

    // ==================== 重试相关 ====================

    /**
     * 获取需要重试的交易
     */
    List<CoboTransactionEntity> getRetryTransactions();

    /**
     * 重试交易
     */
    boolean retryTransaction(CoboTransactionEntity entity);

    // ==================== 业务操作 ====================

    /**
     * 根据 requestId 查询交易
     */
    CoboTransactionEntity getByRequestId(String requestId);

    /**
     * 根据 coboTransactionId 查询交易
     */
    CoboTransactionEntity getByCoboTransactionId(String coboTransactionId);

    /**
     * 创建提现交易记录
     */
    CoboTransactionEntity createWithdrawTransaction(Long syncSolanaId, Long tradeAccountId, String fromAddress, 
        String toAddress, java.math.BigDecimal amount, String requestId, String memo);

    /**
     * 创建转账交易记录（消费/退款）
     */
    CoboTransactionEntity createTransferTransaction(Long syncSolanaId, Long tradeAccountId, String fromAddress,
        String toAddress, java.math.BigDecimal amount, Integer changeType, String requestId, String memo);
}
