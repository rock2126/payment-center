package org.trade.solana.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import org.apache.ibatis.annotations.Mapper;
import org.trade.solana.entity.CoboTransactionEntity;

/**
 * Cobo 交易记录 Mapper
 */
@Mapper
public interface CoboTransactionMapper extends BaseMapper<CoboTransactionEntity> {
}
