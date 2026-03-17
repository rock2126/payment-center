package org.trade.solana.vo.funds;

import lombok.Data;

import java.io.Serializable;

/**
 * 资金变更操作结果 VO（提现/消费/退款通用响应）
 */
@Data
public class FundsChangeResultVO implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 是否成功提交到 Privy */
    private Boolean success;

    /** Privy 交易ID（已提交但尚未上链） */
    private String privyTransactionId;

    /** 错误信息 */
    private String errorMsg;

    public static FundsChangeResultVO success(String privyTransactionId) {
        FundsChangeResultVO r = new FundsChangeResultVO();
        r.setSuccess(true);
        r.setPrivyTransactionId(privyTransactionId);
        return r;
    }

    public static FundsChangeResultVO fail(String errorMsg) {
        FundsChangeResultVO r = new FundsChangeResultVO();
        r.setSuccess(false);
        r.setErrorMsg(errorMsg);
        return r;
    }
}
