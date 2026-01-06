package org.trade.solana.listener;

import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.JSONArray;
import com.alibaba.fastjson.JSONObject;
import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import lombok.extern.slf4j.Slf4j;
import org.p2p.solanaj.rpc.RpcClient;
import org.p2p.solanaj.rpc.RpcException;
import org.p2p.solanaj.rpc.types.ConfirmedTransaction;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.trade.solana.entity.SyncSolanaEntity;
import org.trade.solana.enums.SyncSolanaStatus;
import org.trade.solana.enums.SyncSolanaType;
import org.trade.solana.service.IPrivyTransactionService;
import org.trade.solana.service.ISyncSolanaService;
import org.trade.solana.utils.SolanajConnectUtil;

import java.math.BigDecimal;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * 确认交易定时监听
 */
@Slf4j
@Component
public class SyncSolanaInfoCron {

	@Autowired
	private ISyncSolanaService syncSolanaService;

	@Autowired
	private IPrivyTransactionService privyTransactionService;

	/**
	 * 待上链记录处理 定时监听
	 * 轮询 INIT_CREATE 状态的记录，调用统一的 syncToSolana 方法上链
	 */
	@Scheduled(cron = "0/10 * * * * ?")	// 从0秒开始，每隔10秒运行一次
	public void processPendingRecords() {
		// 查询待上链状态的记录（按ID升序，确保顺序）
		QueryWrapper<SyncSolanaEntity> queryWrapper = new QueryWrapper<>();
		queryWrapper.eq("status", SyncSolanaStatus.INIT_CREATE.getCode());
		queryWrapper.orderByAsc("id");
		queryWrapper.last("LIMIT 100");  // 每次最多处理100条
		List<SyncSolanaEntity> pendingList = syncSolanaService.list(queryWrapper);

		if (pendingList.isEmpty()) {
			return;
		}

		Set<Long> processedAccounts = new HashSet<>(); // 本批次已处理的账户
		Set<Long> blockedAccounts = new HashSet<>();   // 被阻塞的账户（有未处理的先序记录）
		int processSize = pendingList.size();
		int successSize = 0, skipSize = 0, failSize = 0;

		for (SyncSolanaEntity syncSolana : pendingList) {
			Long accountId = syncSolana.getTradeAccountId();
			
			// 跳过已被阻塞的账户
			if (blockedAccounts.contains(accountId)) {
				skipSize++;
				continue;
			}
			
			// 同一账户在本批次只处理一条（串行保证）
			if (processedAccounts.contains(accountId)) {
				skipSize++;
				continue;
			}

			try {
				// 调用统一的 syncToSolana 方法（内部会检查串行）
				Boolean syncBool = syncSolanaService.syncToSolana(syncSolana, false);
				if (syncBool) {
					successSize++;
					processedAccounts.add(accountId);
				} else {
					failSize++;
					blockedAccounts.add(accountId);
				}
			} catch (Exception e) {
				failSize++;
				blockedAccounts.add(accountId);
				log.error("{} 待上链记录处理失败", syncSolana.getId(), e);
			}
		}
		
		if (processSize > 0) {
			log.info("本次待上链记录处理总数：{}, 成功：{}, 跳过：{}, 失败：{}", 
				processSize, successSize, skipSize, failSize);
		}
	}

	/**
	 * SyncSolana 同步信息异常重试 定时监听
	 * 使用统一的 syncToSolana 方法处理所有类型
	 */
	@Scheduled(cron = "0/20 * * * * ?")	// 从0秒开始，每隔20秒运行一次
	public void syncSolanaAbnormalRetry(){
		// 查询异常重试状态的记录
		QueryWrapper<SyncSolanaEntity> queryWrapper = new QueryWrapper<>();
		queryWrapper.eq("status", SyncSolanaStatus.ABNORMAL_RETRY.getCode());
		queryWrapper.orderByAsc("id");
		List<SyncSolanaEntity> retryList = syncSolanaService.list(queryWrapper);

		Set<Long> abnormalSet = new HashSet<>(); // 异常用户ID（已处理过的）
		int retrySize = retryList.size();
		int successSize = 0, failSize = 0;
		for (SyncSolanaEntity syncSolana : retryList) {
			if (!abnormalSet.contains(syncSolana.getTradeAccountId())) {
				try {
					// 使用统一的 syncToSolana 方法处理所有类型
					Boolean syncBool = syncSolanaService.syncToSolana(syncSolana, true);
					if (syncBool) {
						successSize++;
					} else {
						failSize++;
						abnormalSet.add(syncSolana.getTradeAccountId());
					}
				} catch (Exception e) {
					failSize++;
					abnormalSet.add(syncSolana.getTradeAccountId());
					log.error("{} 同步信息异常重试失败", syncSolana.getId(), e);
				}
			} else {
				failSize++;
			}
		}
		if (retrySize > 0) log.info("本次同步信息异常重试总数：{}, 成功：{}, 失败：{}", retrySize, successSize, failSize);
	}

	/**
	 * 失败记录自动重置 定时任务
	 * 将 SOLANA_FAIL 状态的记录在一定时间后重置为 INIT_CREATE
	 * 重新进入待上链队列，以便重新提交
	 */
	@Scheduled(cron = "0 */10 * * * ?")	// 每10分钟执行一次
	public void resetFailedRecords() {
		// 查询失败状态且超过30分钟的记录
		QueryWrapper<SyncSolanaEntity> queryWrapper = new QueryWrapper<>();
		queryWrapper.eq("status", SyncSolanaStatus.SOLANA_FAIL.getCode());
		// 只重置更新时间超过30分钟的记录
		queryWrapper.apply("update_time < DATE_SUB(NOW(), INTERVAL 30 MINUTE)");
		queryWrapper.orderByAsc("id");
		List<SyncSolanaEntity> failedList = syncSolanaService.list(queryWrapper);

		int resetCount = 0;
		for (SyncSolanaEntity syncSolana : failedList) {
			try {
				// 重置为初始状态，重新进入待上链队列
				SyncSolanaEntity updateEntity = new SyncSolanaEntity();
				updateEntity.setId(syncSolana.getId());
				updateEntity.setStatus(SyncSolanaStatus.INIT_CREATE);
				// 清空之前的签名和错误信息
				updateEntity.setSignature(null);
				updateEntity.setError(null);
				boolean updated = syncSolanaService.updateById(updateEntity);
				if (updated) {
					resetCount++;
					log.warn("自动重置失败记录重新提交: id={}, tradeAccountId={}", 
						syncSolana.getId(), syncSolana.getTradeAccountId());
				}
			} catch (Exception e) {
				log.error("重置失败记录异常 ID: {}", syncSolana.getId(), e);
			}
		}
		if (resetCount > 0) log.info("本次重置失败记录数量：{}", resetCount);
	}

	/**
	 * Solana链上交易确认 定时监听
	 */
	@Scheduled(cron = "0/5 * * * * ?")	// 从0秒开始，每隔5秒运行一次
	public void confirmedTransaction(){
		List<Long> confirmedIds = new ArrayList<>();
		// 查询没有确认的交易
		QueryWrapper<SyncSolanaEntity> queryWrapper = new QueryWrapper<>();
		queryWrapper.eq("status", SyncSolanaStatus.SOLANA_WAIT.getCode());
		queryWrapper.ne("signature", "");
		List<SyncSolanaEntity> solanaList = syncSolanaService.list(queryWrapper);
		// 遍历查询交易 signature
		for (SyncSolanaEntity solanaEntity : solanaList) {
			try {
				// 修改 SyncSolanaEntity 记录
				String signature = solanaEntity.getSignature();
				// 使用配置的 Mainnet RPC（默认使用 Ankr，避免公共 RPC 限流）
				RpcClient rpcClient = SolanajConnectUtil.connectMainnet();
				ConfirmedTransaction transaction = rpcClient.getApi().getTransaction(signature);
				if (transaction != null && transaction.getMeta() != null) {
					SyncSolanaEntity syncSolanaUpdate = new SyncSolanaEntity();
					syncSolanaUpdate.setId(solanaEntity.getId());
					BigDecimal fee = new BigDecimal(transaction.getMeta().getFee());
					Long slot = transaction.getSlot();
					syncSolanaUpdate.setFee(fee);
					syncSolanaUpdate.setSlot(slot);
					if (transaction.getMeta().getErr() == null) {
						syncSolanaUpdate.setStatus(SyncSolanaStatus.SOLANA_SUCCESS);
						// 更新 trade_privy_transaction 表为成功
						try {
							privyTransactionService.confirmTransactionSuccess(signature, slot, fee);
						} catch (Exception e) {
							log.error("更新上链结果记录失败 signature: {}", signature, e);
						}
					} else {
						String errorMsg = transaction.getMeta().getErr().toString();
						syncSolanaUpdate.setError(errorMsg);
						syncSolanaUpdate.setStatus(SyncSolanaStatus.SOLANA_FAIL);
						log.error("{} 交易执行失败！", solanaEntity.getId());
						// 更新 trade_privy_transaction 表为失败
						try {
							privyTransactionService.confirmTransactionFailed(signature, errorMsg);
						} catch (Exception e) {
							log.error("更新上链结果记录失败 signature: {}", signature, e);
						}
					}
					boolean update = syncSolanaService.updateById(syncSolanaUpdate);
					if (!update) log.error("{} 确认交易保存失败!", solanaEntity.getId());
					else confirmedIds.add(solanaEntity.getId());

					// 更新 Solana 记录 Signature
					updateSignature(solanaEntity.getCorrelation(), signature, solanaEntity.getPdaAddress());
				}
			} catch (RpcException e) {
				log.error("{} 确认交易定时监听发生异常：", solanaEntity.getId(), e);
			}
		}
		if (confirmedIds.size() > 0) log.info("确认交易定时监听（{}）: {}", confirmedIds.size(), JSON.toJSONString(confirmedIds));
	}

	/**
	 * 更新 Solana 记录 Signature
	 * @param correlation
	 * @param signature
	 * @param pdaAddress
	 */
	private void updateSignature(String correlation, String signature, String pdaAddress) {
		try {
			if (JSON.isValidObject(correlation)) {
				JSONObject correlatio = JSONObject.parseObject(correlation);
				// 更新成交记录 signature
				if (correlatio.containsKey("tradeRecords")) {
					JSONArray tradeRecords = correlatio.getJSONArray("tradeRecords");
					for (int i = 0; i < tradeRecords.size(); i++) {
						Long tradeRecordId = tradeRecords.getLong(i);
						syncSolanaService.updateTradeRecordSignatureById(tradeRecordId, signature);
					}
				}
				// 更新持仓单 pdaAddress
				if (correlatio.containsKey("bagOrderId")) {
					Long bagOrderId = correlatio.getLong("bagOrderId");
					syncSolanaService.updateBagOrderPdaAddressById(bagOrderId, pdaAddress);
				}

				// 更新资金变更记录 signature
				if (correlatio.containsKey("moneyRecords")) {
					JSONArray moneyRecords = correlatio.getJSONArray("moneyRecords");
					for (int i = 0; i < moneyRecords.size(); i++) {
						Long moneyRecordId = moneyRecords.getLong(i);
						syncSolanaService.updateMoneyRecordSignatureById(moneyRecordId, signature);
					}
				}

				// 更新份额变更记录 signature
				if (correlatio.containsKey("followSharesRecords")) {
					JSONArray followSharesRecords = correlatio.getJSONArray("followSharesRecords");
					for (int i = 0; i < followSharesRecords.size(); i++) {
						Long followSharesRecordId = followSharesRecords.getLong(i);
						syncSolanaService.updateSharesRecordSignatureById(followSharesRecordId, signature);
					}
				}
			}
		} catch (Exception e) {
			throw new RuntimeException(e);
		}
	}
}
