package org.trade.solana.service;

import org.trade.solana.entity.TradeSolanaSyncEntity;

import java.math.BigDecimal;

/**
 * 交易系统回调服务接口
 * 
 * 用于在上链完成后回调交易系统
 */
public interface ITradeCoreCallbackService {

    /**
     * 回调上链记录状态（成功）
     * 
     * @param solanaSyncId 上链同步记录ID
     * @param signature 交易签名
     * @param fee Gas费
     * @param slot 区块高度
     * @return 是否回调成功
     */
    boolean callbackRecordStatusSuccess(Long solanaSyncId, String signature, BigDecimal fee, Long slot);

    /**
     * 回调上链记录状态（失败）
     * 用于出金失败时通知交易系统退回金额
     * 
     * @param solanaSyncId 上链同步记录ID
     * @param signature 交易签名
     * @param error 错误信息
     * @return 是否回调成功
     */
    boolean callbackRecordStatusFailed(Long solanaSyncId, String signature, String error);

    /**
     * 回调钱包充值
     * 
     * @param tradeAccountId 交易账户ID
     * @param address 钱包地址
     * @param amount 充值金额
     * @param signature 交易签名
     * @param fee Gas费
     * @param slot 区块高度
     * @return 是否回调成功
     */
    boolean callbackWalletRecharge(Long tradeAccountId, String address, BigDecimal amount, 
                                   String signature, BigDecimal fee, Long slot);
}
