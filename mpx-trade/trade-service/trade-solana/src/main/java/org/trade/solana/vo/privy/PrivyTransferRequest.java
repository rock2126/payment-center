package org.trade.solana.vo.privy;

import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;

/**
 * 转账请求（用于消费/退款）
 * 金额统一使用最小单位：1 USDC = 1000000
 */
@Data
public class PrivyTransferRequest implements Serializable {

    private static final long serialVersionUID = 1L;

    /**
     * 交易账户ID
     */
    private Long tradeAccountId;

    /**
     * 源钱包地址
     */
    private String fromAddress;

    /**
     * 目标地址
     */
    private String toAddress;

    /**
     * 转账金额（最小单位，1 USDC = 1000000）
     */
    private String amount;

    /**
     * 代币类型，格式: chainId_token，如 SOL_USDC
     */
    private String token = "SOL_USDC";

    /**
     * 业务请求ID（用于幂等）
     */
    private String requestId;

    /**
     * 变更类型：3-消费，4-退款，5-划转，6-返佣/赠金
     */
    private Integer changeType;

    /**
     * 业务子类型：commission(返佣) / gift(赠金) / fiat_deposit(法币入金) /
     * fiat_withdrawal(法币出金) / adjustment(资金调账)。
     * adjustment 按 changeType 决定方向，但收付平台钱包始终为 MUSD_MANAGER。
     */
    private String bizType;

    /**
     * 备注
     */
    private String memo;

    /**
     * 设置金额（USDC decimal 字符串，如 "0.01"）
     * 后端自行做 decimal → microunit 转换
     */
    public void setAmount(BigDecimal amountDecimal) {
        if (amountDecimal == null) {
            this.amount = "0";
        } else {
            this.amount = amountDecimal.abs().toPlainString();
        }
    }
}
