package org.trade.solana.mapper;

import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;

/**
 * 上游提现申请 Mapper（只读；表由 trade-core 维护）
 */
public interface WithdrawAuditMapper {

    @Select("SELECT channel_code FROM mullet_withdraw_audit " +
            "WHERE money_transfer_id = #{moneyTransferId} LIMIT 1")
    String selectChannelCodeByMoneyTransferId(@Param("moneyTransferId") Long moneyTransferId);
}