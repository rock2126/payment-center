package org.trade.solana.vo.cobo;

import lombok.Data;

import java.io.Serializable;

/**
 * 转账响应
 */
@Data
public class CoboTransferResponse implements Serializable {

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
     * 请求ID（用于后续查询状态）
     */
    private String requestId;

    /**
     * Cobo 交易ID
     */
    private String coboTransactionId;

    /**
     * 交易状态
     */
    private String status;
}
