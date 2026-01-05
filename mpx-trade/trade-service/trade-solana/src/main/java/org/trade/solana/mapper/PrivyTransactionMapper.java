package org.trade.solana.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Select;
import org.trade.solana.entity.PrivyTransactionEntity;

import java.util.List;

/**
 * Privy 交易记录 Mapper
 */
@Mapper
public interface PrivyTransactionMapper extends BaseMapper<PrivyTransactionEntity> {

    /**
     * 查询所有不重复的目标地址（用于充值轮询）
     */
    @Select("SELECT DISTINCT to_address FROM trade_privy_transaction WHERE to_address IS NOT NULL AND to_address != ''")
    List<String> selectDistinctToAddresses();
}
