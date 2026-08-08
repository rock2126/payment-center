package org.trade.solana.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.trade.solana.entity.WithdrawAutoApprovalStrategyEntity;

import java.util.List;

/**
 * 出金自动审批策略 Mapper（只读；表由 trade-core 管理后台维护）
 */
public interface WithdrawAutoApprovalStrategyMapper extends BaseMapper<WithdrawAutoApprovalStrategyEntity> {

    @Select("SELECT * FROM mullet_withdraw_auto_approval_strategy " +
	    "WHERE channel_code = #{channelCode} AND channel_type = 10 AND status = 1 " +
	    "AND ((approval_start_time <= approval_end_time AND CURTIME() BETWEEN approval_start_time AND approval_end_time) " +
	    "OR (approval_start_time > approval_end_time AND (CURTIME() >= approval_start_time OR CURTIME() <= approval_end_time))) " +
	    "ORDER BY id DESC LIMIT 1")
    WithdrawAutoApprovalStrategyEntity selectActiveOnChainByChannel(@Param("channelCode") String channelCode);

    @Select("SELECT * FROM mullet_withdraw_auto_approval_strategy " +
	    "WHERE channel_type = 10 AND status = 1 " +
	    "AND ((approval_start_time <= approval_end_time AND CURTIME() BETWEEN approval_start_time AND approval_end_time) " +
	    "OR (approval_start_time > approval_end_time AND (CURTIME() >= approval_start_time OR CURTIME() <= approval_end_time)))")
    List<WithdrawAutoApprovalStrategyEntity> selectActiveOnChainStrategies();
}
