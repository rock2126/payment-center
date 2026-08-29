package org.trade.solana.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import lombok.Data;
import org.trade.solana.enums.TradeSyncStatus;
import org.trade.solana.enums.TradeSyncType;

import java.io.Serializable;
import java.math.BigDecimal;
import java.util.Date;

/**
 * 交易信息 Solana 链上同步实体类
 * 
 * 对应表：trade_solana_sync
 * 
 * 这是新的上链同步表，由交易系统写入待上链记录，mpx-trade 扫描处理
 */
@Data
@TableName("trade_solana_sync")
public class TradeSolanaSyncEntity implements Serializable {

    private static final long serialVersionUID = 1L;

    /**
     * 主键
     */
    @JsonSerialize(using = ToStringSerializer.class)
    @TableId(value = "id", type = IdType.AUTO)
    private Long id;

    /**
     * 交易账户ID
     */
    @JsonSerialize(using = ToStringSerializer.class)
    private Long tradeAccountId;

    /**
     * 账户组ID
     */
    @JsonSerialize(using = ToStringSerializer.class)
    private Long accountGroupId;

    /**
     * 类型：10-成交记录, 20-修改保证金, 30-账户资金划转, 40-出金,
     * 50-返佣, 60-赠金, 70-法币入金, 80-法币出金, 90-资金调账
     */
    private TradeSyncType type;

    /**
     * memo日志（JSON格式）
     * 
     * 成交记录：oid, sym, dir, pnl, fee, pre, post, mar, tp, amt
     * 出金：pre, post, amt
     * 资金划转：pre, post, amt, to
     * 修改保证金：pre, post, mar, oid, sym
     */
    private String memoParam;

    /**
     * 关联信息（如：订单ID等）
     */
    private String correlation;

    /**
     * from 交易账户ID
     */
    @JsonSerialize(using = ToStringSerializer.class)
    private Long fromAccountId;

    /**
     * from 钱包地址
     */
    private String fromAddress;

    /**
     * to 交易账户ID
     */
    @JsonSerialize(using = ToStringSerializer.class)
    private Long toAccountId;

    /**
     * to 钱包地址
     */
    private String toAddress;

    /**
     * 金额
     */
    private BigDecimal amount;

    /**
     * 币种Key（如 SOL_USDC / ETH_USDT / TRON_USDT）
     */
    private String coinKey;

    /**
     * 链网络（Ethereum / Tron / Solana）
     */
    private String chainNetwork;

    /**
     * 币种合约地址
     */
    private String contractAddress;

    /**
     * 出金服务费（真实出金 = amount - serviceFee；MUSD 回收仍按 amount）
     */
    private BigDecimal serviceFee;

    /**
     * 交易签名（上链后回填）
     */
    private String signature;

    /**
     * 状态：10-初始化创建, 20-等待确认, 30-确认成功, 40-出金失败退款
     */
    private TradeSyncStatus status;

    /**
     * 交易费用（Gas费）
     */
    private BigDecimal fee;

    /**
     * 区块高度
     */
    private Long slot;

    /**
     * 错误信息
     */
    private String error;

    /**
     * 创建时间
     */
    private Date createTime;

    /**
     * 更新时间
     */
    private Date updateTime;

    /**
     * 完成时间
     */
    private Date finishTime;
}
