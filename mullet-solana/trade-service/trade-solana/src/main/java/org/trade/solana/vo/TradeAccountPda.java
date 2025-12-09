package org.trade.solana.vo;

import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import lombok.Data;

import java.io.Serializable;

/**
 * 交易账户 PDA
 */
@Data
public class TradeAccountPda implements Serializable {
	private static final long serialVersionUID = 1L;

	/** 交易账户ID */
	@JsonSerialize(using = ToStringSerializer.class)
	private Long accountId;

	/** 交易账户PDA钱包地址 */
	private String pdaTokenAddress;

}
