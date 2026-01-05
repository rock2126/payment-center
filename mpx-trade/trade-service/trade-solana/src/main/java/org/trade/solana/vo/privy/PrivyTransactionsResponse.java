package org.trade.solana.vo.privy;

import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;
import java.util.List;

/**
 * 交易记录查询响应
 */
@Data
public class PrivyTransactionsResponse implements Serializable {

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
     * 交易记录列表
     */
    private List<TransactionRecord> transactions;

    /**
     * 总记录数
     */
    private Long total;

    /**
     * 当前页
     */
    private Integer page;

    /**
     * 每页数量
     */
    private Integer size;

    /**
     * 交易记录
     */
    @Data
    public static class TransactionRecord implements Serializable {

        private static final long serialVersionUID = 1L;

        /**
         * 请求ID
         */
        private String requestId;

        /**
         * Privy 交易ID
         */
        private String privyTransactionId;

        /**
         * 交易类型：DEPOSIT-充值，WITHDRAW-提现，TRANSFER-转账
         */
        private String type;

        /**
         * 源地址
         */
        private String fromAddress;

        /**
         * 目标地址
         */
        private String toAddress;

        /**
         * 交易金额
         */
        private BigDecimal amount;

        /**
         * 代币类型
         */
        private String token;

        /**
         * 交易状态
         */
        private String status;

        /**
         * 链上交易哈希
         */
        private String txHash;

        /**
         * 手续费
         */
        private BigDecimal fee;

        /**
         * 创建时间
         */
        private Long createdAt;

        /**
         * 更新时间
         */
        private Long updatedAt;
    }
}
