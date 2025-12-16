package org.trade.solana.enums;

import com.baomidou.mybatisplus.annotation.EnumValue;
import lombok.AllArgsConstructor;
import lombok.Getter;

/**
 * Cobo 交易状态枚举
 */
@Getter
@AllArgsConstructor
public enum CoboTransactionStatus {
    PENDING("PENDING", "处理中"),
    SUBMITTED("SUBMITTED", "已提交"),
    CONFIRMING("CONFIRMING", "确认中"),
    SUCCESS("SUCCESS", "成功"),
    FAILED("FAILED", "失败"),
    RETRY("RETRY", "待重试");

    @EnumValue
    private final String code;
    private final String name;

    public static CoboTransactionStatus getByCode(String code) {
        for (CoboTransactionStatus status : values()) {
            if (status.getCode().equals(code)) {
                return status;
            }
        }
        return null;
    }
}
