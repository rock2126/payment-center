package org.trade.solana.service.impl;

import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import com.baomidou.mybatisplus.core.conditions.update.UpdateWrapper;
import com.baomidou.mybatisplus.extension.service.impl.ServiceImpl;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.trade.solana.entity.TradeSolanaSyncEntity;
import org.trade.solana.enums.TradeSyncStatus;
import org.trade.solana.enums.TradeSyncType;
import org.trade.solana.mapper.SyncSolanaMapper;
import org.trade.solana.mapper.TradeSolanaSyncMapper;
import org.trade.solana.service.ITradeSolanaSyncService;

import java.math.BigDecimal;
import java.util.Date;
import java.util.List;

/**
 * trade_solana_sync 表服务实现类
 */
@Slf4j
@Service
public class TradeSolanaSyncServiceImpl extends ServiceImpl<TradeSolanaSyncMapper, TradeSolanaSyncEntity> 
        implements ITradeSolanaSyncService {

    @Autowired
    private SyncSolanaMapper syncSolanaMapper;

    @Override
    public List<TradeSolanaSyncEntity> getPendingRecords(int limit) {
        // 每个 tradeAccountId 只取 ID 最小的一条（账号内串行 + 账号间并行）
        // 避免少数账号积压大量记录把 limit 配额占满、导致其他账号（含出金）永远排不上
        QueryWrapper<TradeSolanaSyncEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("status", TradeSyncStatus.INIT_CREATE.getCode());
        queryWrapper.inSql("id",
            "SELECT MIN(id) FROM trade_solana_sync WHERE status = '" + TradeSyncStatus.INIT_CREATE.getCode() + "' GROUP BY trade_account_id");
        queryWrapper.orderByAsc("id");
        queryWrapper.last("LIMIT " + limit);
        return list(queryWrapper);
    }

    @Override
    public List<TradeSolanaSyncEntity> getWaitingConfirmRecords() {
        QueryWrapper<TradeSolanaSyncEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("status", TradeSyncStatus.SOLANA_WAIT.getCode());
        queryWrapper.isNotNull("signature");
        queryWrapper.ne("signature", "");
        queryWrapper.orderByAsc("id");
        return list(queryWrapper);
    }

    @Override
    public boolean updateStatus(Long id, String signature, TradeSyncStatus status) {
        UpdateWrapper<TradeSolanaSyncEntity> updateWrapper = new UpdateWrapper<>();
        updateWrapper.eq("id", id);
        updateWrapper.set("signature", signature);
        updateWrapper.set("status", status.getCode());
        updateWrapper.set("update_time", new Date());
        return update(updateWrapper);
    }

    @Override
    public boolean updateSuccess(Long id, String signature, BigDecimal fee, Long slot) {
        UpdateWrapper<TradeSolanaSyncEntity> updateWrapper = new UpdateWrapper<>();
        updateWrapper.eq("id", id);
        updateWrapper.set("signature", signature);
        updateWrapper.set("fee", fee);
        updateWrapper.set("slot", slot);
        updateWrapper.set("status", TradeSyncStatus.SOLANA_SUCCESS.getCode());
        updateWrapper.set("update_time", new Date());
        updateWrapper.set("finish_time", new Date());
        return update(updateWrapper);
    }

    @Override
    public boolean updateFailed(Long id, String error, boolean isWithdrawRefund) {
        UpdateWrapper<TradeSolanaSyncEntity> updateWrapper = new UpdateWrapper<>();
        updateWrapper.eq("id", id);
        updateWrapper.set("error", error);
        updateWrapper.set("update_time", new Date());
        
        if (isWithdrawRefund) {
            // 出金失败，状态设为退款
            updateWrapper.set("status", TradeSyncStatus.WITHDRAW_FAIL_REFUND.getCode());
            updateWrapper.set("finish_time", new Date());
        } else {
            // 其他失败，保持等待状态等待重试或人工处理
            updateWrapper.set("status", TradeSyncStatus.SOLANA_WAIT.getCode());
        }
        
        return update(updateWrapper);
    }

    @Override
    public List<TradeSolanaSyncEntity> getWithdrawRecordsNeedingTxHash(int limit) {
        QueryWrapper<TradeSolanaSyncEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("type", TradeSyncType.WITHDRAW.getCode());
        queryWrapper.eq("status", TradeSyncStatus.SOLANA_SUCCESS.getCode());
        queryWrapper.isNotNull("signature");
        queryWrapper.ne("signature", "");
        // signature 仍是 Safeheron 内部 key（txs... / withdraw:...），尚未回填成真实链上 hash
        queryWrapper.and(w -> w.likeRight("signature", "txs").or().likeRight("signature", "withdraw:"));
        queryWrapper.orderByAsc("id");
        queryWrapper.last("LIMIT " + limit);
        return list(queryWrapper);
    }

    @Override
    public boolean backfillSignature(Long id, String signature) {
        UpdateWrapper<TradeSolanaSyncEntity> updateWrapper = new UpdateWrapper<>();
        updateWrapper.eq("id", id);
        updateWrapper.set("signature", signature);
        updateWrapper.set("update_time", new Date());
        return update(updateWrapper);
    }

    @Override
    public boolean hasPendingPriorRecords(Long tradeAccountId, Long currentId) {
        QueryWrapper<TradeSolanaSyncEntity> queryWrapper = new QueryWrapper<>();
        queryWrapper.eq("trade_account_id", tradeAccountId);
        queryWrapper.lt("id", currentId);  // ID 比当前小的
        // 状态不是成功的都算未完成
        queryWrapper.ne("status", TradeSyncStatus.SOLANA_SUCCESS.getCode());
        // 出金失败退款也算完成
        queryWrapper.ne("status", TradeSyncStatus.WITHDRAW_FAIL_REFUND.getCode());
        
        long count = count(queryWrapper);
        return count > 0;
    }

    @Override
    public void updateTradeRecordSignatureById(Long tradeRecordId, String signature) {
        try {
            syncSolanaMapper.updateTradeRecordSignatureById(tradeRecordId, signature);
        } catch (Exception e) {
            log.error("更新成交记录 signature 失败: tradeRecordId={}, signature={}", tradeRecordId, signature, e);
        }
    }

    @Override
    public void updateBagOrderSignatureById(Long bagOrderId, String signature) {
        try {
            // 复用旧的 Mapper 方法，但这里更新 signature 而不是 pdaAddress
            // 如果需要单独更新 signature，可能需要新增 Mapper 方法
            // 暂时记录日志，根据实际表结构调整
            log.info("更新持仓单 signature: bagOrderId={}, signature={}", bagOrderId, signature);
            // syncSolanaMapper.updateBagOrderSignatureById(bagOrderId, signature);
        } catch (Exception e) {
            log.error("更新持仓单 signature 失败: bagOrderId={}, signature={}", bagOrderId, signature, e);
        }
    }

    @Override
    public void updateMoneyRecordSignatureById(Long moneyRecordId, String signature) {
        try {
            syncSolanaMapper.updateMoneyRecordSignatureById(moneyRecordId, signature);
        } catch (Exception e) {
            log.error("更新资金记录 signature 失败: moneyRecordId={}, signature={}", moneyRecordId, signature, e);
        }
    }

    @Override
    public void updateSharesRecordSignatureById(Long sharesRecordId, String signature) {
        try {
            syncSolanaMapper.updateSharesRecordSignatureById(sharesRecordId, signature);
        } catch (Exception e) {
            log.error("更新份额记录 signature 失败: sharesRecordId={}, signature={}", sharesRecordId, signature, e);
        }
    }
}
