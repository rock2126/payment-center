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
     * 分页查询待上链的记录（status = 10 初始化创建，每账户仅取 MIN(id) 队头）。
     * 供调度器整页被冷却/阻塞跳过时翻页续取，防止有毒账户占满配额饿死后续账户。
     * @param offset 偏移量
     * @param limit  最大数量
     * @return 待上链记录列表
     */
    List<TradeSolanaSyncEntity> getPendingRecords(int offset, int limit);

    // 注：getWaitingConfirmRecords / updateStatus / updateSuccess / updateFailed（status=20 等待确认那套）
    // 已随 confirmedTransaction 轮询一并废弃删除；结算终态改由 pollSafeheronSettlementAndCallback 驱动。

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
