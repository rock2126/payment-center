package org.trade.solana.vo.cobo;

import com.fasterxml.jackson.annotation.JsonProperty;
import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;

/**
 * 转账请求（用于消费/退款）
 */
@Data
public class CoboTransferRequest implements Serializable {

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
     * 转账金额 - 序列化为字符串，Cobo API 要求 amount 为 string 类型
     */
    @JsonSerialize(using = ToStringSerializer.class)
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
}
