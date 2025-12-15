package org.trade.solana.listener;

import com.alibaba.fastjson2.JSON;
import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import lombok.extern.slf4j.Slf4j;
import org.p2p.solanaj.rpc.types.ConfirmedTransaction;
import org.p2p.solanaj.rpc.types.TokenResultObjects;
import org.p2p.solanaj.ws.listeners.NotificationEventListener;
import org.springblade.core.tool.utils.SpringUtil;
import org.trade.solana.entity.RechargeSolanaEntity;
import org.trade.solana.entity.RedeemApplyEntity;
import org.trade.solana.vo.AccountGroupSolanaVO;
import org.trade.solana.enums.RechargeSolanaStatus;
import org.trade.solana.service.impl.RechargeSolanaServiceImpl;
import org.trade.solana.utils.SolanajConnectUtil;

import java.math.BigDecimal;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * 充值通知事件侦听器
 */
@Slf4j
public class RechargeNotificationEventListener implements NotificationEventListener {

	private final Long accountId;
	private final String pdaTokenAddress;
	private final AccountGroupSolanaVO accountGroupSolana;
	public RechargeNotificationEventListener(AccountGroupSolanaVO accountGroupSolana, Long accountId, String pdaTokenAddress) {
		this.accountGroupSolana = accountGroupSolana;
		this.accountId = accountId;
		this.pdaTokenAddress = pdaTokenAddress;
	}

	@Override
	public void onNotificationEvent(Object message) {
		log.info("---> {}", message);
		if (message == null) {
			log.warn("Received null data in onNotificationEvent");
			return;
		}
		if (!(message instanceof Map)) {
			log.warn("Received invalid data type in onNotificationEvent: " + message.getClass().getName());
			return;
		}

		Map<?, ?> rawMap = (Map<?, ?>) message;
		Map<String, Object> notificationData = new HashMap<>();
		for (Map.Entry<?, ?> entry : rawMap.entrySet()) {
			if (entry.getKey() instanceof String) {
				notificationData.put((String) entry.getKey(), entry.getValue());
			}
		}
		try {
			if (notificationData.get("signature") != null && notificationData.get("err") == null && notificationData.get("logs") != null) {
				String signature = (String) notificationData.get("signature");
				List<String> logs = null;
				Object logsObj = notificationData.get("logs");
				if (logsObj instanceof List<?>) logs = ((List<?>) logsObj).stream().filter(String.class::isInstance).map(String.class::cast).toList();
				// 日志第一行不等于 Program 6oCf4xzHD4VsWvMCwUermHnVFiQEHaCMKrKZru4gjfU6(智能合约地址) invoke [1]
				// 日志最后一行等于 Program 6oCf4xzHD4VsWvMCwUermHnVFiQEHaCMKrKZru4gjfU6(智能合约地址) success
				// 日志中不包含 "Program log: Instruction: MintTo" 铸币操作，只支持转账
				// 满足以上三个条件且账户金额是增加的，说明不是智能处理的转账成功记录，获取 signature 查询信息并添加充值
				if (logs != null && logs.size() > 0 && !logs.get(0).equals("Program " + accountGroupSolana.getProgramId() +  " invoke [1]")
					&& !logs.get(logs.size() - 1).equals("Program " + accountGroupSolana.getProgramId() +  " success")) {
					ConfirmedTransaction transaction = SolanajConnectUtil.connectCustom(accountGroupSolana.getNetworkRpc()).getApi().getTransaction(signature);
					if (transaction != null && transaction.getMeta() != null
						&& transaction.getMeta().getPostTokenBalances() != null && transaction.getMeta().getPostTokenBalances().size() > 0
						&& transaction.getMeta().getPreTokenBalances() != null && transaction.getMeta().getPreTokenBalances().size() > 0) {
						List<ConfirmedTransaction.TokenBalance> postTokenBalances = transaction.getMeta().getPostTokenBalances();
						List<ConfirmedTransaction.TokenBalance> preTokenBalances = transaction.getMeta().getPreTokenBalances();
						if (postTokenBalances.size() == 2 && preTokenBalances.size() == 2) {
							TokenResultObjects.TokenAmountInfo uiTokenAmountPost0 = postTokenBalances.get(0).getUiTokenAmount();
							TokenResultObjects.TokenAmountInfo uiTokenAmountPre0 = preTokenBalances.get(0).getUiTokenAmount();
							TokenResultObjects.TokenAmountInfo uiTokenAmountPost1 = postTokenBalances.get(1).getUiTokenAmount();
							TokenResultObjects.TokenAmountInfo uiTokenAmountPre1 = preTokenBalances.get(1).getUiTokenAmount();
							BigDecimal difference0 = new BigDecimal(uiTokenAmountPost0.getUiAmountString()).subtract(new BigDecimal(uiTokenAmountPre0.getUiAmountString()));
							BigDecimal difference1 = new BigDecimal(uiTokenAmountPost1.getUiAmountString()).subtract(new BigDecimal(uiTokenAmountPre1.getUiAmountString()));

							// 查询 signature 是否存在
							RechargeSolanaServiceImpl rechargeSolanaService = SpringUtil.getBean(RechargeSolanaServiceImpl.class);
							QueryWrapper<RechargeSolanaEntity> rechargeQw = new QueryWrapper<>();
							rechargeQw.eq("signature", signature);
							long count = rechargeSolanaService.count(rechargeQw);
							if (count == 0) {
								// 保存监控Solana钱包充值记录
								RechargeSolanaEntity rechargeSolana = new RechargeSolanaEntity();
								if (difference0.compareTo(BigDecimal.ZERO) > 0) {
									rechargeSolana.setMoney(difference0);
									rechargeSolana.setPreTokenBalances(new BigDecimal(uiTokenAmountPre0.getUiAmountString()));
									rechargeSolana.setPostTokenBalances(new BigDecimal(uiTokenAmountPost0.getUiAmountString()));
								} else if (difference1.compareTo(BigDecimal.ZERO) > 0) {
									rechargeSolana.setMoney(difference1);
									rechargeSolana.setPreTokenBalances(new BigDecimal(uiTokenAmountPre1.getUiAmountString()));
									rechargeSolana.setPostTokenBalances(new BigDecimal(uiTokenAmountPost1.getUiAmountString()));
								}
								rechargeSolana.setTradeAccountId(accountId);
								rechargeSolana.setAccountGroupId(accountGroupSolana.getAccountGroupId());
								rechargeSolana.setNetworkRpc(accountGroupSolana.getNetworkRpc());
								rechargeSolana.setNetworkWs(accountGroupSolana.getNetworkWs());
								rechargeSolana.setProgramId(accountGroupSolana.getProgramId());
								rechargeSolana.setMintAddress(accountGroupSolana.getMintAddress());
								rechargeSolana.setMintDecimals(uiTokenAmountPost0.getDecimals());
								rechargeSolana.setSignature(signature);
								rechargeSolana.setStatus(RechargeSolanaStatus.LISTENER_CREATE);

								boolean save = rechargeSolanaService.save(rechargeSolana);
								if (!save) { log.error("监控Solana钱包充值记录失败! {}", JSON.toJSONString(rechargeSolana)); }
							} else log.error("重复的signature：{}", signature);
						}
					}
					// 铸币操作, 不计入充值
					// if (logs.contains("Program log: Instruction: MintTo")) log.error("MintTo 铸币操作, 不计入充值 [{}]", signature);
				}
			}
		} catch (Exception e) {
			log.error("--->: {}", message);
			log.error("交易账户Solana日志监听异常：", e);
		}
	}
}
