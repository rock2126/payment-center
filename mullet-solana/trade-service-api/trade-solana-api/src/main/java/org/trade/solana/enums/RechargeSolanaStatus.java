package org.trade.solana.enums;

import com.baomidou.mybatisplus.annotation.EnumValue;
import lombok.AllArgsConstructor;
import lombok.Getter;

/**
 * 监听Solana充值状态枚举
 */
@Getter
@AllArgsConstructor
public enum RechargeSolanaStatus {
	LISTENER_CREATE("10", "Solana链监听创建"),
	RECHARGE_FAIL("20", "交易账户充值失败"),
	RECHARGE_SUCCESS("30", "交易账户充值成功");

	/** 编码 */
	@EnumValue
	private final String code;

	/** 名称 */
	private final String name;

	/**
	 * 根据code获取枚举
	 * @return
	 */
	public static RechargeSolanaStatus getByCode(String code) {
		for (RechargeSolanaStatus ot : RechargeSolanaStatus.values()) {
			if (ot.getCode().equals(code)) {
				return ot;
			}
		}
		return null;
	}

	public static String getNameByCode(String code) {
		for (RechargeSolanaStatus ot : RechargeSolanaStatus.values()) {
			if (ot.getCode().equals(code)) {
				return ot.getName();
			}
		}
		return null;
	}

}

