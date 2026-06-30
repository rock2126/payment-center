package org.trade.solana.vo.privy;

import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;

/**
 * 提现请求
 * 金额统一使用最小单位：1 USDC = 1000000
 */
@Data
public class PrivyWithdrawRequest implements Serializable {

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
     * 提现金额（最小单位，1 USDC = 1000000）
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
     * 备注
     */
    private String memo;

    /**
     * 币种Key（如 SOL_USDC / ETH_USDT / TRON_USDT），等同 token，供 Worker 区分链/币种
     */
    private String coinKey;

    /**
     * 链网络（Ethereum / Tron / Solana）
     */
    private String chainNetwork;

    /**
     * 币种合约地址
     */
    private String contractAddress;

    /**
     * 出金服务费（小数字符串）。Worker：回收 MUSD 按 amount，付 USDC 按 amount - serviceFee。
     */
    private String serviceFee;

    /**
     * 设置金额（BigDecimal → 小数字符串，backend 自动转最小单位）
     */
    public void setAmount(BigDecimal amountDecimal) {
        if (amountDecimal == null) {
            this.amount = "0";
        } else {
            // 直接用小数字符串，如 "0.1"，backend 会转换为最小单位
            this.amount = amountDecimal.stripTrailingZeros().toPlainString();
        }
    }

    /**
     * 设置服务费（BigDecimal → 小数字符串）
     */
    public void setServiceFee(BigDecimal feeDecimal) {
        this.serviceFee = feeDecimal == null ? "0" : feeDecimal.stripTrailingZeros().toPlainString();
    }
}
