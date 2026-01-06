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
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.service.IPrivyTransactionService;
import org.trade.solana.service.ISolanajFollowService;
import org.trade.solana.vo.AccountGroupSolanaVO;
import org.trade.solana.vo.privy.SolanaMemoRequest;
import org.trade.solana.vo.privy.SolanaMemoResponse;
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
import java.util.Arrays;
import java.util.List;

import lombok.extern.slf4j.Slf4j;

/**
 * 交易信息Solana链上同步 服务实现类
 *
 * @author BladeX
 * @since 2025-07-25
 */
@Slf4j
@Service
public class SyncSolanaServiceImpl extends ServiceImpl<SyncSolanaMapper, SyncSolanaEntity> implements ISyncSolanaService {

	@Autowired
	private ISolanajTradeService solanajTradeService;
	@Autowired
	private ISolanajFollowService solanajFollowService;
	@Autowired
	private ICfWorkersApiService cfWorkersApiService;
	@Autowired
	private IPrivyTransactionService privyTransactionService;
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
			// 使用配置的 Mainnet RPC
			RpcClient rpcClient = SolanajConnectUtil.connectMainnet();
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
			// 使用配置的 Mainnet RPC
			RpcClient rpcClient = SolanajConnectUtil.connectMainnet();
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
			// 使用配置的 Mainnet RPC
			RpcClient rpcClient = SolanajConnectUtil.connectMainnet();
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
			// 使用配置的 Mainnet RPC
			RpcClient rpcClient = SolanajConnectUtil.connectMainnet();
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
			// 使用配置的 Mainnet RPC
			RpcClient rpcClient = SolanajConnectUtil.connectMainnet();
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
			// 使用配置的 Mainnet RPC
			RpcClient rpcClient = SolanajConnectUtil.connectMainnet();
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
			// 使用配置的 Mainnet RPC
			RpcClient rpcClient = SolanajConnectUtil.connectMainnet();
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

	/**
	 * 校验账户是否存在未处理的请求（增强版：支持串行处理校验）
	 * 确保同一账户的上链请求按顺序处理
	 * @param tradeAccountId 交易账户ID
	 * @param currentId 当前记录ID
	 */
	@Override
	public void checkAccountIsUntreated(Long tradeAccountId, Long currentId) {
		// 检查是否有ID更小且未完成的记录（确保串行处理）
		// 文档要求：status != SOLANA_SUCCESS 的都算未完成
		QueryWrapper<SyncSolanaEntity> pendingWrapper = new QueryWrapper<>();
		pendingWrapper.eq("trade_account_id", tradeAccountId);
		pendingWrapper.lt("id", currentId);
		pendingWrapper.ne("status", SyncSolanaStatus.SOLANA_SUCCESS.getCode());
		long pendingCount = super.count(pendingWrapper);
		if (pendingCount > 0) {
			throw new RuntimeException(tradeAccountId + " 账户存在ID更小的待处理请求，需等待处理完成");
		}
	}

	/** Solana memo 最大字节数限制 */
	private static final int SOLANA_MEMO_MAX_BYTES = 566;

	/**
	 * 统一的 Solana 上链方法（通过 backend API）
	 * Java 端不构造交易，只传递 tradeAccountId 和 memo 给 backend
	 * backend 负责：查找钱包 -> 构造 Memo 指令 -> Privy 签名 -> 发送上链
	 *
	 * @param entity 上链记录实体
	 * @param isRetry 是否为重试
	 * @return 是否成功发送请求
	 */
	@Override
	public Boolean syncToSolana(SyncSolanaEntity entity, Boolean isRetry) {
		String signature = null;
		try {
			// 1. 非重试场景下，校验串行处理
			if (!isRetry) {
				checkAccountIsUntreated(entity.getTradeAccountId(), entity.getId());
			}

			// 2. 构建 backend API 请求，并压缩 memo
			String originalMemo = entity.getSyncInfoJson();
			String compressedMemo = compressMemoIfNeeded(originalMemo);
			int originalBytes = originalMemo != null ? originalMemo.getBytes(java.nio.charset.StandardCharsets.UTF_8).length : 0;
			int compressedBytes = compressedMemo != null ? compressedMemo.getBytes(java.nio.charset.StandardCharsets.UTF_8).length : 0;
			log.info("Memo 压缩: id={}, 原始={}字节, 压缩后={}字节", entity.getId(), originalBytes, compressedBytes);
			
			SolanaMemoRequest request = new SolanaMemoRequest();
			request.setTradeAccountId(entity.getTradeAccountId());
			request.setMemo(compressedMemo);
			request.setType(entity.getType() != null ? entity.getType().name() : null);
			request.setCorrelation(entity.getCorrelation());

			// 3. 调用 backend API（backend 负责构造交易、签名、发送）
			SolanaMemoResponse response = cfWorkersApiService.sendMemoTransaction(request);

			// 4. 处理响应
			if (response != null && response.getSuccess()) {
				signature = response.getSignature();
				// 更新状态为等待确认
				updateSyncSolana(entity.getId(), signature, null, SyncSolanaStatus.SOLANA_WAIT);
				log.debug("Solana memo 上链请求发送成功，tradeAccountId: " + entity.getTradeAccountId() + ", signature: " + signature);
				
				// 5. 写入上链结果记录表 trade_privy_transaction（PENDING 状态）
				try {
					String fromAddress = response.getFromAddress();  // backend 返回的钱包地址
					privyTransactionService.createMemoTransaction(
						entity.getId(),
						entity.getTradeAccountId(),
						signature,
						fromAddress,
						entity.getSyncInfoJson(),
						entity.getCorrelation()
					);
				} catch (Exception e) {
					// 写入记录表失败不影响上链流程
					log.error("写入上链结果记录失败，syncSolanaId: " + entity.getId() + ", signature: " + signature, e);
				}
				return true;
			} else {
				// API 调用失败
				String error = response != null ? response.getError() : "未知错误";
				log.error("Solana memo 上链请求失败，tradeAccountId: " + entity.getTradeAccountId() + ", error: " + error);
				updateSyncSolana(entity.getId(), null, null, SyncSolanaStatus.ABNORMAL_RETRY);
				return false;
			}

		} catch (RuntimeException e) {
			// 串行检查失败 - 只记录日志，不改变状态，返回 false 跳过
			if (e.getMessage() != null && e.getMessage().contains("待处理请求")) {
				log.debug("串行检查未通过，跳过 tradeAccountId: " + entity.getTradeAccountId() + ", id: " + entity.getId());
				return false;  // 返回 false，但不改变状态
			}
			// 其他运行时异常 - 标记为异常重试
			log.error("Solana memo 上链异常，tradeAccountId: " + entity.getTradeAccountId() + ", error: " + e.getMessage(), e);
			updateSyncSolana(entity.getId(), signature, null, SyncSolanaStatus.ABNORMAL_RETRY);
			return false;
		} catch (Exception e) {
			log.error("Solana memo 上链异常，tradeAccountId: " + entity.getTradeAccountId() + ", error: " + e.getMessage(), e);
			updateSyncSolana(entity.getId(), signature, null, SyncSolanaStatus.ABNORMAL_RETRY);
			return false;
		}
	}

	/**
	 * 压缩 memo 以确保不超过 Solana memo 限制（566 字节）
	 * 主要策略：
	 * 1. 如果 memo 已经小于限制，直接返回
	 * 2. 优先完全移除 trade_record 字段（占空间最大，包含中文详细记录）
	 * 3. 如果还是太大，逐步剔除其他非核心字段
	 *
	 * @param originalMemo 原始 memo JSON 字符串
	 * @return 压缩后的 memo
	 */
	private String compressMemoIfNeeded(String originalMemo) {
		if (originalMemo == null || originalMemo.isEmpty()) {
			return originalMemo;
		}

		// 检查原始大小
		int originalBytes = originalMemo.getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
		if (originalBytes <= SOLANA_MEMO_MAX_BYTES) {
			return originalMemo;
		}

		log.info("Memo 超过限制，原始大小: {} 字节，开始压缩...", originalBytes);

		try {
			JSONObject json = JSONObject.parseObject(originalMemo);

			// 第1步：直接移除 trade_record（最占空间的字段，包含中文详细交易记录如"【TradeAccount Before】..."）
			if (json.containsKey("trade_record")) {
				json.remove("trade_record");
				String compressed = json.toJSONString();
				int compressedBytes = compressed.getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
				log.info("Memo 压缩（移除 trade_record），新大小: {} 字节", compressedBytes);
				if (compressedBytes <= SOLANA_MEMO_MAX_BYTES) {
					return compressed;
				}
			}

			String compressed = json.toJSONString();
			int compressedBytes = compressed.getBytes(java.nio.charset.StandardCharsets.UTF_8).length;

			// 第2步：如果还是太大，移除更多非核心字段
			String[] fieldsToRemove = {"inventory_fee", "transaction_fee", "base_margin", "margin_type", "order_mode", "order_margin"};
			for (String field : fieldsToRemove) {
				if (json.containsKey(field)) {
					json.remove(field);
				}
				compressed = json.toJSONString();
				compressedBytes = compressed.getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
				if (compressedBytes <= SOLANA_MEMO_MAX_BYTES) {
					log.info("Memo 压缩成功（移除 {}），新大小: {} 字节", field, compressedBytes);
					return compressed;
				}
			}

			if (compressedBytes <= SOLANA_MEMO_MAX_BYTES) {
				return compressed;
			}

			// 最后手段：只保留核心字段
			log.warn("Memo 压缩后仍超限: {} 字节，将进行最小化", compressedBytes);
			JSONObject minimalJson = new JSONObject();
			String[] coreFields = {"symbol", "bagOrderId", "buy_or_sell", "order_volume", "profit", "margin", "trade_fee", "start_price", "leverage_multiple"};
			for (String field : coreFields) {
				if (json.containsKey(field)) {
					minimalJson.put(field, json.get(field));
				}
			}
			compressed = minimalJson.toJSONString();
			compressedBytes = compressed.getBytes(java.nio.charset.StandardCharsets.UTF_8).length;
			log.info("Memo 最小化压缩，新大小: {} 字节", compressedBytes);
			return compressed;

		} catch (Exception e) {
			log.error("压缩 memo 失败: {}", e.getMessage());
			// 解析失败时，尝试简单截断
			return originalMemo.substring(0, Math.min(originalMemo.length(), 500));
		}
	}

}
