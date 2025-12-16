package org.trade.solana.vo.cobo;

import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;

/**
 * 交易状态查询响应
 */
@Data
public class CoboTransactionStatusResponse implements Serializable {

    private static final long serialVersionUID = 1L;

    /**
     * 是否成功
     */
    private Boolean success;

    /**
     * 错误信息
     */
    private String error;

    /**
     * 请求ID
     */
    private String requestId;

    /**
     * Cobo 交易ID
     */
    private String coboTransactionId;

    /**
     * 交易状态
     * PENDING - 处理中
     * SUBMITTED - 已提交
     * CONFIRMING - 确认中
     * SUCCESS - 成功
     * FAILED - 失败
     */
    private String status;

    /**
     * 链上交易哈希
     */
    private String txHash;

    /**
     * 交易金额
     */
    private BigDecimal amount;

    /**
     * 手续费
     */
    private BigDecimal fee;

    /**
     * 确认数
     */
    private Integer confirmations;

    /**
     * 创建时间
     */
    private Long createdAt;

    /**
     * 更新时间
     */
    private Long updatedAt;

    /**
     * 失败原因
     */
    private String failReason;
}
