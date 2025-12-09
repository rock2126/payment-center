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

import com.baomidou.mybatisplus.core.metadata.IPage;
import com.baomidou.mybatisplus.extension.service.impl.ServiceImpl;
import org.springframework.stereotype.Service;
import org.trade.solana.entity.RechargeSolanaEntity;
import org.trade.solana.mapper.RechargeSolanaMapper;
import org.trade.solana.service.IRechargeSolanaService;
import org.trade.solana.vo.RechargeSolanaVO;

import java.util.List;

/**
 * 监控Solana钱包充值 服务实现类
 *
 * @author BladeX
 * @since 2025-07-31
 */
@Service
public class RechargeSolanaServiceImpl extends ServiceImpl<RechargeSolanaMapper, RechargeSolanaEntity> implements IRechargeSolanaService {

	@Override
	public IPage<RechargeSolanaVO> selectRechargeSolanaPage(IPage<RechargeSolanaVO> page, RechargeSolanaVO rechargeSolana) {
		return page.setRecords(baseMapper.selectRechargeSolanaPage(page, rechargeSolana));
	}

}
