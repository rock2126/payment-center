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
}
