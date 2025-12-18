package org.trade.solana.vo.funds;

import lombok.Data;

import java.io.Serializable;

/**
 * 创建钱包请求 VO
 */
@Data
public class CreateWalletVO implements Serializable {

    private static final long serialVersionUID = 1L;

    /**
     * 交易账户ID
     */
    private Long tradeAccountId;

    /**
     * 币种（默认 USDC）
     */
    private String currency;
}
