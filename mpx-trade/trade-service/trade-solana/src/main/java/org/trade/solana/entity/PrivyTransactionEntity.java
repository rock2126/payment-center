package org.trade.solana.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableField;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import lombok.Data;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.enums.PrivyTransactionType;

import java.io.Serializable;
import java.math.BigDecimal;

/**
 * Privy 交易记录实体类
 */
@Data
@TableName("privy_transaction")
public class PrivyTransactionEntity implements Serializable {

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
    private Long tradeAccountId;

    /**
     * 同步标识ID（上游传入，用于关联请求和响应）
     */
    private Long syncSolanaId;

    /**
     * 业务请求ID（用于幂等）
     */
    private String requestId;

    /**
     * Privy 交易ID
     */
    @TableField("privy_transaction_id")
    private String privyTransactionId;

    /**
     * 交易类型
     */
    private PrivyTransactionType type;

    /**
     * changeType: 1-充值, 2-提现, 3-消费, 4-退款
     */
    private Integer changeType;

    /**
     * 源地址
     */
    private String fromAddress;

    /**
     * 目标地址
     */
    private String toAddress;

    /**
     * 交易金额
     */
    private BigDecimal amount;

    /**
     * 代币类型
     */
    private String token;

    /**
     * 交易状态
     */
    private PrivyTransactionStatus status;

    /**
     * 链上交易哈希
     */
    private String txHash;

    /**
     * Solana 交易签名
     */
    private String signature;

    /**
     * MUSD 回收交易真实链上 hash（仅出金场景：用户 → MUSD 管理钱包），
     * 与出金本身（txHash/signature 记录的目标链出金交易）是两笔不同的链上交易
     */
    private String musdTxHash;

    /**
     * 手续费
     */
    private BigDecimal fee;

    /**
     * 确认数
     */
    private Integer confirmations;

    /**
     * 区块高度 (slot)
     */
    private Long slot;

    /**
     * 失败原因
     */
    private String failReason;

    /**
     * 区块浏览器链接
     */
    private String explorerUrl;

    /**
     * 重试次数
     */
    private Integer retryCount;

    /**
     * 关联信息（JSON格式，如关联的订单ID等）
     */
    private String correlation;

    /**
     * 备注
     */
    private String memo;

    /**
     * 创建时间（毫秒时间戳）
     */
    private Long createdAt;

    /**
     * 更新时间（毫秒时间戳）
     */
    private Long updatedAt;

    /**
     * 确认时间（毫秒时间戳）
     */
    private Long confirmedAt;
}
