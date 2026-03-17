package org.trade.solana.listener;

import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.JSONObject;
import com.rabbitmq.client.Channel;
import lombok.extern.slf4j.Slf4j;
import org.springframework.amqp.core.Message;
import org.springframework.amqp.rabbit.annotation.RabbitHandler;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;
import org.trade.solana.constant.TradeMqConstant;
import org.trade.solana.entity.SyncSolanaEntity;
import org.trade.solana.enums.SyncSolanaType;
import org.trade.solana.service.ISyncSolanaService;

import java.io.IOException;

/**
 * 交易记录Solana链 处理器
 *
 * @author yangkai.shen
 */
@Slf4j
// @Component  // MQ 已废弃，禁用
// @RabbitListener(queues = TradeMqConstant.TRADE_RECORD_SOLANA_QUEUE)
public class TradeRecordSolanaQueueHandler {

	@Autowired
	private ISyncSolanaService syncSolanaService;

	/**
	 * 监听交易记录Solana链队列消息
	 * @param messageParams
	 * @param message
	 * @param channel
	 */
	@RabbitHandler
	public void tradeSolanaHandlerManualAck(String messageParams, Message message, Channel channel) {
		//  如果手动ACK,消息会被监听消费,但是消息在队列中依旧存在,如果 未配置 acknowledge-mode 默认是会在消费完毕后自动ACK掉
		final long deliveryTag = message.getMessageProperties().getDeliveryTag();
		try {
			log.warn("交易记录Solana链队列，手动ACK，接收消息：{}", messageParams);
			Boolean syncBool = true;
			if (JSON.isValidObject(messageParams)) {
				SyncSolanaEntity syncSolana = JSONObject.parseObject(messageParams, SyncSolanaEntity.class);
				// TODO 查询有异常的账户暂停同步
				if (syncSolana.getType() == SyncSolanaType.TRADE_RECORD) {
					syncBool = syncSolanaService.tradeRecordSolana(syncSolana, false);
				} else if (syncSolana.getType() == SyncSolanaType.ADD_SUB_MARGIN) {
					syncBool = syncSolanaService.addSubMarginSolana(syncSolana, false);
				} else if (syncSolana.getType() == SyncSolanaType.WITHDRAW) {
					syncBool = syncSolanaService.withdrawSolana(syncSolana, false);
				} else if (syncSolana.getType() == SyncSolanaType.FOLLOW_POOL_INIT) {
					syncBool = syncSolanaService.followPoolCreate(syncSolana, false);
				} else if (syncSolana.getType() == SyncSolanaType.FOLLOW_POOL_DIVVY) {
					syncBool = syncSolanaService.followPoolDivvy(syncSolana, false);
				} else if (syncSolana.getType() == SyncSolanaType.FOLLOW_PURCHASE_SHARES) {
					syncBool = syncSolanaService.followPurchaseShares(syncSolana, false);
				} else if (syncSolana.getType() == SyncSolanaType.FOLLOW_REDEEM_SHARES) {
					syncBool = syncSolanaService.followRedeemShares(syncSolana, false);
				}
			}
			// 通知 MQ 消息已被成功消费,可以ACK了
			channel.basicAck(deliveryTag, false);
		} catch (IOException e) {
			log.error("异常 Exception: ", e);
			try {
				// 处理失败,重新压入MQ
				channel.basicRecover();
			} catch (IOException e1) {
				log.error("异常 Exception: ", e1);
			}
		}
	}
}
