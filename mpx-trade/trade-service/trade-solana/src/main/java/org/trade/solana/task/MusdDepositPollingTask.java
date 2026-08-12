package org.trade.solana.task;

import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.service.ITradeCoreCallbackService;
import org.trade.solana.vo.privy.PrivyDepositsResponse;

/**
 * MUSD 到账轮询任务
 *
 * 双钱包架构下，用户"充值到账"= 用户 MUSD 交易钱包收到 MUSD。
 * backend 在 MUSD 发放并经 Safeheron 确认上链后写 musd_deposit(confirmed)。
 * 本任务轮询 backend 的 /api/v1/musd-deposits/pending（confirmed 且未通知），
 * 用【MUSD 钱包地址 + MUSD 发放 tx】回调 trade-core 上账；成功后调 mark-notified 标记，
 * 失败则不标记、下一轮重试（不再吞错误报成功）。
 *
 * 取代 PrivyDepositPollingTask 里"用 USDC 收款地址回调 trade-core"的旧逻辑
 * （旧逻辑因地址与 trade-core 存的 MUSD 钱包地址不一致而被拒）。
 */
@Slf4j
@Component
public class MusdDepositPollingTask {

    @Autowired
    private ICfWorkersApiService cfWorkersApiService;

    @Autowired
    private ITradeCoreCallbackService tradeCoreCallbackService;

    /** 默认每 10 秒轮询一次；fixedDelay 保证上一轮完成前不会并发执行。 */
    @Scheduled(fixedDelayString = "${musd.deposit.poll-interval-ms:10000}")
    public void pollMusdDeposits() {
        try {
            PrivyDepositsResponse resp = cfWorkersApiService.getPendingMusdDeposits(100);
            if (resp == null || !Boolean.TRUE.equals(resp.getSuccess())
                    || resp.getDeposits() == null || resp.getDeposits().isEmpty()) {
                return;
            }
            int total = resp.getDeposits().size();
            int ok = 0;
            for (PrivyDepositsResponse.DepositRecord d : resp.getDeposits()) {
                if (processOne(d)) {
                    ok++;
                }
            }
            log.info("MUSD 到账通知完成：成功 {}/{}", ok, total);
        } catch (Exception e) {
            log.error("MUSD 到账轮询异常: ", e);
        }
    }

    /** @return true 表示已成功回调 trade-core 并标记 notified */
    private boolean processOne(PrivyDepositsResponse.DepositRecord d) {
        String depositTxHash = d.getDepositTxHash();
        try {
            String tradeAccountId = d.getTradeAccountId();
            if (tradeAccountId == null || tradeAccountId.isEmpty()) {
                log.warn("MUSD 到账缺 tradeAccountId，跳过: depositTx={}", depositTxHash);
                return false;
            }
            Long accountId = Long.parseLong(tradeAccountId);

            // 用【MUSD 钱包地址 d.getAddress() + MUSD 发放 tx d.getTxHash()】回调 trade-core，
            // 另附【真实入金 tx d.getDepositTxHash()】——两笔不同的链上交易，都传给 trade-core。
            boolean callbackOk = tradeCoreCallbackService.callbackWalletRecharge(
                accountId,
                d.getAddress(),           // MUSD 交易钱包地址（trade-core 存此地址、以此匹配）
                d.getAmount(),
                d.getTxHash(),            // MUSD 发放交易签名
                d.getFee(),
                d.getSlot(),
                d.getToken(),             // coinKey（如 SOL_USDC）——真实入金信息
                d.getChainNetwork(),      // 真实入金信息
                d.getContractAddress(),   // 真实入金信息
                d.getDepositTxHash()      // 真实入金交易 hash（区别于上面的 MUSD 发放 tx）
            );

            if (callbackOk) {
                boolean marked = cfWorkersApiService.markMusdDepositNotified(depositTxHash);
                log.info("MUSD 到账已回调 trade-core: tradeAccountId={}, musdAddress={}, amount={}, musdTx={}, marked={}",
                    accountId, d.getAddress(), d.getAmount(), d.getTxHash(), marked);
                return marked;
            } else {
                log.warn("MUSD 到账回调 trade-core 失败，下一轮重试: tradeAccountId={}, depositTx={}", accountId, depositTxHash);
                return false;
            }
        } catch (Exception e) {
            log.error("处理 MUSD 到账通知异常: depositTx={}", depositTxHash, e);
            return false;
        }
    }
}
