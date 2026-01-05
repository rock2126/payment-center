package org.trade.solana.listener;

import lombok.Data;

/**
 * 操作结果，包含成功/失败状态、privyTransactionId 和错误信息
 */
@Data
public class OperationResult {
    private boolean success;
    private String privyTransactionId;
    private String errorMsg;

    public static OperationResult success(String privyTransactionId) {
        OperationResult result = new OperationResult();
        result.setSuccess(true);
        result.setPrivyTransactionId(privyTransactionId);
        return result;
    }

    public static OperationResult fail(String errorMsg) {
        OperationResult result = new OperationResult();
        result.setSuccess(false);
        result.setErrorMsg(errorMsg);
        return result;
    }
}
