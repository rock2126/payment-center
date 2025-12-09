package org.trade.solana.enums;

import com.baomidou.mybatisplus.annotation.EnumValue;
import lombok.AllArgsConstructor;
import lombok.Getter;

/**
 * LB赎回审核批次
 */
@Getter
@AllArgsConstructor
public enum LpAuditBatchStatus {
	CREATE_BATCH("00", "创建批次"),
	LAUNCH_SQUADS("10", "发起squads多签"),
	TRANSFER_SUCCESS("20", "多签转账成功"),
	TRANSFER_FAIL("30", "多签转账失败");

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
