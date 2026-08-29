package org.trade.solana.enums;

import com.baomidou.mybatisplus.annotation.EnumValue;
import lombok.AllArgsConstructor;
import lombok.Getter;

/**
 * Privy 交易类型枚举
 */
@Getter
@AllArgsConstructor
public enum PrivyTransactionType {
    DEPOSIT("DEPOSIT", "充值"),
    WITHDRAW("WITHDRAW", "提现"),
    TRANSFER_CONSUME("TRANSFER_CONSUME", "转账-消费"),
    TRANSFER_REFUND("TRANSFER_REFUND", "转账-退款"),
    TRANSFER_COMMISSION("TRANSFER_COMMISSION", "转账-返佣/赠金"),
    TRANSFER_ADJUSTMENT("TRANSFER_ADJUSTMENT", "转账-资金调账"),
    MEMO("MEMO", "Memo上链");

    @EnumValue
    private final String code;
    private final String name;

    public static PrivyTransactionType getByCode(String code) {
        for (PrivyTransactionType type : values()) {
            if (type.getCode().equals(code)) {
                return type;
            }
        }
        return null;
    }

    /**
     * 根据 changeType 获取交易类型
     */
    public static PrivyTransactionType getByChangeType(Integer changeType) {
        if (changeType == null) {
            return null;
        }
        switch (changeType) {
            case 1:
                return DEPOSIT;
            case 2:
                return WITHDRAW;
            case 3:
                return TRANSFER_CONSUME;
            case 4:
                return TRANSFER_REFUND;
            case 6:
                return TRANSFER_COMMISSION;
            default:
                return null;
        }
    }
}
