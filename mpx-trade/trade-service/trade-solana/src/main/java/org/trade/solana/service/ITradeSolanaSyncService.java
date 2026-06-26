package org.trade.solana.service;

import com.baomidou.mybatisplus.extension.service.IService;
import org.trade.solana.entity.TradeSolanaSyncEntity;
import org.trade.solana.enums.TradeSyncStatus;

import java.math.BigDecimal;
import java.util.List;

/**
 * trade_solana_sync 表服务接口
 * 
 * 提供对新上链同步表的操作
 */
public interface ITradeSolanaSyncService extends IService<TradeSolanaSyncEntity> {

    /**
     * 查询待上链的记录（status = 10 初始化创建）
     * @param limit 最大数量
     * @return 待上链记录列表
     */
    List<TradeSolanaSyncEntity> getPendingRecords(int limit);

    /**
     * 查询等待确认的记录（status = 20 等待确认）
     * @return 等待确认的记录列表
     */
    List<TradeSolanaSyncEntity> getWaitingConfirmRecords();

    /**
     * 更新上链状态（提交后更新为等待确认）
     * @param id 记录ID
     * @param signature 交易签名
     * @param status 新状态
     * @return 是否更新成功
     */
    boolean updateStatus(Long id, String signature, TradeSyncStatus status);

    /**
     * 更新上链成功状态
     * @param id 记录ID
     * @param signature 交易签名
     * @param fee Gas费
     * @param slot 区块高度
     * @return 是否更新成功
     */
    boolean updateSuccess(Long id, String signature, BigDecimal fee, Long slot);

    /**
     * 更新上链失败状态
     * @param id 记录ID
     * @param error 错误信息
     * @param isWithdrawRefund 是否为出金失败退款
     * @return 是否更新成功
     */
    boolean updateFailed(Long id, String error, boolean isWithdrawRefund);

    /**
     * 查询已置成功(status=30)但 signature 仍为 Safeheron 内部 txKey（尚未回填真实链上 txHash）的出金记录。
     *
     * Safeheron 多链出金由 trade-core 在"已提交"回调时直接置 status=30 并存 txKey，
     * confirmedTransaction 只扫 status=20，永远扫不到这些记录，导致 signature 一直停留在 txKey。
     * 本方法供独立回填任务扫描使用。
     *
     * @param limit 最大数量
     * @return 待回填真实 txHash 的出金记录列表
     */
    List<TradeSolanaSyncEntity> getWithdrawRecordsNeedingTxHash(int limit);

    /**
     * 仅回填 signature（保持 status/fee/slot 不变），用于 Safeheron 出金真实 txHash 回填。
     * @param id 记录ID
     * @param signature 真实链上 txHash
     * @return 是否更新成功
     */
    boolean backfillSignature(Long id, String signature);

    /**
     * 检查同账户是否有未完成的先序记录
     * @param tradeAccountId 交易账户ID
     * @param currentId 当前记录ID
     * @return true-有未完成的先序记录，需等待
     */
    boolean hasPendingPriorRecords(Long tradeAccountId, Long currentId);

    /**
     * 更新成交记录表的 signature
     * @param tradeRecordId 成交记录ID
     * @param signature 交易签名
     */
    void updateTradeRecordSignatureById(Long tradeRecordId, String signature);

    /**
     * 更新持仓单表的 signature
     * @param bagOrderId 持仓单ID
     * @param signature 交易签名
     */
    void updateBagOrderSignatureById(Long bagOrderId, String signature);

    /**
     * 更新资金变更记录表的 signature
     * @param moneyRecordId 资金记录ID
     * @param signature 交易签名
     */
    void updateMoneyRecordSignatureById(Long moneyRecordId, String signature);

    /**
     * 更新份额变更记录表的 signature
     * @param sharesRecordId 份额记录ID
     * @param signature 交易签名
     */
    void updateSharesRecordSignatureById(Long sharesRecordId, String signature);
}
