package org.trade.solana.feign;

import lombok.extern.slf4j.Slf4j;
import org.springblade.core.tool.api.R;
import org.springframework.stereotype.Component;
import org.trade.solana.vo.callback.RecordStatusReturnDTO;
import org.trade.solana.vo.callback.WalletRechargeDTO;

/**
 * 交易系统 Feign 客户端 Fallback 实现
 * 
 * 当 Feign 调用失败时的降级处理
 */
@Slf4j
@Component
public class ITradeCoreClientFallback implements ITradeCoreClient {

    @Override
    public R walletRecharge(WalletRechargeDTO walletRecharge) {
        log.error("walletRecharge 调用失败，触发熔断降级: tradeAccountId={}, address={}, amount={}", 
            walletRecharge.getTradeAccountId(), 
            walletRecharge.getAddress(), 
            walletRecharge.getAmount());
        return R.fail("交易系统服务不可用，钱包充值通知失败");
    }

    @Override
    public R recordStatusReturn(RecordStatusReturnDTO recordStatusReturn) {
        log.error("recordStatusReturn 调用失败，触发熔断降级: solanaSyncId={}, status={}, signature={}", 
            recordStatusReturn.getSolanaSyncId(), 
            recordStatusReturn.getStatus(), 
            recordStatusReturn.getSignature());
        return R.fail("交易系统服务不可用，上链状态返回失败");
    }
}
