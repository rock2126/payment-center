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
import org.trade.solana.enums.LpRedeemAuditStatus;
import org.trade.solana.enums.LpRedeemExecuteStatus;

import java.io.Serializable;
import java.math.BigDecimal;
import java.util.Date;

/**
 * LP赎回申请 实体类
 *
 * @author BladeX
 * @since 2025-09-16
 */
@Data
@TableName("lp_redeem_apply")
public class RedeemApplyEntity implements Serializable {

	private static final long serialVersionUID = 1L;
	/**
	 * 主键
	 */
	@JsonSerialize(using = ToStringSerializer.class)
	@TableId(value = "id", type = IdType.AUTO)
	private Long id;

	/**
	 * 审核批次ID
	 */
	private Long auditBatchId;
	/**
	 * 钱包地址
	 */
	private String address;
	/**
	 * 赎回MXLP数量
	 */
	private BigDecimal redeemMxlp;
	/**
	 * MXLP价格
	 */
	private BigDecimal mxlpPrice;
	/**
	 * 赎回USDC数量
	 */
	private BigDecimal redeemUsdc;
	/**
	 * 申请签名
	 */
	private String applySignature;
	/**
	 * 完成签名
	 */
	private String finishSignature;
	/**
	 * 备注
	 */
	private String remark;

	/**
	 * 审核状态
	 */
	private LpRedeemAuditStatus auditStatus;
	/**
	 * 执行状态
	 */
	private LpRedeemExecuteStatus executeStatus;
	/**
	 * 创建时间
	 */
	@JsonFormat(pattern = "yyyy-MM-dd HH:mm:ss")
	private Date createTime;
}
