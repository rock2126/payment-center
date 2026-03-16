package org.trade.solana.enums;

import com.baomidou.mybatisplus.annotation.EnumValue;
import lombok.AllArgsConstructor;
import lombok.Getter;

/**
 * trade_solana_sync 表的状态枚举
 * 
 * 对应文档定义：
 * - 10: 初始化创建
 * - 20: Solana链等待确认
 * - 30: Solana链确认成功
 * - 40: 出金失败退款
 */
@Getter
@AllArgsConstructor
public enum TradeSyncStatus {
    
    /** 初始化创建 */
    INIT_CREATE("10", "初始化创建"),
    
    /** Solana链等待确认 */
    SOLANA_WAIT("20", "Solana链等待确认"),
    
    /** Solana链确认成功 */
    SOLANA_SUCCESS("30", "Solana链确认成功"),
    
    /** 出金失败退款 */
    WITHDRAW_FAIL_REFUND("40", "出金失败退款");

    /** 编码 */
    @EnumValue
    private final String code;

    /** 名称 */
    private final String name;

    /**
     * 根据 code 获取枚举
     */
    public static TradeSyncStatus getByCode(String code) {
        for (TradeSyncStatus status : TradeSyncStatus.values()) {
            if (status.getCode().equals(code)) {
                return status;
            }
        }
        return null;
    }

    /**
     * 根据 code 获取名称
     */
    public static String getNameByCode(String code) {
        TradeSyncStatus status = getByCode(code);
        return status != null ? status.getName() : null;
    }
}
