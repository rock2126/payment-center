package org.trade.solana.vo;

import io.swagger.v3.oas.annotations.media.Schema;
import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.io.Serializable;

/**
 * 初始化LB池
 */
@Data
@AllArgsConstructor
@NoArgsConstructor
public class LpRedeemExecuteVO implements Serializable {
	private static final long serialVersionUID = 1L;

	/**
	 * 钱包地址
	 */
	@Schema(description = "钱包地址")
	private String address;

	/**
	 * 审核结果
	 */
	@Schema(description = "审核结果")
	private Boolean audit;
}
