package org.trade.solana.controller;

import com.baomidou.mybatisplus.core.conditions.query.LambdaQueryWrapper;
import lombok.RequiredArgsConstructor;
import org.springblade.core.tool.api.R;
import org.springblade.core.tool.utils.StringUtil;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.trade.solana.entity.DepositWithdrawConfigEntity;
import org.trade.solana.service.IDepositWithdrawConfigService;

import java.util.List;

/**
 * 出入金币种配置（供 Cloudflare Worker 读取链/币种合约、限额、费率、开关）
 *
 * 外部访问前缀：/api/trade-solana/depositWithdrawConfig/*
 */
@RestController
@RequestMapping("depositWithdrawConfig")
@RequiredArgsConstructor
public class DepositWithdrawConfigController {

	private final IDepositWithdrawConfigService depositWithdrawConfigService;

	/**
	 * 配置列表（可按链网络 / 币种过滤）
	 *
	 * @param chainNetwork 链网络：Ethereum / Tron / Solana（可选）
	 * @param currency     币种：USDC / USDT（可选）
	 * @param depositOnly  仅返回入金开启的配置（可选，true=只取 deposit_status=1）
	 * @param withdrawOnly 仅返回出金开启的配置（可选，true=只取 withdraw_status=1）
	 */
	@GetMapping("/list")
	public R<List<DepositWithdrawConfigEntity>> list(
		@RequestParam(required = false) String chainNetwork,
		@RequestParam(required = false) String currency,
		@RequestParam(required = false) Boolean depositOnly,
		@RequestParam(required = false) Boolean withdrawOnly) {

		LambdaQueryWrapper<DepositWithdrawConfigEntity> qw = new LambdaQueryWrapper<>();
		if (StringUtil.isNotBlank(chainNetwork)) {
			qw.eq(DepositWithdrawConfigEntity::getChainNetwork, chainNetwork);
		}
		if (StringUtil.isNotBlank(currency)) {
			qw.eq(DepositWithdrawConfigEntity::getCurrency, currency);
		}
		if (Boolean.TRUE.equals(depositOnly)) {
			qw.eq(DepositWithdrawConfigEntity::getDepositStatus, 1);
		}
		if (Boolean.TRUE.equals(withdrawOnly)) {
			qw.eq(DepositWithdrawConfigEntity::getWithdrawStatus, 1);
		}
		qw.orderByAsc(DepositWithdrawConfigEntity::getChainNetwork, DepositWithdrawConfigEntity::getCurrency);
		return R.data(depositWithdrawConfigService.list(qw));
	}

}
