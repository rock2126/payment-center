package org.trade.solana.enums;

import com.baomidou.mybatisplus.annotation.EnumValue;
import lombok.AllArgsConstructor;
import lombok.Getter;

/**
 * trade_solana_sync 表的业务类型枚举
 * 
 * 对应文档定义：
 * - 10: 成交记录
 * - 20: 修改保证金
 * - 30: 账户资金划转
 * - 40: 出金
 * - 50: 返佣（金额为正，协议金库 → toAddress）
 * - 60: 赠金（金额为正，协议金库 → toAddress）
 * - 70: 法币入金（金额为正，MUSD 管理钱包 musd_manager → 用户）
 * - 80: 法币出金（金额为负，用户 → MUSD 管理钱包 musd_manager）
 * - 90: 资金调账（金额为正：MUSD 管理钱包 → 用户；金额为负：用户 → MUSD 管理钱包）
 */
@Getter
@AllArgsConstructor
public enum TradeSyncType {
    
    /** 成交记录 */
    TRADE_RECORD("10", "成交记录"),
    
    /** 修改保证金 */
    MODIFY_MARGIN("20", "修改保证金"),
    
    /** 账户资金划转 */
    ACCOUNT_TRANSFER("30", "账户资金划转"),
    
    /** 出金 */
    WITHDRAW("40", "出金"),

    /** 返佣（协议金库 → toAddress，金额为正） */
    COMMISSION("50", "返佣"),

    /** 赠金（协议金库 → toAddress，金额为正） */
    GIFT("60", "赠金"),

    /** 法币入金（MUSD 管理钱包 musd_manager → 用户，金额为正） */
    FIAT_DEPOSIT("70", "法币入金"),

    /** 法币出金（用户 → MUSD 管理钱包 musd_manager，金额为负） */
    FIAT_WITHDRAWAL("80", "法币出金"),

    /** 资金调账（按金额正负决定 MUSD 管理钱包的发放/回收方向） */
    ADJUSTMENT("90", "资金调账");

    /** 编码 */
    @EnumValue
    private final String code;

    /** 名称 */
    private final String name;

    /**
     * 根据 code 获取枚举
     */
    public static TradeSyncType getByCode(String code) {
        for (TradeSyncType type : TradeSyncType.values()) {
            if (type.getCode().equals(code)) {
                return type;
            }
        }
        return null;
    }

    /**
     * 根据 code 获取名称
     */
    public static String getNameByCode(String code) {
        TradeSyncType type = getByCode(code);
        return type != null ? type.getName() : null;
    }
}
