package org.trade.solana.vo.privy;

import com.alibaba.fastjson.annotation.JSONField;
import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;

/**
 * 交易状态查询响应
 */
@Data
public class PrivyTransactionStatusResponse implements Serializable {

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
     * 响应数据
     */
    private TransactionData data;

    /**
     * 内部类：交易数据
     */
    @Data
    public static class TransactionData implements Serializable {
        private static final long serialVersionUID = 1L;

        /**
         * 请求ID
         */
        @JSONField(name = "request_id")
        private String requestId;

        /**
         * Privy 交易ID
         */
        @JSONField(name = "transaction_id")
        private String transactionId;

        /**
         * 交易状态
         * Completed - 成功
         * Failed - 失败
         * PendingSignature - 等待签名
         */
        private String status;

        /**
         * 链上交易哈希
         */
        @JSONField(name = "transaction_hash")
        private String txHash;

        /**
         * 手续费信息
         */
        private FeeInfo fee;

        /**
         * 创建时间
         */
        @JSONField(name = "created_timestamp")
        private Long createdTimestamp;

        /**
         * 更新时间
         */
        @JSONField(name = "updated_timestamp")
        private Long updatedTimestamp;
    }

    /**
     * 手续费信息
     */
    @Data
    public static class FeeInfo implements Serializable {
        private static final long serialVersionUID = 1L;

        @JSONField(name = "fee_used")
        private String feeUsed;

        @JSONField(name = "estimated_fee_used")
        private String estimatedFeeUsed;
    }

    // ==================== 便捷方法 ====================

    /**
     * 获取交易状态
     */
    public String getStatus() {
        return data != null ? data.getStatus() : null;
    }

    /**
     * 获取交易哈希
     */
    public String getTxHash() {
        return data != null ? data.getTxHash() : null;
    }

    /**
     * 获取手续费
     */
    public BigDecimal getFee() {
        if (data != null && data.getFee() != null && data.getFee().getFeeUsed() != null) {
            try {
                return new BigDecimal(data.getFee().getFeeUsed());
            } catch (NumberFormatException e) {
                return null;
            }
        }
        return null;
    }

    /**
     * 获取更新时间
     */
    public Long getUpdatedAt() {
        return data != null ? data.getUpdatedTimestamp() : null;
    }

    /**
     * 获取确认数（API 不返回此字段，返回 null）
     */
    public Integer getConfirmations() {
        return null;
    }

    /**
     * 获取失败原因（API 不返回此字段，返回 null）
     */
    public String getFailReason() {
        return null;
    }
}
