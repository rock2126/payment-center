package org.trade.solana.vo.privy;

import lombok.Data;

import java.io.Serializable;

/**
 * 转账响应
 */
@Data
public class PrivyTransferResponse implements Serializable {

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
     * 链上交易哈希（backend /api/v1/transfer 直接返回顶层字段）
     */
    private String txHash;

    /**
     * 响应数据（兼容旧版嵌套结构）
     */
    private TransferData data;

    /**
     * 获取 Privy 交易ID（优先取顶层 txHash，兜底取 data.privyTransactionId）
     */
    public String getPrivyTransactionId() {
        if (txHash != null && !txHash.isEmpty()) {
            return txHash;
        }
        return data != null ? data.getPrivyTransactionId() : null;
    }

    /**
     * 获取请求ID（兼容嵌套结构）
     */
    public String getRequestId() {
        return data != null ? data.getRequestId() : null;
    }

    /**
     * 获取交易状态（兼容嵌套结构）
     */
    public String getStatus() {
        return data != null ? data.getStatus() : null;
    }

    @Data
    public static class TransferData implements Serializable {
        private static final long serialVersionUID = 1L;
        
        /**
         * 请求ID
         */
        private String requestId;

        /**
         * Privy 交易ID
         */
        private String privyTransactionId;

        /**
         * 交易状态
         */
        private String status;

        /**
         * 消息
         */
        private String message;
    }
}
