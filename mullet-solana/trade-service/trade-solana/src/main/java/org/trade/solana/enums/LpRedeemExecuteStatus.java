package org.trade.solana.enums;

import com.baomidou.mybatisplus.annotation.EnumValue;
import lombok.AllArgsConstructor;
import lombok.Getter;

/**
 * LB赎回申请执行状态
 */
@Getter
@AllArgsConstructor
public enum LpRedeemExecuteStatus {
	INIT("00", "初始化"),
	WAIT_EXECUTE("10", "等待执行"),
	WAIT_CONFIRM("20", "等待确认"),
	EXECUTE_SUCCESS("30", "执行成功"),
	EXECUTE_FAIL("40", "执行失败");

	/** 编码 */
	@EnumValue
	private final String code;

	/** 名称 */
	private final String name;

	/**
	 * 根据code获取枚举
	 * @return
	 */
	public static LpRedeemExecuteStatus getByCode(String code) {
		for (LpRedeemExecuteStatus ot : LpRedeemExecuteStatus.values()) {
			if (ot.getCode().equals(code)) {
				return ot;
			}
		}
		return null;
	}

	public static String getNameByCode(String code) {
		for (LpRedeemExecuteStatus ot : LpRedeemExecuteStatus.values()) {
			if (ot.getCode().equals(code)) {
				return ot.getName();
			}
		}
		return null;
	}

}
