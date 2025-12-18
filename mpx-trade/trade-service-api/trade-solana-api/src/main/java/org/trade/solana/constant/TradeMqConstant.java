package org.trade.solana.constant;

/**
 * Trade MQ 常量
 * 
 * 1. TRADE_SOLANA_*：把交易数据记录到区块链（不动钱），由 TradeRecordSolanaQueueHandler 处理
 * 2. FUNDS_CHANGE_*：通过 Cobo 实际转钱，由 FundsChangeQueueHandler 处理
 */
public class TradeMqConstant {

	/*********************************** Trade Solana 链信息（数据上链，不涉及资金转账） ***********************************/

	/** 交易Solana交换机 */
	public final static String TRADE_SOLANA_EXCHANGE = "tradeSolanaExchange";
	/** 交易记录Solana链队列 - 处理 SyncSolanaType: TRADE_RECORD, ADD_SUB_MARGIN, FOLLOW_* 等 */
	public final static String TRADE_RECORD_SOLANA_QUEUE = "queue.trade.record.solana";

	/*********************************** Cobo 资金变更请求 (上游 → mpx-trade)（实际资金转账） ***********************************/

	/** 资金变更交换机 */
	public final static String FUNDS_CHANGE_EXCHANGE = "fundsChangeExchange";
	/** 资金变更队列 - 处理 changeType: 1-充值, 2-提现, 3-消费, 4-退款 */
	public final static String FUNDS_CHANGE_QUEUE = "queue.funds.change.record";
	/** 资金变更路由键 */
	public final static String FUNDS_CHANGE_ROUTING_KEY = "funds.change.record";

	/*********************************** Cobo 资金状态回执 (mpx-trade → 上游) ***********************************/

	/** 资金状态交换机 */
	public final static String FUNDS_STATUS_EXCHANGE = "fundsStatusExchange";
	/** 资金状态回执队列 */
	public final static String FUNDS_STATUS_QUEUE = "queue.funds.status.receipt";
	/** 资金状态回执路由键 */
	public final static String FUNDS_STATUS_ROUTING_KEY = "funds.status.receipt";

	/*********************************** 充值回调 (mpx-trade → 上游) ***********************************/

	/** 充值回调交换机 */
	public final static String RECHARGE_CALLBACK_EXCHANGE = "rechargeCallbackExchange";
	/** 充值回调队列 */
	public final static String RECHARGE_CALLBACK_QUEUE = "queue.wallet.recharge.callback";
	/** 充值回调路由键 */
	public final static String RECHARGE_CALLBACK_ROUTING_KEY = "wallet.recharge.callback";

}
