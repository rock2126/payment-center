package org.trade.solana.service.impl;

import lombok.extern.slf4j.Slf4j;
import org.springblade.core.tool.api.R;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Service;
import org.trade.solana.feign.ITradeCoreClient;
import org.trade.solana.service.ITradeCoreCallbackService;
import org.trade.solana.vo.callback.RecordStatusReturnDTO;
import org.trade.solana.vo.callback.WalletRechargeDTO;

import java.math.BigDecimal;

/**
 * 交易系统回调服务实现
 */
@Slf4j
@Service
public class TradeCoreCallbackServiceImpl implements ITradeCoreCallbackService {

    @Autowired
    private ITradeCoreClient tradeCoreClient;

    @Override
    public boolean callbackRecordStatusSuccess(Long solanaSyncId, String signature, BigDecimal fee, Long slot) {
        try {
            log.info("回调交易系统 - 上链成功: solanaSyncId={}, signature={}, fee={}, slot={}, realTxHash={}",
                solanaSyncId, signature, fee, slot, signature);

            RecordStatusReturnDTO dto = RecordStatusReturnDTO.success(solanaSyncId, signature, fee, slot);
            // 结算(成交/返佣/赠金)只有单笔链上交易，signature 即真实链上 txHash；
            // 按需同时占位 realTxHash=signature，方便 trade-core 侧与出金统一取 realTxHash 字段。
            dto.setRealTxHash(signature);
            R result = tradeCoreClient.recordStatusReturn(dto);
            
            if (result != null && result.isSuccess()) {
                log.info("回调交易系统成功: solanaSyncId={}", solanaSyncId);
                return true;
            }
            String msg = result != null ? result.getMsg() : "未知错误";
            // trade-core 回"已完成/已完结"：该记录已是终态（多为本次改造前由提交回调完成的旧记录，
            // 或已被本轮成功回调过），无法再更新。视为终态返回 true，让轮询置 SUCCESS 停止无限重试。
            if (msg != null && (msg.contains("已完成") || msg.contains("已完结"))) {
                log.info("回调交易系统 记录已是完成态(终态,停止重试): solanaSyncId={}, msg={}", solanaSyncId, msg);
                return true;
            }
            log.error("回调交易系统失败: solanaSyncId={}, msg={}", solanaSyncId, msg);
            return false;
        } catch (Exception e) {
            log.error("回调交易系统异常: solanaSyncId={}", solanaSyncId, e);
            return false;
        }
    }

    @Override
    public boolean callbackRecordStatusFailed(Long solanaSyncId, String signature, String error) {
        try {
            log.info("回调交易系统 - 上链失败: solanaSyncId={}, signature={}, error={}", 
                solanaSyncId, signature, error);
            
            RecordStatusReturnDTO dto = RecordStatusReturnDTO.fail(solanaSyncId, signature, error);
            // 失败场景无成功上链交易，realTxHash 用 signature 占位以过 trade-core 必填校验
            dto.setRealTxHash(signature);
            R result = tradeCoreClient.recordStatusReturn(dto);
            
            if (result != null && result.isSuccess()) {
                log.info("回调交易系统成功（失败状态）: solanaSyncId={}", solanaSyncId);
                return true;
            } else {
                String msg = result != null ? result.getMsg() : "未知错误";
                // trade-core 回"已完成/已完结"：该记录已是终态（多为本轮失败回调已先被接受、或
                // 出金失败链路 pollSafeheronWithdrawAndCallback 已用退回 hash 回调过），无法再更新。
                // 视为终态返回 true，让调用方停止重试，避免无限重发上报刷接口。
                if (msg != null && (msg.contains("已完成") || msg.contains("已完结"))) {
                    log.info("回调交易系统 记录已是完成态(失败状态,终态,停止重试): solanaSyncId={}, msg={}", solanaSyncId, msg);
                    return true;
                }
                log.error("回调交易系统失败（失败状态）: solanaSyncId={}, msg={}", solanaSyncId, msg);
                return false;
            }
        } catch (Exception e) {
            log.error("回调交易系统异常（失败状态）: solanaSyncId={}", solanaSyncId, e);
            return false;
        }
    }

    @Override
    public boolean callbackMemoSent(Long solanaSyncId, String signature, Long tradeAccountId) {
        try {
            log.info("回调交易系统 - Memo 已发送(待链上确认): solanaSyncId={}, signature={}, tradeAccountId={}",
                solanaSyncId, signature, tradeAccountId);
            // 复用 recordStatusReturn 接口；fee/slot 为 null 表示交易已提交但尚未链上确认
            // trade-core 收到后将 status 更新为 20（等待链上确认）并存储 signature
            RecordStatusReturnDTO dto = RecordStatusReturnDTO.success(solanaSyncId, signature, null, null);
            // 本回调仅 changeType=3（Privy 直签广播）触发，signature 即真实链上 txHash；
            // trade-core 现将 realTxHash 作必填校验，不填会被 400 打回（Feign 侧表现为"服务不可用"）。
            dto.setRealTxHash(signature);
            R result = tradeCoreClient.recordStatusReturn(dto);
            if (result != null && result.isSuccess()) {
                log.info("回调交易系统 Memo 已发送成功: solanaSyncId={}", solanaSyncId);
                return true;
            } else {
                String msg = result != null ? result.getMsg() : "未知错误";
                log.error("回调交易系统 Memo 已发送失败: solanaSyncId={}, msg={}", solanaSyncId, msg);
                return false;
            }
        } catch (Exception e) {
            log.error("回调交易系统 Memo 已发送异常: solanaSyncId={}", solanaSyncId, e);
            return false;
        }
    }

    @Override
    public boolean callbackWithdrawFinalSuccess(Long solanaSyncId, String musdTxHash, String realTxHash, Long tradeAccountId) {
        try {
            log.info("回调交易系统 - 出金最终成功(真实txHash): solanaSyncId={}, musdTxHash={}, realTxHash={}, tradeAccountId={}",
                solanaSyncId, musdTxHash, realTxHash, tradeAccountId);
            // signature 装 MUSD 回收 hash（@NotBlank，回收被跳过时无值则退化用 realTxHash 占位）；
            // realTxHash 装出金目标链真实 hash。fee/slot=null，trade-core 据此完成记录。
            String signature = (musdTxHash != null && !musdTxHash.isEmpty()) ? musdTxHash : realTxHash;
            RecordStatusReturnDTO dto = RecordStatusReturnDTO.successWithdraw(solanaSyncId, signature, realTxHash);
            R result = tradeCoreClient.recordStatusReturn(dto);
            if (result != null && result.isSuccess()) {
                log.info("回调交易系统 出金最终成功: solanaSyncId={}, txHash={}", solanaSyncId, realTxHash);
                return true;
            }
            String msg = result != null ? result.getMsg() : null;
            // trade-core 回"已完成"：旧流程遗留记录（已被提交时的回调完成），无法再更新，视为终态停止轮询，避免无限重试刷屏
            if (msg != null && (msg.contains("已完成") || msg.contains("已完结"))) {
                log.info("回调交易系统 出金已是完成态(旧记录,无法覆盖 signature): solanaSyncId={}, msg={}", solanaSyncId, msg);
                return true;
            }
            log.warn("回调交易系统 出金最终成功失败(可重试): solanaSyncId={}, msg={}", solanaSyncId, msg);
            return false;
        } catch (Exception e) {
            log.error("回调交易系统 出金最终成功异常(可重试): solanaSyncId={}", solanaSyncId, e);
            return false;
        }
    }

    @Override
    public boolean callbackWalletRecharge(Long tradeAccountId, String address, BigDecimal amount,
                                          String signature, BigDecimal fee, Long slot) {
        return callbackWalletRecharge(tradeAccountId, address, amount, signature, fee, slot, null);
    }

    @Override
    public boolean callbackWalletRecharge(Long tradeAccountId, String address, BigDecimal amount,
                                          String signature, BigDecimal fee, Long slot, String coinKey) {
        return callbackWalletRecharge(tradeAccountId, address, amount, signature, fee, slot, coinKey, null, null);
    }

    @Override
    public boolean callbackWalletRecharge(Long tradeAccountId, String address, BigDecimal amount,
                                          String signature, BigDecimal fee, Long slot, String coinKey,
                                          String chainNetwork, String contractAddress) {
        return callbackWalletRecharge(tradeAccountId, address, amount, signature, fee, slot, coinKey, chainNetwork, contractAddress, null);
    }

    @Override
    public boolean callbackWalletRecharge(Long tradeAccountId, String address, BigDecimal amount,
                                          String signature, BigDecimal fee, Long slot, String coinKey,
                                          String chainNetwork, String contractAddress, String depositTxHash) {
        try {
            log.info("回调交易系统 - 钱包充值: tradeAccountId={}, address={}, amount={}, signature={}, coinKey={}, chainNetwork={}, contractAddress={}, depositTxHash={}",
                tradeAccountId, address, amount, signature, coinKey, chainNetwork, contractAddress, depositTxHash);

            WalletRechargeDTO dto = WalletRechargeDTO.of(tradeAccountId, address, amount, signature, fee, slot, coinKey, chainNetwork, contractAddress, depositTxHash);
            R result = tradeCoreClient.walletRecharge(dto);

            if (result != null && result.isSuccess()) {
                log.info("回调交易系统成功 - 钱包充值: tradeAccountId={}", tradeAccountId);
                return true;
            } else {
                String msg = result != null ? result.getMsg() : "未知错误";
                log.error("回调交易系统失败 - 钱包充值: tradeAccountId={}, msg={}", tradeAccountId, msg);
                return false;
            }
        } catch (Exception e) {
            log.error("回调交易系统异常 - 钱包充值: tradeAccountId={}", tradeAccountId, e);
            return false;
        }
    }
}
