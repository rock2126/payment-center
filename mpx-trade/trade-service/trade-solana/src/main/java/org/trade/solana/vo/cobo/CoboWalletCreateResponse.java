package org.trade.solana.vo.cobo;

import lombok.Data;

import java.io.Serializable;

/**
 * 创建钱包响应
 */
@Data
public class CoboWalletCreateResponse implements Serializable {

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
     * 钱包地址
     */
    private String address;

    /**
     * 交易账户ID
     */
    private Long tradeAccountId;

    /**
     * Cobo 钱包ID
     */
    private String walletId;
}
