package org.trade.solana.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Select;
import org.trade.solana.entity.CoboTransactionEntity;

import java.util.List;

/**
 * Cobo 交易记录 Mapper
 */
@Mapper
public interface CoboTransactionMapper extends BaseMapper<CoboTransactionEntity> {

    /**
     * 查询所有不重复的目标地址（用于充值轮询）
     */
    @Select("SELECT DISTINCT to_address FROM trade_cobo_transaction WHERE to_address IS NOT NULL AND to_address != ''")
    List<String> selectDistinctToAddresses();
}
