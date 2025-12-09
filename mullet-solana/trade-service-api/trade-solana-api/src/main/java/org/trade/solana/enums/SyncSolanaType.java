package org.trade.solana.enums;

import com.baomidou.mybatisplus.annotation.EnumValue;
import lombok.AllArgsConstructor;
import lombok.Getter;

/**
 * 同步Solana类型枚举
 */
@Getter
@AllArgsConstructor
public enum SyncSolanaType {
	TRADE_RECORD("10", "成交记录"),
	ADD_SUB_MARGIN("20", "追加减少保证金"),
	RECHARGE("30", "入金"),
	WITHDRAW("40", "出金"),

	FOLLOW_POOL_INIT("100", "初始化跟单池"),
	FOLLOW_PURCHASE_SHARES("110", "跟单申购份额"),
	FOLLOW_REDEEM_SHARES("120", "跟单赎回份额"),
	FOLLOW_POOL_DIVVY("130", "跟单池分发"),
	FOLLOW_POOL_CLOSE("140", "关闭跟单池");

	/** 编码 */
	@EnumValue
	private final String code;

	/** 名称 */
	private final String name;

	/**
	 * 根据code获取枚举
	 * @return
	 */
	public static SyncSolanaStatus getByCode(String code) {
		for (SyncSolanaStatus ot : SyncSolanaStatus.values()) {
			if (ot.getCode().equals(code)) {
				return ot;
			}
		}
		return null;
	}

	public static String getNameByCode(String code) {
		for (SyncSolanaStatus ot : SyncSolanaStatus.values()) {
			if (ot.getCode().equals(code)) {
				return ot.getName();
			}
		}
		return null;
	}
}
