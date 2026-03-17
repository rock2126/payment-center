package org.trade.solana.vo.funds;

import lombok.Data;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import java.io.Serializable;
import java.math.BigDecimal;

/**
 * 资金转账请求 VO（changeType=3 消费 / changeType=4 退款）
 * trade-core → trade-solana
 *
 * changeType=3 消费：fromAddress=walletAddress，toAddress=协议金库（空则使用服务端配置）
 * changeType=4 退款：fromAddress=协议金库（服务端配置），toAddress=walletAddress
 */
@Data
public class FundsTransferVO implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 上链同步记录ID */
    @NotNull(message = "solanaSyncId 不能为空")
    private Long solanaSyncId;

    /** 交易账户ID */
    @NotNull(message = "tradeAccountId 不能为空")
    private Long tradeAccountId;

    /**
     * 变更类型
     * 3 - 消费（用户钱包 → 协议金库）
     * 4 - 退款（协议金库 → 用户钱包）
     */
    @NotNull(message = "changeType 不能为空")
    private Integer changeType;

    /** 用户钱包地址 */
    @NotBlank(message = "walletAddress 不能为空")
    private String walletAddress;

    /**
     * 目标地址（消费时可选，空则使用服务端协议金库地址配置；退款时忽略，目标为 walletAddress）
     */
    private String toAddress;

    /** 金额（绝对值，最小单位，1 USDC = 1000000） */
    @NotNull(message = "amount 不能为空")
    private BigDecimal amount;

    /** 业务ID（用于幂等） */
    private String businessId;

    /** 备注 */
    private String remark;
}
