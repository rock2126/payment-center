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
package org.trade.solana.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import com.baomidou.mybatisplus.core.metadata.IPage;
import org.trade.solana.entity.SyncSolanaEntity;
import org.trade.solana.vo.AccountGroupSolanaVO;
import org.trade.solana.vo.AccountVO;
import org.trade.solana.vo.SyncSolanaVO;
import org.trade.solana.vo.TradeAccountPda;

import java.util.List;

/**
 * 交易信息Solana链上同步 Mapper 接口
 *
 * @author BladeX
 * @since 2025-07-25
 */
public interface SyncSolanaMapper extends BaseMapper<SyncSolanaEntity> {

	/**
	 * 自定义分页
	 *
	 * @param page
	 * @param syncSolana
	 * @return
	 */
	List<SyncSolanaVO> selectSyncSolanaPage(IPage page, SyncSolanaVO syncSolana);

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
}
