package org.trade.solana.config;

import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.context.annotation.Configuration;

import jakarta.annotation.PostConstruct;

/**
 * Cloudflare Workers Backend API 配置类
 * 用于配置 Privy 钱包相关的 backend 服务地址
 * 
 * 配置示例 (application.yml):
 * cobo:
 *   backend:
 *     base-url: https://your-backend.workers.dev
 *     api-key: your-api-key
 *     poll-interval: 5000
 *     deposit-poll-interval: 10000
 */
@Slf4j
@Data
@Configuration
@ConfigurationProperties(prefix = "cobo.backend")
public class CfWorkersApiConfig {

    /**
     * Backend API 基础 URL
     */
    private String baseUrl;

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
     * 协议金库/LD池地址
     * 用于消费(changeType=3)和退款(changeType=4)转账操作的默认目标/来源地址
     */
    private String protocolVaultAddress;

    @PostConstruct
    public void init() {
        if (baseUrl != null && !baseUrl.isEmpty()) {
            log.info("Privy Backend API configured: {}", baseUrl);
        } else {
            log.warn("Privy Backend API base URL not configured!");
        }
        if (protocolVaultAddress != null && !protocolVaultAddress.isEmpty()) {
            log.info("Protocol Vault Address configured: {}", protocolVaultAddress);
        } else {
            log.warn("Protocol Vault Address not configured! Consume/Refund transfers may fail.");
        }
    }
}
