package org.trade.solana.vo.callback;

import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import lombok.Data;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import java.io.Serializable;
import java.math.BigDecimal;

/**
 * 钱包充值通知 DTO
 * 用于 mpx-trade 检测到充值后回调交易系统
 */
@Data
public class WalletRechargeDTO implements Serializable {
    private static final long serialVersionUID = 1L;

    /**
     * 充值交易账户ID
     */
    @NotNull(message = "tradeAccountId 不能为空")
    @JsonSerialize(using = ToStringSerializer.class)
    private Long tradeAccountId;

    /**
     * 充值钱包地址
     */
    @NotBlank(message = "address 不能为空")
    private String address;

    /**
     * 充值金额
     */
    @NotNull(message = "amount 不能为空")
    private BigDecimal amount;

    /**
     * Gas 费（可选）
     */
    private BigDecimal fee;

    /**
     * 区块高度（可选）
     */
    private Long slot;

    /**
     * Solana 交易签名
     */
    @NotBlank(message = "signature 不能为空")
    private String signature;

    /**
     * 币种Key (e.g. SOL_USDC, ETH_USDT, TRON_USDT)
     * 用于区分多链充值类型
     */
    private String coinKey;

    /**
     * 原始入金链网络：Ethereum / Tron / Solana
     * （direct 模式下资金以 SOL_USDC 上账，但此处保留用户实际充值的链）
     */
    private String chainNetwork;

    /**
     * 原始入金链上该币种的合约地址
     */
    private String contractAddress;

    /**
     * 真实入金交易 hash（用户实际转入 USDC/USDT 的那笔链上交易）
     * 区别于 signature（MUSD 发放交易签名）：双钱包架构下这是两笔不同的链上交易。
     */
    private String depositTxHash;

    /**
     * 创建充值通知 DTO
     */
    public static WalletRechargeDTO of(Long tradeAccountId, String address, BigDecimal amount,
                                       String signature, BigDecimal fee, Long slot) {
        WalletRechargeDTO dto = new WalletRechargeDTO();
        dto.setTradeAccountId(tradeAccountId);
        dto.setAddress(address);
        dto.setAmount(amount);
        dto.setSignature(signature);
        dto.setFee(fee);
        dto.setSlot(slot);
        return dto;
    }

    /**
     * 创建多链充值通知 DTO（含 coinKey）
     */
    public static WalletRechargeDTO of(Long tradeAccountId, String address, BigDecimal amount,
                                       String signature, BigDecimal fee, Long slot, String coinKey) {
        WalletRechargeDTO dto = of(tradeAccountId, address, amount, signature, fee, slot);
        dto.setCoinKey(coinKey);
        return dto;
    }

    /**
     * 创建多链充值通知 DTO（含 coinKey + 原始链网络 + 合约地址）
     */
    public static WalletRechargeDTO of(Long tradeAccountId, String address, BigDecimal amount,
                                       String signature, BigDecimal fee, Long slot, String coinKey,
                                       String chainNetwork, String contractAddress) {
        WalletRechargeDTO dto = of(tradeAccountId, address, amount, signature, fee, slot, coinKey);
        dto.setChainNetwork(chainNetwork);
        dto.setContractAddress(contractAddress);
        return dto;
    }

    /**
     * 创建多链充值通知 DTO（含 coinKey + 原始链网络 + 合约地址 + 真实入金交易 hash）
     */
    public static WalletRechargeDTO of(Long tradeAccountId, String address, BigDecimal amount,
                                       String signature, BigDecimal fee, Long slot, String coinKey,
                                       String chainNetwork, String contractAddress, String depositTxHash) {
        WalletRechargeDTO dto = of(tradeAccountId, address, amount, signature, fee, slot, coinKey, chainNetwork, contractAddress);
        dto.setDepositTxHash(depositTxHash);
        return dto;
    }
}
