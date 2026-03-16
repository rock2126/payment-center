package org.trade.solana.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import org.apache.ibatis.annotations.Mapper;
import org.trade.solana.entity.TradeSolanaSyncEntity;

/**
 * trade_solana_sync 表 Mapper 接口
 */
@Mapper
public interface TradeSolanaSyncMapper extends BaseMapper<TradeSolanaSyncEntity> {
}
