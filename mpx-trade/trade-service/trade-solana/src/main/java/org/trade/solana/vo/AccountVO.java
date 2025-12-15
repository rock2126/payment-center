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
package org.trade.solana.vo;

import com.fasterxml.jackson.annotation.JsonFormat;
import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;
import java.util.Date;

/**
 * 交易账户 实体类
 *
 * @author trade
 * @since 2024-04-24
 */
@Data
public class AccountVO implements Serializable {

	private static final long serialVersionUID = 1L;
	/**
	 * 主键
	 */
	@JsonSerialize(using = ToStringSerializer.class)
	private Long id;

	/**
	 * 客户ID
	 */
	@JsonSerialize(using = ToStringSerializer.class)
	private Long clientId;
	/**
	 * 账户组ID
	 */
	@JsonSerialize(using = ToStringSerializer.class)
	private Long accountGroupId;
	/**
	 * 名称
	 */
	private String name;
	/**
	 * 余额
	 */
	private BigDecimal money;
	/**
	 * 货币单位
	 */
	private String currencyUnit;
	/**
	 * 保证金
	 */
	private BigDecimal margin;
	/**
	 * 逐仓保证金
	 */
	private BigDecimal isolatedMargin;
	/**
	 * PDA代币账户
	 */
	private String pdaTokenAddress;
	/**
	 * 启用交易
	 */
	private Boolean isTrade;
	/**
	 * 备注
	 */
	private String remark;
	/**
	 * 最近访问
	 */
	private Date lastVisitedTime;
	/**
	 * 创建时间
	 */
	@JsonFormat(pattern = "yyyy-MM-dd HH:mm:ss", timezone = "GMT+8")
	private Date createTime;
	/**
	 * 是否删除
	 */
	@JsonIgnore
	private Boolean isDeleted;

}
