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

import com.alibaba.fastjson.JSONObject;
import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import com.baomidou.mybatisplus.core.metadata.IPage;
import com.baomidou.mybatisplus.extension.service.impl.ServiceImpl;
import org.p2p.solanaj.core.Account;
import org.p2p.solanaj.core.PublicKey;
import org.p2p.solanaj.rpc.RpcClient;
import org.p2p.solanaj.rpc.types.AccountInfo;
import org.springblade.core.redis.cache.BladeRedis;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.trade.solana.entity.SyncSolanaEntity;
import org.trade.solana.service.ISolanajFollowService;
import org.trade.solana.vo.AccountGroupSolanaVO;
import org.trade.solana.enums.SyncSolanaStatus;
import org.trade.solana.mapper.SyncSolanaMapper;
import org.trade.solana.service.ISolanajTradeService;
import org.trade.solana.service.ISyncSolanaService;
import org.trade.solana.utils.SolanajConnectUtil;
import org.trade.solana.utils.SolanajUtil;
import org.trade.solana.vo.AccountVO;
import org.trade.solana.vo.SyncSolanaVO;
import org.trade.solana.vo.TradeAccountPda;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.List;

/**
 * 交易信息Solana链上同步 服务实现类
 *
 * @author BladeX
 * @since 2025-07-25
 */
@Service
public class SyncSolanaServiceImpl extends ServiceImpl<SyncSolanaMapper, SyncSolanaEntity> implements ISyncSolanaService {

	@Autowired
	private ISolanajTradeService solanajTradeService;
	@Autowired
	private ISolanajFollowService solanajFollowService;
	@Autowired
	private BladeRedis bladeRedis;

	@Override
	public IPage<SyncSolanaVO> selectSyncSolanaPage(IPage<SyncSolanaVO> page, SyncSolanaVO syncSolana) {
		return page.setRecords(baseMapper.selectSyncSolanaPage(page, syncSolana));
	}

	/**
	 * 根据交易账户PDA查询交易账户
	 * @param pdaTokenAddress
	 * @return
	 */
	@Override
	public AccountVO queryTradeAccount(String pdaTokenAddress) {
		return baseMapper.queryTradeAccount(pdaTokenAddress);
	}

	/**
	 * 查询交易账户PDA
	 * @param accountGroupId
	 * @return
	 */
	@Override
	public List<TradeAccountPda> queryTradeAccountPda(Long accountGroupId) {
		return baseMapper.queryTradeAccountPda(accountGroupId);
	}

	/**
	 * 查询交易账户组Solana信息
	 * @param accountGroupId
	 * @return
	 */
	@Override
	public List<AccountGroupSolanaVO> queryAccountGroupSolanaInfo(Long accountGroupId) {
		return baseMapper.queryAccountGroupSolanaInfo(accountGroupId);
	}

	/**
	 * 更新 BagOrder 持仓单 pdaAddress
	 * @param id
	 * @param pdaAddress
	 * @return
	 */
	@Override
	public int updateBagOrderPdaAddressById(Long id, String pdaAddress) {
		return baseMapper.updateBagOrderPdaAddressById(id, pdaAddress);
	}

	/**
	 * 更新 TradeRecords 成交记录 signature
	 * @param id
	 * @param signature
	 * @return
	 */
	@Override
	public int updateTradeRecordSignatureById(Long id, String signature) {
		return baseMapper.updateTradeRecordSignatureById(id, signature);
	}

	/**
	 * 更新 MoneyRecords 资金流水 signature
	 * @param id
	 * @param signature
	 * @return
	 */
	@Override
	public int updateMoneyRecordSignatureById(Long id, String signature) {
		return baseMapper.updateMoneyRecordSignatureById(id, signature);
	}

	/**
	 * 更新份额变更记录 signature
	 * @param id
	 * @param signature
	 * @return
	 */
	@Override
	public int updateSharesRecordSignatureById(Long id, String signature) {
		return baseMapper.updateSharesRecordSignatureById(id, signature);
	}

	/**
	 * 成交记录Solana上链
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	@Override
	public Boolean tradeRecordSolana(SyncSolanaEntity syncSolana, Boolean isRetry) {
		String signature = null;
		try {
			RpcClient rpcClient = SolanajConnectUtil.connectCustom(syncSolana.getNetwork());
			JSONObject syncInfoJson = JSONObject.parseObject(syncSolana.getSyncInfoJson());
			String bagOrderId = syncInfoJson.getString("bagOrderId");
			String programId = syncSolana.getProgramId();
			Account signer = SolanajUtil.walletPrivateKey();
			String tradeAccountId = String.valueOf(syncSolana.getTradeAccountId());

			// 校验是否有同账户的链上信息没有处理
			if (!isRetry) checkAccountIsUntreated(syncSolana.getTradeAccountId());

			// 判断链上持仓信息是否初始化 TODO 此处需要优化
			PublicKey.ProgramDerivedAddress pda = PublicKey.findProgramAddress(List.of("bagOrder".getBytes(), tradeAccountId.getBytes(), bagOrderId.getBytes()), new PublicKey(programId));
			AccountInfo accountInfo = rpcClient.getApi().getAccountInfo(pda.getAddress());
			if (accountInfo.getValue() == null) solanajTradeService.initBagOrder(rpcClient, programId, signer, tradeAccountId, bagOrderId);

			// 同步链上修改信息
			signature = solanajTradeService.tradeing(rpcClient, programId, syncSolana.getMintAddress(), signer, tradeAccountId, bagOrderId,
				String.valueOf(syncSolana.getLbPoolId()), syncInfoJson, syncSolana.getMintDecimals(), syncSolana.getProtocolVaultAddress());
			if (signature == null) throw new RuntimeException(syncSolana.getId() + " 成交记录Solana上链异常！");

			// 判断订单完成，持仓单PDA关闭 TODO 此处需要优化
//			BigDecimal orderVolume = syncInfoJson.getBigDecimal("order_volume");
//			if (orderVolume.compareTo(BigDecimal.ZERO) == 0) solanajTradeService.closeBagOrder(rpcClient, programId, signer, tradeAccountId, bagOrderId);

			// 更新 SyncSolanaEntity 本地记录
			updateSyncSolana(syncSolana.getId(), signature, pda.getAddress().toBase58(), SyncSolanaStatus.SOLANA_WAIT);
		} catch (Exception e) {
			// TODO 标记 SyncSolana 处理失败
			log.error("成交记录Solana上链异常！", e);
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.ABNORMAL_RETRY);
		}
		return true;
	}

	/**
	 * 追加减少保证金Solana上链
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	@Override
	public Boolean addSubMarginSolana(SyncSolanaEntity syncSolana, Boolean isRetry) {
		String signature = null;
		try {
			RpcClient rpcClient = SolanajConnectUtil.connectCustom(syncSolana.getNetwork());
			JSONObject syncInfoJson = JSONObject.parseObject(syncSolana.getSyncInfoJson());
			String bagOrderId = syncInfoJson.getString("bagOrderId");
			String tradeAccountId = String.valueOf(syncSolana.getTradeAccountId());
			Account signer = SolanajUtil.walletPrivateKey();

			// 校验是否有同账户的链上信息没有处理
			if (!isRetry) checkAccountIsUntreated(syncSolana.getTradeAccountId());

			// 同步链上扣款
			JSONObject withdrawJson = JSONObject.parseObject(syncSolana.getSyncInfoJson());
			BigDecimal amountBigDecimal = withdrawJson.getBigDecimal("amount");
			long amountLong = amountBigDecimal.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			signature = solanajTradeService.addSubMargin(rpcClient, syncSolana.getProgramId(), syncSolana.getMintAddress(), signer, tradeAccountId, bagOrderId, String.valueOf(syncSolana.getLbPoolId()), amountLong);
			if (signature == null) throw new RuntimeException("追加减少保证金Solana上链异常！");

			// 更新 SyncSolanaEntity 本地记录
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.SOLANA_WAIT);
		} catch (Exception e) {
			// TODO 标记 SyncSolana 处理失败
			log.error("追加减少保证金Solana上链异常！", e);
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.ABNORMAL_RETRY);
		}
		return true;
	}

	/**
	 * 出金记录Solana上链
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	@Override
	public Boolean withdrawSolana(SyncSolanaEntity syncSolana, Boolean isRetry) {
		String signature = null;
		try {
			RpcClient rpcClient = SolanajConnectUtil.connectCustom(syncSolana.getNetwork());
			Account signer = SolanajUtil.walletPrivateKey();
			String tradeAccountId = String.valueOf(syncSolana.getTradeAccountId());

			// 校验是否有同账户的链上信息没有处理
			if (!isRetry) checkAccountIsUntreated(syncSolana.getTradeAccountId());

			// TODO 校验链上账户信息和链下账户信息是否一致

			// 同步链上扣款
			JSONObject withdrawJson = JSONObject.parseObject(syncSolana.getSyncInfoJson());
			BigDecimal amount = withdrawJson.getBigDecimal("amount");
			String withdrawAddress = withdrawJson.getString("withdrawAddress");
			long amountLong = amount.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			signature = solanajTradeService.withdraw(rpcClient, syncSolana.getProgramId(), syncSolana.getMintAddress(), signer, tradeAccountId, withdrawAddress, amountLong);
			if (signature == null) throw new RuntimeException("出金记录Solana上链异常！");

			// 更新 SyncSolanaEntity 本地记录
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.SOLANA_WAIT);
		} catch (Exception e) {
			// TODO 标记 SyncSolana 处理失败，重试多次仍然失败后退回出金
			log.error("出金记录Solana上链异常！", e);
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.SOLANA_FAIL);
		}
		return true;
	}

	/**
	 * 跟单池创建
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	@Override
	public Boolean followPoolCreate(SyncSolanaEntity syncSolana, Boolean isRetry) {
		String signature = null;
		try {
			RpcClient rpcClient = SolanajConnectUtil.connectCustom(syncSolana.getNetwork());
			Account signer = SolanajUtil.walletPrivateKey();
			String tradeAccountId = String.valueOf(syncSolana.getTradeAccountId());

			// 校验是否有同账户的链上信息没有处理
			if (!isRetry) checkAccountIsUntreated(syncSolana.getTradeAccountId());

			// TODO 校验链上账户信息和链下账户信息是否一致

			// 同步链上扣款
			JSONObject createFollowJson = JSONObject.parseObject(syncSolana.getSyncInfoJson());
			String mainAccountId = createFollowJson.getString("mainAccountId");
			String followAccountId = createFollowJson.getString("followAccountId");
			String followPoolName = createFollowJson.getString("followPoolName");
			BigDecimal initialAmount = createFollowJson.getBigDecimal("initialAmount");
			BigDecimal followCreateFee = createFollowJson.getBigDecimal("followCreateFee");

			long initialAmountLong = initialAmount.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			long followCreateFeeLong = followCreateFee.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			signature = solanajFollowService.initFollowManage(rpcClient, syncSolana.getProgramId(), syncSolana.getMintAddress(), signer, syncSolana.getProtocolVaultAddress(), followPoolName,
				mainAccountId, followAccountId, initialAmountLong, followCreateFeeLong);
			if (signature == null) throw new RuntimeException("跟单池创建Solana上链异常！");

			// 更新 SyncSolanaEntity 本地记录
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.SOLANA_WAIT);
		} catch (Exception e) {
			log.error("跟单池创建Solana上链异常！", e);
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.ABNORMAL_RETRY);
		}
		return true;
	}

	/**
	 * 跟单池分发
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	@Override
	public Boolean followPoolDivvy(SyncSolanaEntity syncSolana, Boolean isRetry) {
		String signature = null;
		try {
			RpcClient rpcClient = SolanajConnectUtil.connectCustom(syncSolana.getNetwork());
			Account signer = SolanajUtil.walletPrivateKey();

			// 校验是否有同账户的链上信息没有处理
			if (!isRetry) checkAccountIsUntreated(syncSolana.getTradeAccountId());

			// TODO 校验链上账户信息和链下账户信息是否一致

			// 同步链上扣款
			JSONObject createFollowJson = JSONObject.parseObject(syncSolana.getSyncInfoJson());
			String mainAccountId = createFollowJson.getString("mainAccountId");
			String followAccountId = createFollowJson.getString("followAccountId");
			JSONObject accountDivvyMap = createFollowJson.getJSONObject("accountDivvyMap");
			BigDecimal divvyMoney = createFollowJson.getBigDecimal("divvyMoney");
			BigDecimal divvyShares = createFollowJson.getBigDecimal("divvyShares");
			BigDecimal profitSharing = createFollowJson.getBigDecimal("profitSharing");

			long divvyMoneyLong = divvyMoney.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			long divvySharesLong = divvyShares.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			long profitSharingLong = profitSharing.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			signature = solanajFollowService.followVaultDivvy(rpcClient, syncSolana.getProgramId(), syncSolana.getMintAddress(), signer, mainAccountId, followAccountId, accountDivvyMap, divvyMoneyLong, divvySharesLong, profitSharingLong);
			if (signature == null) throw new RuntimeException("跟单申购份额Solana上链异常！");

			// 更新 SyncSolanaEntity 本地记录
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.SOLANA_WAIT);
		} catch (Exception e) {
			log.error("跟单申购份额Solana上链异常！", e);
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.ABNORMAL_RETRY);
		}
		return true;
	}

	/**
	 * 跟单申购份额
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	@Override
	public Boolean followPurchaseShares(SyncSolanaEntity syncSolana, Boolean isRetry) {
		String signature = null;
		try {
			RpcClient rpcClient = SolanajConnectUtil.connectCustom(syncSolana.getNetwork());
			Account signer = SolanajUtil.walletPrivateKey();

			// 校验是否有同账户的链上信息没有处理
			if (!isRetry) checkAccountIsUntreated(syncSolana.getTradeAccountId());

			// TODO 校验链上账户信息和链下账户信息是否一致

			// 同步链上扣款
			JSONObject createFollowJson = JSONObject.parseObject(syncSolana.getSyncInfoJson());
			String tradeAccountId = createFollowJson.getString("tradeAccountId");
			String followAccountId = createFollowJson.getString("followAccountId");
			BigDecimal meonyAmount = createFollowJson.getBigDecimal("meonyAmount");
			BigDecimal sharePrice = createFollowJson.getBigDecimal("sharePrice");

			long meonyAmountLong = meonyAmount.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			long sharePriceLong = sharePrice.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			signature = solanajFollowService.purchaseShares(rpcClient, syncSolana.getProgramId(), syncSolana.getMintAddress(), signer, tradeAccountId, followAccountId, meonyAmountLong, sharePriceLong);
			if (signature == null) throw new RuntimeException("跟单申购份额Solana上链异常！");

			// 更新 SyncSolanaEntity 本地记录
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.SOLANA_WAIT);
		} catch (Exception e) {
			log.error("跟单申购份额Solana上链异常！", e);
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.ABNORMAL_RETRY);
		}
		return true;
	}

	/**
	 * 跟单赎回份额
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	@Override
	public Boolean followRedeemShares(SyncSolanaEntity syncSolana, Boolean isRetry) {
		String signature = null;
		try {
			RpcClient rpcClient = SolanajConnectUtil.connectCustom(syncSolana.getNetwork());
			Account signer = SolanajUtil.walletPrivateKey();

			// 校验是否有同账户的链上信息没有处理
			if (!isRetry) checkAccountIsUntreated(syncSolana.getTradeAccountId());

			// TODO 校验链上账户信息和链下账户信息是否一致

			// 同步链上扣款
			JSONObject createFollowJson = JSONObject.parseObject(syncSolana.getSyncInfoJson());
			String mainAccountId = createFollowJson.getString("mainAccountId");
			String tradeAccountId = createFollowJson.getString("tradeAccountId");
			String followAccountId = createFollowJson.getString("followAccountId");
			BigDecimal redeemMoney = createFollowJson.getBigDecimal("redeemMoney");
			BigDecimal sharePrice = createFollowJson.getBigDecimal("sharePrice");
			BigDecimal profitSharing = createFollowJson.getBigDecimal("profitSharing");

			long redeemMoneyLong = redeemMoney.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			long sharePriceLong = sharePrice.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			long profitSharingLong = profitSharing.multiply(new BigDecimal("10").pow(syncSolana.getMintDecimals())).setScale(0, RoundingMode.DOWN).longValueExact();
			signature = solanajFollowService.redeemShares(rpcClient, syncSolana.getProgramId(), syncSolana.getMintAddress(), signer, mainAccountId, tradeAccountId, followAccountId, redeemMoneyLong, sharePriceLong, profitSharingLong);
			if (signature == null) throw new RuntimeException("跟单赎回份额Solana上链异常！");

			// 更新 SyncSolanaEntity 本地记录
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.SOLANA_WAIT);
		} catch (Exception e) {
			log.error("跟单赎回份额Solana上链异常！", e);
			updateSyncSolana(syncSolana.getId(), signature, null, SyncSolanaStatus.ABNORMAL_RETRY);
		}
		return true;
	}


	/**
	 * 更新 SyncSolanaEntity 本地记录
	 * @param syncSolanaId
	 * @param signature
	 * @param pdaAddress
	 */
	private void updateSyncSolana(Long syncSolanaId, String signature, String pdaAddress, SyncSolanaStatus syncSolanaStatus) {
		// 修改 SyncSolanaEntity 本地记录
		SyncSolanaEntity syncSolanaEntity = new SyncSolanaEntity();
		syncSolanaEntity.setId(syncSolanaId);
		syncSolanaEntity.setSignature(signature);
		syncSolanaEntity.setPdaAddress(pdaAddress);
		syncSolanaEntity.setStatus(syncSolanaStatus);
		boolean syncSolanaSave = super.updateById(syncSolanaEntity);
	}

	/**
	 * 校验账户是否存在未处理的请求
	 * @param tradeAccountId
	 */
	private void checkAccountIsUntreated(Long tradeAccountId) {
		QueryWrapper<SyncSolanaEntity> queryWrapper = new QueryWrapper<>();
		queryWrapper.eq("trade_account_id", tradeAccountId);
		queryWrapper.eq("status", SyncSolanaStatus.ABNORMAL_RETRY.getCode());
		long count = super.count(queryWrapper);
		if (count > 0) throw new RuntimeException(tradeAccountId + "账户存在未处理的请求");
	}

}
