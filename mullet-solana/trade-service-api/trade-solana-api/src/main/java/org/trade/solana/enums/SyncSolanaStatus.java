package org.trade.solana.enums;

import com.baomidou.mybatisplus.annotation.EnumValue;
import lombok.AllArgsConstructor;
import lombok.Getter;

/**
 * 同步Solana状态枚举
 */
@Getter
@AllArgsConstructor
public enum SyncSolanaStatus {
	INIT_CREATE("10", "初始化创建"),
	SOLANA_WAIT("20", "Solana链等待确认"),
	SOLANA_FAIL("30", "Solana链失败"),
	SOLANA_SUCCESS("40", "Solana链确认成功"),
	ABNORMAL_RETRY("50", "异常重试"),
	WITHDRAW_FAIL_REFUND("60", "出金失败退款");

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

