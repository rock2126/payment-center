package org.trade.solana.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import org.trade.solana.entity.WithdrawAutoApprovalStrategyEntity;

/**
 * 出金自动审批策略 Mapper（只读；表由 trade-core 管理后台维护）
 */
public interface WithdrawAutoApprovalStrategyMapper extends BaseMapper<WithdrawAutoApprovalStrategyEntity> {
}
