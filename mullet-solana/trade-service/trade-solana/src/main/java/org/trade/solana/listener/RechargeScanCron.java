package org.trade.solana.listener;

import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.trade.solana.service.ISyncSolanaService;
import org.trade.solana.vo.AccountGroupSolanaVO;
import org.trade.solana.vo.TradeAccountPda;

import java.util.List;

/**
 * 充值链上扫描
 */
@Slf4j
@Component
public class RechargeScanCron {

	@Autowired
	private ISyncSolanaService syncSolanaService;

	/**
	 * 充值链上扫描
	 */
	@Scheduled(cron = "0/20 * * * * ?")	// 从0秒开始，每隔20秒运行一次
	public void RechargeWsStatus(){
		WebSocketRechargeListener.wsClientMap.keySet().forEach(accountGroupId -> {
			if (!WebSocketRechargeListener.wsClientMap.get(accountGroupId).isOpen()) {
				log.info("accountGroupId: {}, isOpen: {}", accountGroupId.toString(), WebSocketRechargeListener.wsClientMap.get(accountGroupId).isOpen());

				List<AccountGroupSolanaVO> accountGroupSolanaList = syncSolanaService.queryAccountGroupSolanaInfo(accountGroupId);
				WebSocketRechargeListener.wsClientMap.get(accountGroupId).reconnect();
				// 重新订阅交易账户日志信息
				List<TradeAccountPda> tradeAccountPdas = syncSolanaService.queryTradeAccountPda(accountGroupId);
				for (TradeAccountPda tradeAccountPda : tradeAccountPdas)
					if (tradeAccountPda.getPdaTokenAddress() != null && tradeAccountPda.getPdaTokenAddress().length() > 0)
						try {
							WebSocketRechargeListener.wsClientMap.get(accountGroupId).logsSubscribe(tradeAccountPda.getPdaTokenAddress(), new RechargeNotificationEventListener(accountGroupSolanaList.get(0), tradeAccountPda.getAccountId(), tradeAccountPda.getPdaTokenAddress()));
							Thread.sleep(30);
						} catch (Exception e) { log.error(e.getMessage());}
				log.info("{} Subscribe All TradeAccount Log Success!", WebSocketRechargeListener.wsClientMap.get(accountGroupId));
			}
		});
	}

	/**
	 * 充值链上扫描
	 */
//	@Scheduled(cron = "0/10 * * * * ?")	// 从0秒开始，每隔10秒运行一次
//	public void RechargeBlockchainScan(){
//		// 获取需要扫描的PDA钱包地址
//		// 查询交易账户组Solana信息
//		List<AccountGroupSolanaVO> accountGroupSolanaList = syncSolanaService.queryAccountGroupSolanaInfo(null);
//
//		// 创建 websocket 连接
//		for (AccountGroupSolanaVO accountGroupSolana : accountGroupSolanaList){
//			List<TradeAccountPda> tradeAccountPdas = syncSolanaService.queryTradeAccountPda(accountGroupSolana.getAccountGroupId());
//			for (TradeAccountPda tradeAccountPda : tradeAccountPdas){
//				try {
//					RpcClient rpcClient = SolanajConnectUtil.connectCustom(accountGroupSolana.getNetworkRpc());
//					List<SignatureInformation> signaturesForAddress = rpcClient.getApi().getSignaturesForAddress(new PublicKey(tradeAccountPda.getPdaTokenAddress()), 10, Commitment.FINALIZED);
//					for (SignatureInformation signatureInformation : signaturesForAddress){
//						signatureInformation.getMemo().toString();
//					}
//				} catch (RpcException e) {
//					throw new RuntimeException(e);
//				}
//			}
//		}
//	}
}
