package org.trade.solana.service.impl;

import com.baomidou.mybatisplus.extension.service.impl.ServiceImpl;
import org.springframework.stereotype.Service;
import org.trade.solana.entity.DepositWithdrawConfigEntity;
import org.trade.solana.mapper.DepositWithdrawConfigMapper;
import org.trade.solana.service.IDepositWithdrawConfigService;

/**
 * 出入金币种配置 服务实现类
 *
 * @author trade-solana
 */
@Service
public class DepositWithdrawConfigServiceImpl
	extends ServiceImpl<DepositWithdrawConfigMapper, DepositWithdrawConfigEntity>
	implements IDepositWithdrawConfigService {
}
