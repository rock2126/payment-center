package org.trade.solana.feign;

import org.springblade.core.tool.api.R;
import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.trade.solana.constant.AppNameConstant;
import org.trade.solana.vo.callback.RecordStatusReturnDTO;
import org.trade.solana.vo.callback.WalletRechargeDTO;

import jakarta.validation.Valid;

/**
 * 交易系统 Feign 客户端接口
 * 
 * 用于 mpx-trade（上链端）回调 交易系统（TRADE_CORE）
 * 
 * 包含两个回调接口：
 * 1. recordStatusReturn - 上链记录状态返回
 * 2. walletRecharge - 钱包充值通知
 */
@FeignClient(
    value = AppNameConstant.TRADE_CORE,
    fallback = ITradeCoreClientFallback.class
)
public interface ITradeCoreClient {

    String API_PREFIX = "/feign/client/solana";
    String TRADE_WALLET_RECHARGE = API_PREFIX + "/wallet-recharge";
    String TRADE_RECORD_STATUS_RETURN = API_PREFIX + "/record-status-return";

    /**
     * 钱包充值通知
     * 
     * 当 mpx-trade 检测到用户钱包有充值到账时，调用此接口通知交易系统
     * 
     * @param walletRecharge 充值信息
     * @return R 操作结果
     */
    @PostMapping(TRADE_WALLET_RECHARGE)
    R walletRecharge(@Valid @RequestBody WalletRechargeDTO walletRecharge);

    /**
     * 上链记录状态返回
     * 
     * 当 mpx-trade 完成上链操作（成功或失败）后，调用此接口通知交易系统
     * 
     * @param recordStatusReturn 上链状态信息
     * @return R 操作结果
     */
    @PostMapping(TRADE_RECORD_STATUS_RETURN)
    R recordStatusReturn(@Valid @RequestBody RecordStatusReturnDTO recordStatusReturn);

    /**
     * Memo 已发送通知
     *
     * mpx-trade 发送 Memo 交易成功、拿到 signature 后立即调用此接口，
     * trade-core 收到后将 trade_solana_sync.status 更新为 20（等待链上确认）并存储 signature，
     * 之后由 mpx-trade confirmedTransaction 定时器在链上确认完成后再回调最终状态。
     *
     * @param memoSent Memo 发送信息
     * @return R 操作结果
     */
    @PostMapping(TRADE_MEMO_SENT)
    R memoSent(@Valid @RequestBody SolanaMemoSentDTO memoSent);
