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

import com.baomidou.mybatisplus.core.metadata.IPage;
import com.baomidou.mybatisplus.extension.service.IService;
import org.trade.solana.entity.RechargeSolanaEntity;
import org.trade.solana.vo.RechargeSolanaVO;

import java.util.List;

/**
 * 监控Solana钱包充值 服务类
 *
 * @author BladeX
 * @since 2025-07-31
 */
public interface IRechargeSolanaService extends IService<RechargeSolanaEntity> {
	/**
	 * 自定义分页
	 *
	 * @param page
	 * @param rechargeSolana
	 * @return
	 */
	IPage<RechargeSolanaVO> selectRechargeSolanaPage(IPage<RechargeSolanaVO> page, RechargeSolanaVO rechargeSolana);

}
