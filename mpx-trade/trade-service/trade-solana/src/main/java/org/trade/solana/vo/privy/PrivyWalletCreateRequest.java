package org.trade.solana.vo.privy;

import lombok.Data;

import java.io.Serializable;

/**
 * 创建钱包请求
 */
@Data
public class PrivyWalletCreateRequest implements Serializable {

    private static final long serialVersionUID = 1L;

    /**
     * 用户交易账户ID
     */
    private Long tradeAccountId;

    /**
     * 用户标识（可选，用于 Cobo 内部关联）
     */
    private String userId;

    /**
     * 钱包名称（如 wallet_171274779）
     */
    private String walletName;

    /**
     * 链类型，默认 Solana
     */
    private String chain = "SOL";

    /**
     * 代币类型，默认 USDC
     */
    private String token = "USDC";
}
