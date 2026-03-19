package org.trade.solana.vo.funds;

import lombok.Data;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import java.io.Serializable;
import java.math.BigDecimal;

/**
 * 提现请求 VO（changeType=2）
 * trade-core → trade-solana
 */
@Data
public class WithdrawVO implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 上链同步记录ID */
    @NotNull(message = "solanaSyncId 不能为空")
    private Long solanaSyncId;

    /** 交易账户ID */
    @NotNull(message = "tradeAccountId 不能为空")
    private Long tradeAccountId;

    /** 源钱包地址（用户 Privy 钱包） */
    @NotBlank(message = "walletAddress 不能为空")
    private String walletAddress;

    /** 提现目标地址（外部地址） */
    @NotBlank(message = "toAddress 不能为空")
    private String toAddress;

    /** 提现金额（绝对值，最小单位，1 USDC = 1000000） */
    @NotNull(message = "amount 不能为空")
    private BigDecimal amount;

    /** 业务ID（用于幂等） */
    private String businessId;

    /** 备注 */
    private String remark;

    /** 是否SWAP（0-否, 1-是） */
    private Integer isSwap;

    /** SWAP到某链（如 ETH、BSC、TRON） */
    private String swapChain;

    /** SWAP到某链的Token（如 USDT、USDC） */
    private String swapChainToken;
}
