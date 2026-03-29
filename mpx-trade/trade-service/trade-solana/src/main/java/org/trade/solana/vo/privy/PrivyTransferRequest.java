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
     * 变更类型：3-消费，4-退款
     */
    private Integer changeType;

    /**
     * 备注
     */
    private String memo;

    /**
     * 设置金额（USDC decimal → 最小单位整数字符串，1 USDC = 1,000,000 最小单位）
     */
    public void setAmount(BigDecimal amountDecimal) {
        if (amountDecimal == null) {
            this.amount = "0";
        } else {
            // 传入为 USDC 小数（如 0.01），乘以 1,000,000 转为最小单位整数字符串（如 "10000"）
            this.amount = amountDecimal.multiply(java.math.BigDecimal.valueOf(1_000_000))
                .toBigInteger().toString();
        }
    }
}
