package org.trade.solana.vo.privy;

import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;

/**
 * 余额查询响应
 */
@Data
public class PrivyBalanceResponse implements Serializable {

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
     * 可用余额
     */
    private BigDecimal balance;

    /**
     * 冻结余额
     */
    private BigDecimal frozenBalance;

    /**
     * 代币类型
     */
    private String token;

    /**
     * 代币精度
     */
    private Integer decimals;
}
