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
package org.trade.solana.service;

import com.alibaba.fastjson.JSONArray;
import com.baomidou.mybatisplus.core.metadata.IPage;
import com.baomidou.mybatisplus.extension.service.IService;
import org.trade.solana.entity.SyncSolanaEntity;
import org.trade.solana.vo.AccountGroupSolanaVO;
import org.trade.solana.vo.AccountVO;
import org.trade.solana.vo.SyncSolanaVO;
import org.trade.solana.vo.TradeAccountPda;

import java.util.List;

/**
 * 交易信息Solana链上同步 服务类
 *
 * @author BladeX
 * @since 2025-07-25
 */
public interface ISyncSolanaService extends IService<SyncSolanaEntity> {

	// ==================== 统一上链方法 ====================

	/**
	 * 统一上链处理 - 所有业务类型使用相同流程
	 * Java 侧不构造交易，只传递 memo 内容给 backend
	 * backend 负责：查找钱包 → 构造 Memo 指令 → Privy 签名 → 发送到 Solana
	 * 
	 * @param entity 待上链记录
	 * @param isRetry 是否为重试（重试时不检查串行）
	 * @return 是否成功
	 */
	Boolean syncToSolana(SyncSolanaEntity entity, Boolean isRetry);

	/**
	 * 检查账户是否存在未处理的先序记录（串行保证）
	 * @param tradeAccountId 交易账户ID
	 * @param currentId 当前记录ID
	 * @throws RuntimeException 如果存在未处理的先序记录
	 */
	void checkAccountIsUntreated(Long tradeAccountId, Long currentId);

	// ==================== 分页查询 ====================

	/**
	 * 自定义分页
	 *
	 * @param page
	 * @param syncSolana
	 * @return
	 */
	IPage<SyncSolanaVO> selectSyncSolanaPage(IPage<SyncSolanaVO> page, SyncSolanaVO syncSolana);

	/**
	 * 根据交易账户PDA查询交易账户
	 * @param pdaTokenAddress
	 * @return
	 */
	AccountVO queryTradeAccount(String pdaTokenAddress);

	/**
	 * 查询交易账户PDA
	 * @param accountGroupId
	 * @return
	 */
	List<TradeAccountPda> queryTradeAccountPda(Long accountGroupId);

	/**
	 * 查询交易账户组Solana信息
	 * @param accountGroupId
	 * @return
	 */
	List<AccountGroupSolanaVO> queryAccountGroupSolanaInfo(Long accountGroupId);

	/**
	 * 更新 BagOrder 持仓单 pdaAddress
	 * @param id
	 * @param pdaAddress
	 * @return
	 */
	int updateBagOrderPdaAddressById(Long id, String pdaAddress);

	/**
	 * 更新 TradeRecords 成交记录 signature
	 * @param id
	 * @param signature
	 * @return
	 */
	int updateTradeRecordSignatureById(Long id, String signature);

	/**
	 * 更新 MoneyRecords 资金流水 signature
	 * @param id
	 * @param signature
	 * @return
	 */
	int updateMoneyRecordSignatureById(Long id, String signature);

	/**
	 * 更新份额变更记录 signature
	 * @param id
	 * @param signature
	 * @return
	 */
	int updateSharesRecordSignatureById(Long id, String signature);

	/**
	 * 成交记录Solana上链
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	Boolean tradeRecordSolana(SyncSolanaEntity syncSolana, Boolean isRetry);

	/**
	 * 追加减少保证金Solana上链
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	Boolean addSubMarginSolana(SyncSolanaEntity syncSolana, Boolean isRetry);

	/**
	 * 出金记录Solana上链
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	Boolean withdrawSolana(SyncSolanaEntity syncSolana, Boolean isRetry);

	/**
	 * 跟单池创建
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	Boolean followPoolCreate(SyncSolanaEntity syncSolana, Boolean isRetry);

	/**
	 * 跟单池分发
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	Boolean followPoolDivvy(SyncSolanaEntity syncSolana, Boolean isRetry);

	/**
	 * 跟单申购份额
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	Boolean followPurchaseShares(SyncSolanaEntity syncSolana, Boolean isRetry);

	/**
	 * 跟单赎回份额
	 * @param syncSolana
	 * @param isRetry
	 * @return
	 */
	Boolean followRedeemShares(SyncSolanaEntity syncSolana, Boolean isRetry);
}
