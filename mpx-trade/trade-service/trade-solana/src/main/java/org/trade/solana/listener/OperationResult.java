package org.trade.solana.listener;

import lombok.Data;

/**
 * 操作结果，包含成功/失败状态、coboTransactionId 和错误信息
 */
@Data
public class OperationResult {
    private boolean success;
    private String coboTransactionId;
    private String errorMsg;

    public static OperationResult success(String coboTransactionId) {
        OperationResult result = new OperationResult();
        result.setSuccess(true);
        result.setCoboTransactionId(coboTransactionId);
        return result;
    }

    public static OperationResult fail(String errorMsg) {
        OperationResult result = new OperationResult();
        result.setSuccess(false);
        result.setErrorMsg(errorMsg);
        return result;
    }
}
