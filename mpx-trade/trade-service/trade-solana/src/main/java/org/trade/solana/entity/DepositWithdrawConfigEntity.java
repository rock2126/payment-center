package org.trade.solana.entity;

import com.baomidou.mybatisplus.annotation.IdType;
import com.baomidou.mybatisplus.annotation.TableId;
import com.baomidou.mybatisplus.annotation.TableName;
import com.fasterxml.jackson.annotation.JsonFormat;
import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import lombok.Data;

import java.io.Serializable;
import java.math.BigDecimal;
import java.util.Date;

/**
 * 出入金币种配置 实体类（对应 mullet_deposit_withdraw_config）
 * 供 Cloudflare Worker 通过 HTTP 读取链/币种的合约、限额、费率、开关。
 *
 * @author trade-solana
 */
@Data
@TableName("mullet_deposit_withdraw_config")
public class DepositWithdrawConfigEntity implements Serializable {

	private static final long serialVersionUID = 1L;

	/** 主键（雪花/手工分配；JSON 以字符串输出，避免 JS 端精度丢失） */
	@JsonSerialize(using = ToStringSerializer.class)
	@TableId(value = "id", type = IdType.ASSIGN_ID)
	private Long id;

	/** 链网络：Ethereum / Tron / Solana */
	private String chainNetwork;
	/** 币种：USDC / USDT */
	private String currency;
	/** 币种图标 URL */
	private String icon;
	/** 合约地址 */
	private String contractAddress;
	/** 合约小数位 */
	private Integer contractDecimals;
	/** 展示小数位 */
	private Integer displayDecimals;
	/** 最低入金数量 */
	private BigDecimal minDepositAmount;
	/** 最低出金数量 */
	private BigDecimal minWithdrawAmount;
	/** 单笔最高出金数量（0=不限） */
	private BigDecimal maxWithdrawAmount;
	/** 出金服务费比例（如 0.010000 表示 1%） */
	private BigDecimal withdrawServiceFeeRate;
	/** 出金配置状态：1-开启 0-关闭 */
	private Integer withdrawStatus;
	/** 入金配置状态：1-开启 0-关闭 */
	private Integer depositStatus;

	/** 创建时间 */
	@JsonFormat(pattern = "yyyy-MM-dd HH:mm:ss")
	private Date createTime;
	/** 更新时间 */
	@JsonFormat(pattern = "yyyy-MM-dd HH:mm:ss")
	private Date updateTime;

}
