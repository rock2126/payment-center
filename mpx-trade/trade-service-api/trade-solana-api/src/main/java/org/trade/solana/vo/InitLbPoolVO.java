package org.trade.solana.vo;

import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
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
public class InitLbPoolVO implements Serializable {
	private static final long serialVersionUID = 1L;

	/**
	 * LB池id
	 */
	@JsonSerialize(using = ToStringSerializer.class)
	@Schema(description = "LB池id")
	private Long lbPoolId;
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
