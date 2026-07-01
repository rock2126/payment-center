package org.trade.solana.vo.privy;

import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;
import java.util.List;

/**
 * 充值记录查询响应
 */
@Data
public class PrivyDepositsResponse implements Serializable {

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
     * 充值记录列表
     */
    private List<DepositRecord> deposits;

    /**
     * 是否有更多数据
     */
    private Boolean hasMore;

    /**
     * 下一页游标
     */
    private String nextCursor;

    /**
     * 充值记录
     */
    @Data
    public static class DepositRecord implements Serializable {

        private static final long serialVersionUID = 1L;

        /**
         * 记录ID
         */
        private String id;

        /**
         * Privy 交易ID
         */
        private String privyTransactionId;

        /**
         * 充值地址
         */
        private String address;

        /**
         * 充值金额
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
         * 发送方地址
         */
        private String fromAddress;

        /**
         * 确认数
         */
        private Integer confirmations;

        /**
         * 创建时间
         */
        private Long createdAt;

        /**
         * 确认时间
         */
        private Long confirmedAt;

        /**
         * 是否已处理
         */
        private Boolean processed;

        /**
         * 交易账户ID（用于回调）
         */
        private String tradeAccountId;

        /**
         * Gas 费用
         */
        private BigDecimal fee;

        /**
         * 区块高度 (slot)
         */
        private Long slot;

        /**
         * 链ID (SOL / ETH / TRON)
         * token 字段已包含完整 coinKey (e.g. ETH_USDT)
         */
        private String chainId;

        /**
         * 原始入金链网络：Ethereum / Tron / Solana
         * （direct 模式资金以 SOL_USDC 上账，此字段保留用户实际充值的链）
         */
        private String chainNetwork;

        /**
         * 原始入金链上该币种的合约地址
         */
        private String contractAddress;

        /**
         * 关联入金 tx（musd-deposits 轮询用：回调 trade-core 成功后按此调用 mark-notified 标记已通知）
         */
        private String depositTxHash;
    }
}
