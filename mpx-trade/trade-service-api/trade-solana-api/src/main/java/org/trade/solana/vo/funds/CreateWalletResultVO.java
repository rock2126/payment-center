package org.trade.solana.vo.funds;

import lombok.Data;

import java.io.Serializable;

/**
 * 创建钱包响应 VO
 */
@Data
public class CreateWalletResultVO implements Serializable {

    private static final long serialVersionUID = 1L;

    /**
     * 是否成功
     */
    private Boolean success;

    /**
     * 钱包地址
     */
    private String address;

    /**
     * 错误信息
     */
    private String errorMsg;

    public static CreateWalletResultVO success(String address) {
        CreateWalletResultVO result = new CreateWalletResultVO();
        result.setSuccess(true);
        result.setAddress(address);
        return result;
    }

    public static CreateWalletResultVO fail(String errorMsg) {
        CreateWalletResultVO result = new CreateWalletResultVO();
        result.setSuccess(false);
        result.setErrorMsg(errorMsg);
        return result;
    }
}
