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
package org.trade.solana.service.impl;

import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import com.baomidou.mybatisplus.extension.service.impl.ServiceImpl;
import org.springblade.core.tool.api.R;
import org.springframework.stereotype.Service;
import org.springframework.util.Assert;
import org.trade.solana.entity.RedeemApplyEntity;
import org.trade.solana.enums.LpRedeemAuditStatus;
import org.trade.solana.enums.LpRedeemExecuteStatus;
import org.trade.solana.mapper.RedeemApplyMapper;
import org.trade.solana.service.IRedeemApplyService;

import java.math.BigDecimal;
import java.math.RoundingMode;

/**
 * LP赎回申请 服务实现类
 *
 * @author BladeX
 * @since 2025-09-16
 */
@Service
public class RedeemApplyServiceImpl extends ServiceImpl<RedeemApplyMapper, RedeemApplyEntity> implements IRedeemApplyService {

	/**
	 * 保存赎回申请
	 * @param address
	 * @param amount
	 * @param applySignature
	 * @param mxlpPrice
	 * @return
	 */
	@Override
	public boolean saveRedeemApply(String address, BigDecimal amount, String applySignature, BigDecimal mxlpPrice) {
		// 查询是否重复提交
		QueryWrapper<RedeemApplyEntity> queryWrapper = new QueryWrapper<>();
		queryWrapper.eq("address", address);
		queryWrapper.notIn("execute_status", LpRedeemExecuteStatus.WAIT_CONFIRM, LpRedeemExecuteStatus.EXECUTE_SUCCESS, LpRedeemExecuteStatus.EXECUTE_FAIL);
		long count = super.count(queryWrapper);
		if (count > 0) return false;

		// 保存
		RedeemApplyEntity redeemApply = new RedeemApplyEntity();
		redeemApply.setAddress(address);
		redeemApply.setRedeemMxlp(amount);
		redeemApply.setMxlpPrice(mxlpPrice);
		redeemApply.setRedeemUsdc(amount.multiply(mxlpPrice));
		redeemApply.setApplySignature(applySignature);
		redeemApply.setAuditStatus(LpRedeemAuditStatus.APPLY);
		redeemApply.setExecuteStatus(LpRedeemExecuteStatus.INIT);
		return super.save(redeemApply);
	}
}
