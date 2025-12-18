/**
 * BladeX Commercial License Agreement
 * Copyright (c) 2018-2099, https://bladex.cn. All rights reserved.
 * <p>
 * Use of this software is governed by the Commercial License Agreement
 * obtained after purchasing a license from BladeX.
 * <p>
 * 1. This software is for development use only under a valid license
 * from BladeX.
 * <p>
 * 2. Redistribution of this software's source code to any third party
 * without a commercial license is strictly prohibited.
 * <p>
 * 3. Licensees may copyright their own code but cannot use segments
 * from this software for such purposes. Copyright of this software
 * remains with BladeX.
 * <p>
 * Using this software signifies agreement to this License, and the software
 * must not be used for illegal purposes.
 * <p>
 * THIS SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY. The author is
 * not liable for any claims arising from secondary or illegal development.
 * <p>
 * Author: Chill Zhuang (bladejava@qq.com)
 */
package org.trade.solana.config;

import org.springframework.amqp.core.*;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.trade.solana.constant.TradeMqConstant;

/**
 * Rabbit 消费者配置
 *
 * @author Chill
 */
@Configuration
public class RabbitListenerConfiguration {

	/*********************************** Trade Solana 链信息 ***********************************/

	/**
	 * 交易记录Solana链队列
	 * @return
	 */
	@Bean
	public Queue tradeRecordSolanaQueue() {
		return new Queue(TradeMqConstant.TRADE_RECORD_SOLANA_QUEUE, true);
	}

	/**
	 * 交易Solana交换机
	 * @return
	 */
	@Bean
	public DirectExchange tradeSolanaExchange() {
		return ExchangeBuilder.directExchange(TradeMqConstant.TRADE_SOLANA_EXCHANGE).build();
	}

	/**
	 * 绑定交易Solana交换机和交易记录Solana链队列
	 * @return
	 */
	@Bean
	public Binding tradeRecordSolanaBinding() {
		return BindingBuilder.bind(tradeRecordSolanaQueue()).to(tradeSolanaExchange()).with(TradeMqConstant.TRADE_RECORD_SOLANA_QUEUE);
	}

	/*********************************** Cobo 资金变更请求 (上游 → mpx-trade) ***********************************/

	/**
	 * 资金变更队列（mpx-trade 消费）
	 */
	@Bean
	public Queue fundsChangeQueue() {
		return new Queue(TradeMqConstant.FUNDS_CHANGE_QUEUE, true);
	}

	/**
	 * 资金变更交换机
	 */
	@Bean
	public DirectExchange fundsChangeExchange() {
		return ExchangeBuilder.directExchange(TradeMqConstant.FUNDS_CHANGE_EXCHANGE).build();
	}

	/**
	 * 绑定资金变更交换机和队列
	 */
	@Bean
	public Binding fundsChangeBinding() {
		return BindingBuilder.bind(fundsChangeQueue()).to(fundsChangeExchange()).with(TradeMqConstant.FUNDS_CHANGE_ROUTING_KEY);
	}

	/*********************************** Cobo 资金状态回执 (mpx-trade → 上游) ***********************************/

	/**
	 * 资金状态回执队列（上游消费）
	 */
	@Bean
	public Queue fundsStatusQueue() {
		return new Queue(TradeMqConstant.FUNDS_STATUS_QUEUE, true);
	}

	/**
	 * 资金状态回执交换机
	 */
	@Bean
	public DirectExchange fundsStatusExchange() {
		return ExchangeBuilder.directExchange(TradeMqConstant.FUNDS_STATUS_EXCHANGE).build();
	}

	/**
	 * 绑定资金状态回执交换机和队列
	 */
	@Bean
	public Binding fundsStatusBinding() {
		return BindingBuilder.bind(fundsStatusQueue()).to(fundsStatusExchange()).with(TradeMqConstant.FUNDS_STATUS_ROUTING_KEY);
	}

	/*********************************** 充值回调 (mpx-trade → 上游) ***********************************/

	/**
	 * 充值回调队列（上游消费）- queue.wallet.recharge.callback
	 */
	@Bean
	public Queue rechargeCallbackQueue() {
		return new Queue(TradeMqConstant.RECHARGE_CALLBACK_QUEUE, true);
	}

	/**
	 * 充值回调交换机
	 */
	@Bean
	public DirectExchange rechargeCallbackExchange() {
		return ExchangeBuilder.directExchange(TradeMqConstant.RECHARGE_CALLBACK_EXCHANGE).build();
	}

	/**
	 * 绑定充值回调交换机和队列
	 */
	@Bean
	public Binding rechargeCallbackBinding() {
		return BindingBuilder.bind(rechargeCallbackQueue()).to(rechargeCallbackExchange()).with(TradeMqConstant.RECHARGE_CALLBACK_ROUTING_KEY);
	}
}
