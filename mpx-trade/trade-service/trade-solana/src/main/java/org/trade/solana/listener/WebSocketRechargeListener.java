package org.trade.solana.listener;

import lombok.extern.slf4j.Slf4j;
import org.p2p.solanaj.ws.SubscriptionWebSocketClient;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.event.EventListener;
import org.trade.solana.vo.AccountGroupSolanaVO;
import org.trade.solana.service.ISyncSolanaService;
import org.trade.solana.vo.TradeAccountPda;

import java.util.List;
import java.util.concurrent.ConcurrentHashMap;

/**
 * webSocket 充值监听
 */
@Slf4j
@Configuration
public class WebSocketRechargeListener {

	/** Solana WebSocket 连接 Map */
	public static ConcurrentHashMap<Long, SubscriptionWebSocketClient> wsClientMap = new ConcurrentHashMap<>();

	@Autowired
	private ISyncSolanaService syncSolanaService;

	/**
	 * 启动websocket充值监听
	 */
	@EventListener(ApplicationReadyEvent.class)
	public void initWebSocketRecharge () {
		log.info("Start Websocket Recharge Listener!");

		// 查询交易账户组Solana信息
		List<AccountGroupSolanaVO> accountGroupSolanaList = syncSolanaService.queryAccountGroupSolanaInfo(null);
//		Map<Long, List<AccountGroupSolanaVO>> groupSolanaMap = tradeAccountSolanaInfos.stream().collect(Collectors.groupingBy(AccountGroupSolanaVO::getAccountGroupId));

		// 创建 websocket 连接
		for (AccountGroupSolanaVO accountGroupSolana : accountGroupSolanaList){
			List<TradeAccountPda> tradeAccountPdas = syncSolanaService.queryTradeAccountPda(accountGroupSolana.getAccountGroupId());
			createWsConnect(accountGroupSolana, tradeAccountPdas);
		}

		log.info("Create All Websocket Conncet Success!");
	}

	/**
	 * 创建 websocket 连接并订阅
	 * @param accountGroupSolana
	 * @param tradeAccountPdas
	 */
	private static synchronized void createWsConnect(AccountGroupSolanaVO accountGroupSolana, List<TradeAccountPda> tradeAccountPdas) {
		try {
			// 创建 WebSocket 连接
			if (accountGroupSolana.getNetworkRpc() != null && accountGroupSolana.getNetworkWs() != null) {
				SubscriptionWebSocketClient wsClient = SubscriptionWebSocketClient.getExactPathInstance(accountGroupSolana.getNetworkWs());
				while (!wsClient.isOpen()) {
					try { Thread.sleep(100); } catch (InterruptedException e) { throw new RuntimeException(e); }
				}
				wsClientMap.put(accountGroupSolana.getAccountGroupId(), wsClient);

				// 订阅交易账户日志信息
				for (TradeAccountPda tradeAccountPda : tradeAccountPdas)
					if (tradeAccountPda.getPdaTokenAddress() != null && tradeAccountPda.getPdaTokenAddress().length() > 0)
						try {
							wsClient.logsSubscribe(tradeAccountPda.getPdaTokenAddress(), new RechargeNotificationEventListener(accountGroupSolana, tradeAccountPda.getAccountId(), tradeAccountPda.getPdaTokenAddress()));
							Thread.sleep(30);
						} catch (Exception e) { log.error(e.getMessage());}
				log.info("{} Subscribe All TradeAccount Log Success!", accountGroupSolana.getAccountGroupId());
			}
		} catch (RuntimeException e) {
			log.error("{} 创建 websocket 连接并订阅出现异常：", accountGroupSolana.getAccountGroupId(), e);
		}
	}
}
