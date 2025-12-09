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
import org.trade.solana.constant.SolanaMqConstant;

/**
 * Rabbit 消费者配置
 *
 * @author Chill
 */
@Configuration
public class RabbitListenerConfiguration {

	/**
	 * 交易记录Solana链队列
	 * @return
	 */
	@Bean
	public Queue tradeRecordSolanaQueue() {
		return new Queue(SolanaMqConstant.TRADE_RECORD_SOLANA_QUEUE, true);
	}

	/**
	 * 交易Solana交换机
	 * @return
	 */
	@Bean
	public DirectExchange tradeSolanaExchange() {
		return ExchangeBuilder.directExchange(SolanaMqConstant.TRADE_SOLANA_EXCHANGE).build();
	}

	/**
	 * 绑定交易Solana交换机和交易记录Solana链队列
	 * @return
	 */
	@Bean
	public Binding tradeRecordSolanaBinding() {
		return BindingBuilder.bind(tradeRecordSolanaQueue()).to(tradeSolanaExchange()).with(SolanaMqConstant.TRADE_RECORD_SOLANA_QUEUE);
	}
}
