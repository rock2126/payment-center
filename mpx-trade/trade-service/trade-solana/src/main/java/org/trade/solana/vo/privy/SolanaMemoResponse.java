package org.trade.solana.vo.privy;

import lombok.Data;

/**
 * Solana Memo 上链响应
 */
@Data
public class SolanaMemoResponse {

    /**
     * 是否成功
     */
    private Boolean success;

    /**
     * 交易签名（上链成功后返回）
     */
    private String signature;

    /**
     * 错误信息（失败时返回）
     */
    private String error;

    /**
     * 钱包地址
     */
    private String walletAddress;

    /**
     * 发送地址（与 walletAddress 相同，用于上链记录）
     */
    public String getFromAddress() {
        return walletAddress;
    }
}
