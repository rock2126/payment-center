package org.trade.solana.vo.privy;

import lombok.Data;

import java.io.Serializable;

/**
 * 创建钱包响应
 * 
 * 响应格式：
 * {
 *   "code": 200,
 *   "msg": "操作成功",
 *   "data": {
 *     "walletAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
 *     "tradeAccountId": "171274779",
 *     "walletId": "f39263e2-da88-4be6-a30c-d23b6325cf09",
 *     "isNew": true
 *   },
 *   "success": true
 * }
 */
@Data
public class PrivyWalletCreateResponse implements Serializable {

    private static final long serialVersionUID = 1L;

    /**
     * 业务状态码
     */
    private Integer code;

    /**
     * 提示信息
     */
    private String msg;

    /**
     * 是否成功
     */
    private Boolean success;

    /**
     * 错误信息
     */
    private String error;

    /**
     * 返回数据
     */
    private WalletData data;

    /**
     * 获取钱包地址（便捷方法）
     */
    public String getAddress() {
        return data != null ? data.getWalletAddress() : null;
    }

    /**
     * 获取交易账户ID（便捷方法）
     */
    public Long getTradeAccountId() {
        if (data != null && data.getTradeAccountId() != null) {
            try {
                return Long.parseLong(data.getTradeAccountId());
            } catch (NumberFormatException e) {
                return null;
            }
        }
        return null;
    }

    /**
     * 获取钱包ID（便捷方法）—— 收款 Solana 钱包
     */
    public String getWalletId() {
        return data != null ? data.getWalletId() : null;
    }

    // ── 双钱包拆分：区分地址便捷方法 ───────────────────────────────
    /** 收款 Solana 地址（= walletAddress，兼容旧字段） */
    public String getReceivingSolAddress() {
        if (data != null && data.getReceiving() != null && data.getReceiving().getSol() != null) {
            return data.getReceiving().getSol();
        }
        return getAddress();
    }
    /** 收款 Ethereum 地址 */
    public String getEthereumAddress() {
        return data != null && data.getReceiving() != null ? data.getReceiving().getEthereum() : null;
    }
    /** 收款 Tron 地址 */
    public String getTronAddress() {
        return data != null && data.getReceiving() != null ? data.getReceiving().getTron() : null;
    }
    /** MUSD 交易钱包 Solana 地址 */
    public String getMusdAddress() {
        return data != null && data.getMusd() != null ? data.getMusd().getSol() : null;
    }
    /** MUSD 交易钱包 walletId */
    public String getMusdWalletId() {
        return data != null && data.getMusd() != null ? data.getMusd().getWalletId() : null;
    }

    /**
     * 内部数据类
     */
    @Data
    public static class WalletData implements Serializable {
        private static final long serialVersionUID = 1L;

        /**
         * SOL 充值地址（= 收款 Solana 地址，兼容旧字段）
         */
        private String walletAddress;

        /**
         * 交易账户ID（即 userId）
         */
        private String tradeAccountId;

        /**
         * 收款 Solana 钱包ID
         */
        private String walletId;

        /**
         * 是否新创建
         */
        private Boolean isNew;

        /**
         * 附加信息
         */
        private String message;

        /**
         * 收款侧多链地址（SOL/ETH/TRON，全 Privy）
         */
        private Receiving receiving;

        /**
         * MUSD 交易钱包（持 MUSD：入金发放/出金回收/LD结算/返佣/活动奖励）
         */
        private Musd musd;
    }

    /** 收款侧多链地址 */
    @Data
    public static class Receiving implements Serializable {
        private static final long serialVersionUID = 1L;
        private String sol;
        private String ethereum;
        private String tron;
        private String evmWalletId;
        private String tronWalletId;
    }

    /** MUSD 交易钱包 */
    @Data
    public static class Musd implements Serializable {
        private static final long serialVersionUID = 1L;
        private String sol;
        private String walletId;
    }
}
