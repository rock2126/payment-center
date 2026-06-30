package org.trade.solana.vo.funds;

import lombok.Data;

import java.io.Serializable;

/**
 * 创建钱包响应 VO
 */
@Data
public class CreateWalletResultVO implements Serializable {

    private static final long serialVersionUID = 1L;

    /**
     * 是否成功
     */
    private Boolean success;

    /**
     * 钱包地址
     */
    private String address;

    /**
     * 错误信息
     */
    private String errorMsg;

    // ── 双钱包拆分：区分地址，供 trade-core 存储 solana/ethereum/tron（+ MUSD 交易钱包）──
    /** 收款 Solana 地址（= address，兼容字段） */
    private String solanaReceivingAddress;
    /** 收款 Ethereum 地址 */
    private String ethereumAddress;
    /** 收款 Tron 地址 */
    private String tronAddress;
    /** MUSD 交易钱包 Solana 地址 */
    private String musdAddress;
    /** 收款 Solana 钱包ID */
    private String solanaWalletId;
    /** 收款 EVM 钱包ID */
    private String evmWalletId;
    /** 收款 Tron 钱包ID */
    private String tronWalletId;
    /** MUSD 交易钱包ID */
    private String musdWalletId;

    public static CreateWalletResultVO success(String address) {
        CreateWalletResultVO result = new CreateWalletResultVO();
        result.setSuccess(true);
        result.setAddress(address);
        result.setSolanaReceivingAddress(address);
        return result;
    }

    public static CreateWalletResultVO fail(String errorMsg) {
        CreateWalletResultVO result = new CreateWalletResultVO();
        result.setSuccess(false);
        result.setErrorMsg(errorMsg);
        return result;
    }
}
