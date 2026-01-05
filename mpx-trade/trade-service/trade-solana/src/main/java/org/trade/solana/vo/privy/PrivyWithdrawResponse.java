package org.trade.solana.vo.privy;

import lombok.Data;

import java.io.Serializable;

/**
 * 提现响应
 */
@Data
public class PrivyWithdrawResponse implements Serializable {

    private static final long serialVersionUID = 1L;

    /**
     * 是否成功
     */
    private Boolean success;

    /**
     * 响应码
     */
    private Integer code;

    /**
     * 响应消息
     */
    private String msg;

    /**
     * 错误信息
     */
    private String error;

    /**
     * 响应数据
     */
    private WithdrawData data;

    /**
     * 获取 Privy 交易ID（兼容嵌套结构）
     */
    public String getPrivyTransactionId() {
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
    public static class WithdrawData implements Serializable {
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
