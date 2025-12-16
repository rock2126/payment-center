package org.trade.solana.config;

import lombok.Data;
import lombok.extern.slf4j.Slf4j;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.context.annotation.Configuration;
import org.trade.solana.utils.SolanajConnectUtil;

import jakarta.annotation.PostConstruct;

/**
 * Solana RPC 配置类
 * 从 application.yml 读取自定义 RPC URL 配置
 * 
 * 配置示例 (application.yml):
 * solana:
 *   rpc:
 *     mainnet:
 *       url: https://rpc.ankr.com/solana/your-api-key
 *       ws: wss://rpc.ankr.com/solana/ws/your-api-key
 *     devnet:
 *       url: https://rpc.ankr.com/solana_devnet/your-api-key
 *       ws: wss://rpc.ankr.com/solana_devnet/ws/your-api-key
 */
@Slf4j
@Data
@Configuration
@ConfigurationProperties(prefix = "solana.rpc")
public class SolanaRpcConfig {

    private NetworkConfig mainnet = new NetworkConfig();
    private NetworkConfig devnet = new NetworkConfig();

    @Data
    public static class NetworkConfig {
        /** RPC HTTP URL */
        private String url;
        /** WebSocket URL */
        private String ws;
    }

    @PostConstruct
    public void init() {
        // 配置 Mainnet
        if (mainnet.getUrl() != null && !mainnet.getUrl().isEmpty()) {
            SolanajConnectUtil.configureMainnet(mainnet.getUrl(), mainnet.getWs());
            log.info("Solana Mainnet RPC configured: {}", mainnet.getUrl());
        } else {
            log.info("Solana Mainnet RPC using default: https://api.mainnet-beta.solana.com");
        }

        // 配置 Devnet
        if (devnet.getUrl() != null && !devnet.getUrl().isEmpty()) {
            SolanajConnectUtil.configureDevnet(devnet.getUrl(), devnet.getWs());
            log.info("Solana Devnet RPC configured: {}", devnet.getUrl());
        } else {
            log.info("Solana Devnet RPC using default: https://api.devnet.solana.com");
        }
    }
}
