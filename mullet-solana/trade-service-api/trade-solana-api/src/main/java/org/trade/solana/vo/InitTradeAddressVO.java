package org.trade.solana.vo;

import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import io.swagger.v3.oas.annotations.media.Schema;
import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

import java.io.Serializable;

/**
 * 初始化交易账号钱包地址
 */
@Data
@AllArgsConstructor
@NoArgsConstructor
public class InitTradeAddressVO implements Serializable {
	private static final long serialVersionUID = 1L;

	/**
	 * 交易账户id
	 */
	@JsonSerialize(using = ToStringSerializer.class)
	@Schema(description = "交易账户id")
	private Long tradeAccountId;

	/**
	 * 交易账户组id
	 */
	@JsonSerialize(using = ToStringSerializer.class)
	@Schema(description = "交易账户组id")
	private Long accountGroupId;

	/**
	 * 连接Solana网络
	 */
	@Schema(description = "连接Solana网络")
	private String connectSolanaNet;

	/**
	 * 智能合约ID
	 */
	@Schema(description = "智能合约ID")
	private String programIdStr;

	/**
	 * Mint代币地址
	 */
	@Schema(description = "Mint代币地址")
	private String mintAddressStr;
}
