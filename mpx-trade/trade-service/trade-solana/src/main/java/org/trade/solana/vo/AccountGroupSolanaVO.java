package org.trade.solana.vo;

import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import lombok.Data;

import java.io.Serializable;

/**
 * 交易账户组 Solana 信息
 */
@Data
public class AccountGroupSolanaVO implements Serializable {
	private static final long serialVersionUID = 1L;

	/** 交易账户ID */
	@JsonSerialize(using = ToStringSerializer.class)
	private Long accountGroupId;

	/** Solana链RPC */
	private String networkRpc;

	/** Solana链Websocket */
	private String networkWs;

	/** Solana链网络别名 */
	private String networkAlias;

	/** 智能合约ID */
	private String programId;

	/** Mint代币地址 */
	private String mintAddress;

	/** Mint代币小数位 */
	private String mintDecimals;
}
