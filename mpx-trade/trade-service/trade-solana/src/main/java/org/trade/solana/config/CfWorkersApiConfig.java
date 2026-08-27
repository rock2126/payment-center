package org.trade.solana.config;

import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.context.annotation.Configuration;

import jakarta.annotation.PostConstruct;
import java.math.BigDecimal;

/**
 * Cloudflare Workers Backend API 配置类
 * 用于配置 Privy 钱包相关的 backend 服务地址
 *
 * 配置示例 (application.yml):
 * mullet:
 *   backend:
 *     base-url: https://your-backend.workers.dev
 *     api-key: your-api-key
 *     poll-interval: 5000
 *     deposit-poll-interval: 10000
 */
@Slf4j
@Data
@Configuration
@ConfigurationProperties(prefix = "mullet.backend")
public class CfWorkersApiConfig {

    /**
     * Backend API 基础 URL
     */
    private String baseUrl;

    /**
     * Fast Tasks 管理接口基础 URL；未配置时回退到 baseUrl
     */
    private String fastTasksBaseUrl;

    /**
     * API 认证密钥
     */
    private String apiKey;

    /**
     * 交易状态轮询间隔（毫秒），默认 5000ms
     */
    private Long pollInterval = 5000L;

    /**
     * 充值记录轮询间隔（毫秒），默认 10000ms
     */
    private Long depositPollInterval = 10000L;

    /**
     * HTTP 请求超时时间（毫秒），默认 30000ms
     */
    private Long timeout = 30000L;

    /**
     * 重试次数，默认 3 次
     */
    private Integer retryCount = 3;

    /**
     * MUSD LD 交易结算钱包地址（backend platform_wallets type=musd_ld）。
     * 成交记录结算（changeType=3 消费/亏损-手续费、changeType=4 退款/盈利）的 MUSD 收/付方。
     * 取代原协议金库(protocolVaultAddress)在结算链路中的角色；backend 侧会校验该地址为平台钱包并由 Safeheron 签名发出。
     */
    private String musdLdAddress;

    /**
     * Safeheron 出金钱包分级路由配置
     * L1: 小额出金（单笔 < threshold USDC，自动放行路径）
     * L2: 大额出金（单笔 >= threshold USDC，上游人工审批路径）
     * threshold 由各环境 application-*.yml 配置（当前 100 USDC）
     */
    private WithdrawalConfig withdrawal = new WithdrawalConfig();

    @Data
    public static class WithdrawalConfig {
        /** 分档阈值（USDC）：单笔 < 该值走 L1（自动放行），>= 该值走 L2（上游人工审批）。各环境 yml 配置，当前 100 */
        private BigDecimal threshold = new BigDecimal("100");

        // L1 — Mullet Withdrawal L1（小额出金热钱包，地址按环境在 yml 配置）
        private String l1Sol;
        private String l1Eth;
        private String l1Bsc;
        private String l1Tron;

        // L2 — Mullet Withdrawal L2（大额出金热钱包，地址按环境在 yml 配置）
        private String l2Sol;
        private String l2Eth;
        private String l2Bsc;
        private String l2Tron;

        /**
         * 根据链名和出金金额选择 Safeheron 热钱包地址（fromAddress）。
         * 单笔金额 < threshold → L1（自动放行）；>= threshold → L2（人工审批）。
         *
         * @param swapChain 目标链：SOL / ETH / BSC / TRON（大小写不敏感）
         * @param amount    出金金额（USDC，小数形式）
         * @return 对应链的 Safeheron 热钱包地址，未配置时返回 null
         */
        public String resolveFromAddress(String swapChain, BigDecimal amount) {
            return resolveFromAddress(swapChain, amount, null);
        }

        /**
         * 同上，支持外部传入分档阈值（优先级高于 yml threshold）。
         * 调用方（TradeSolanaSyncCron）会先读管理后台自动审批策略表
         * mullet_withdraw_auto_approval_strategy.auto_approval_amount，
         * 让 L1/L2 路由与"自动放行额度"同源联动；表无匹配时回退 yml threshold。
         *
         * @param thresholdOverride 策略表得到的分档阈值，null = 使用 yml threshold
         */
        public String resolveFromAddress(String swapChain, BigDecimal amount, BigDecimal thresholdOverride) {
            if (swapChain == null || swapChain.isEmpty()) return null;
            BigDecimal effective = (thresholdOverride != null && thresholdOverride.signum() > 0)
                    ? thresholdOverride : threshold;
            boolean isL2 = (amount != null && amount.compareTo(effective) >= 0);
            return switch (swapChain.toUpperCase()) {
                case "SOL"  -> isL2 ? l2Sol  : l1Sol;
                case "ETH"  -> isL2 ? l2Eth  : l1Eth;
                case "BSC"  -> isL2 ? l2Bsc  : l1Bsc;
                case "TRON" -> isL2 ? l2Tron : l1Tron;
                default -> null;
            };
        }
    }

    @PostConstruct
    public void init() {
        if (baseUrl != null && !baseUrl.isEmpty()) {
            log.info("Privy Backend API configured: {}", baseUrl);
        } else {
            log.warn("Privy Backend API base URL not configured!");
        }
        if (musdLdAddress != null && !musdLdAddress.isEmpty()) {
            log.info("MUSD LD Settlement Address: {}", musdLdAddress);
        } else {
            log.warn("MUSD LD Address not configured! 成交结算将回退协议金库地址。");
        }
        WithdrawalConfig w = withdrawal;
        log.info("Withdrawal routing threshold: {} USDC", w.getThreshold());
        log.info("L1 wallets — SOL:{} ETH:{} BSC:{} TRON:{}",
                w.getL1Sol(), w.getL1Eth(), w.getL1Bsc(), w.getL1Tron());
        log.info("L2 wallets — SOL:{} ETH:{} BSC:{} TRON:{}",
                w.getL2Sol(), w.getL2Eth(), w.getL2Bsc(), w.getL2Tron());
    }
}
