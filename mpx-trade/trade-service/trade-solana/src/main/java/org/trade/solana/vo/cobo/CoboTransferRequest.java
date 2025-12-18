package org.trade.solana.vo.cobo;

import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonProperty;
import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;
import java.math.BigInteger;

/**
 * 转账请求（用于消费/退款）
 */
@Data
public class CoboTransferRequest implements Serializable {

    private static final long serialVersionUID = 1L;

    /**
     * USDC 小数位数
     */
    private static final int USDC_DECIMALS = 6;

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
     * 转账金额（原始值，不参与序列化）
     */
    @JsonIgnore
    private BigDecimal amount;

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
     * 获取最小单位的金额（用于 JSON 序列化）
     * USDC 有 6 位小数，1 USDC = 1000000 最小单位
     */
    @JsonProperty("amount")
    public String getAmountInSmallestUnit() {
        if (amount == null) {
            return "0";
        }
        // 将 BigDecimal 转换为最小单位的整数字符串
        BigDecimal multiplier = BigDecimal.TEN.pow(USDC_DECIMALS);
        BigInteger smallestUnit = amount.multiply(multiplier).toBigInteger();
        return smallestUnit.toString();
    }
}
