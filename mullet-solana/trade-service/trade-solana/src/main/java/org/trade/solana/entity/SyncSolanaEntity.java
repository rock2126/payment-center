/*
 *      Copyright (c) 2018-2028, Chill Zhuang All rights reserved.
 *
 *  Redistribution and use in source and binary forms, with or without
 *  modification, are permitted provided that the following conditions are met:
 *
 *  Redistributions of source code must retain the above copyright notice,
 *  this list of conditions and the following disclaimer.
 *  Redistributions in binary form must reproduce the above copyright
 *  notice, this list of conditions and the following disclaimer in the
 *  documentation and/or other materials provided with the distribution.
 *  Neither the name of the dreamlu.net developer nor the names of its
 *  contributors may be used to endorse or promote products derived from
 *  this software without specific prior written permission.
 *  Author: Chill 庄骞 (smallchill@163.com)
 */
package org.trade.solana.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import com.fasterxml.jackson.annotation.JsonFormat;
import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import lombok.Data;
import org.trade.solana.enums.SyncSolanaStatus;
import org.trade.solana.enums.SyncSolanaType;

import java.io.Serializable;
import java.math.BigDecimal;
import java.util.Date;

/**
 * 交易信息Solana链上同步 实体类
 *
 * @author BladeX
 * @since 2025-07-25
 */
@Data
@TableName("trade_sync_solana")
public class SyncSolanaEntity implements Serializable {

	private static final long serialVersionUID = 1L;
	/**
	 * 主键
	 */
	@JsonSerialize(using = ToStringSerializer.class)
	@TableId(value = "id", type = IdType.AUTO)
	private Long id;

	/**
	 * 交易账户ID
	 */
	private Long tradeAccountId;
	/**
	 * 账户组ID
	 */
	private Long accountGroupId;
	/**
	 * 类型
	 */
	private SyncSolanaType type;
	/**
	 * 同步上链信息
	 */
	private String syncInfoJson;
	/**
	 * 关联信息
	 */
	private String correlation;
	/**
	 * Solana网络
	 */
	private String network;
	/**
	 * 智能合约ID
	 */
	private String programId;
	/**
	 * Mint代币地址
	 */
	private String mintAddress;
	/**
	 * Mint代币小数位
	 */
	private Integer mintDecimals;
	/**
	 * PDA地址
	 */
	private String pdaAddress;
	/**
	 * LB池ID
	 */
	@JsonSerialize(using = ToStringSerializer.class)
	private Long lbPoolId;
	/**
	 * 协议金库地址
	 */
	private String protocolVaultAddress;
	/**
	 * 交易签名
	 */
	private String signature;
	/**
	 * 交易费用
	 */
	private BigDecimal fee;
	/**
	 * 区块高度
	 */
	private Long slot;
	/**
	 * 错误信息
	 */
	private String error;
	/**
	 * 状态
	 */
	private SyncSolanaStatus status;
	/**
	 * 创建时间
	 */
	@JsonFormat(pattern = "yyyy-MM-dd HH:mm:ss")
	private Date createTime;

}
