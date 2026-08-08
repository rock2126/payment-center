package org.trade.solana.entity;

import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;
import java.time.LocalTime;

/**
 * 出金自动审批策略（trade-core 管理后台维护，本服务只读）
 *
 * 用途：L1/L2 出金路由阈值与管理后台"自动放行额度"同源联动——
 * 单笔 < auto_approval_amount 的出金由 trade-core 自动放行并走 L1 热钱包；
 * >= 该值的出金经人工审批后走 L2 热钱包。管理后台改额度，路由自动跟随。
 */
@Data
@TableName("mullet_withdraw_auto_approval_strategy")
public class WithdrawAutoApprovalStrategyEntity implements Serializable {

    private static final long serialVersionUID = 1L;

    @TableId
    private Long id;

    /** 策略名称 */
    private String strategyName;

    /** 提现渠道编码，与 mullet_withdraw_audit.channel_code 对应 */
    private String channelCode;

    /** 渠道类型：10-链上提现，20-法币提现 */
    private Integer channelType;

    /** 自动放行（免人工审批）单笔额度上限 */
    private BigDecimal autoApprovalAmount;

    /** 自动审批生效时段 */
    private LocalTime approvalStartTime;

    /** 自动审批失效时段 */
    private LocalTime approvalEndTime;

    /** 状态：1-启用，0-停用 */
    private Integer status;
}
