package org.trade.solana.mapper;

import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import org.apache.ibatis.annotations.Mapper;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;
import org.trade.solana.entity.TradeSolanaSyncEntity;
import org.trade.solana.vo.AccountVO;

/**
 * trade_solana_sync 表 Mapper 接口
 */
@Mapper
public interface TradeSolanaSyncMapper extends BaseMapper<TradeSolanaSyncEntity> {

	@Select("SELECT a.* FROM trade_account a " +
		"WHERE a.type != '30' AND a.status = '1' AND a.is_deleted = 0 " +
		"AND a.pda_token_address = #{pdaTokenAddress}")
	AccountVO queryTradeAccount(@Param("pdaTokenAddress") String pdaTokenAddress);

	@Update("UPDATE trade_records SET signature = #{signature} WHERE id = #{id}")
	int updateTradeRecordSignatureById(@Param("id") Long id, @Param("signature") String signature);

	@Update("UPDATE trade_money_records SET signature = #{signature} WHERE id = #{id}")
	int updateMoneyRecordSignatureById(@Param("id") Long id, @Param("signature") String signature);

	@Update("UPDATE follow_shares_record SET signature = #{signature} WHERE id = #{id}")
	int updateSharesRecordSignatureById(@Param("id") Long id, @Param("signature") String signature);
}
