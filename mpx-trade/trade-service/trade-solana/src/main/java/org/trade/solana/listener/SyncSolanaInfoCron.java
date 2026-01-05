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
	 * 将 SOLANA_FAIL 状态的记录在一定时间后重置为 ABNORMAL_RETRY
	 * 以便重新尝试上链
	 */
	@Scheduled(cron = "0 0/5 * * * ?")	// 每5分钟执行一次
	public void resetFailedRecords() {
		// 查询失败状态且超过5分钟的记录
		QueryWrapper<SyncSolanaEntity> queryWrapper = new QueryWrapper<>();
		queryWrapper.eq("status", SyncSolanaStatus.SOLANA_FAIL.getCode());
		// 只重置更新时间超过5分钟的记录
		queryWrapper.apply("update_time < DATE_SUB(NOW(), INTERVAL 5 MINUTE)");
		// 限制重试次数（可选：通过error字段判断重试次数）
		queryWrapper.orderByAsc("id");
		List<SyncSolanaEntity> failedList = syncSolanaService.list(queryWrapper);

		int resetCount = 0;
		for (SyncSolanaEntity syncSolana : failedList) {
			try {
				// 重置为异常重试状态
				SyncSolanaEntity updateEntity = new SyncSolanaEntity();
				updateEntity.setId(syncSolana.getId());
				updateEntity.setStatus(SyncSolanaStatus.ABNORMAL_RETRY);
				// 清空之前的签名，重新发送
				updateEntity.setSignature(null);
				boolean updated = syncSolanaService.updateById(updateEntity);
				if (updated) {
					resetCount++;
					log.info("重置失败记录 ID: {}, tradeAccountId: {}", syncSolana.getId(), syncSolana.getTradeAccountId());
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
				RpcClient rpcClient = SolanajConnectUtil.connectCustom(solanaEntity.getNetwork());
				ConfirmedTransaction transaction = rpcClient.getApi().getTransaction(signature);
				if (transaction != null && transaction.getMeta() != null) {
					SyncSolanaEntity syncSolanaUpdate = new SyncSolanaEntity();
					syncSolanaUpdate.setId(solanaEntity.getId());
					syncSolanaUpdate.setFee(new BigDecimal(transaction.getMeta().getFee()));
					syncSolanaUpdate.setSlot(transaction.getSlot());
					if (transaction.getMeta().getErr() == null) {
						syncSolanaUpdate.setStatus(SyncSolanaStatus.SOLANA_SUCCESS);
					} else {
						syncSolanaUpdate.setError(transaction.getMeta().getErr().toString());
						syncSolanaUpdate.setStatus(SyncSolanaStatus.SOLANA_FAIL);
						log.error("{} 交易执行失败！", solanaEntity.getId());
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
