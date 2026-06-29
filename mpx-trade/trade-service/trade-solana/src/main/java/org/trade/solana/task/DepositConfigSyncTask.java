package org.trade.solana.task;

import jakarta.annotation.PostConstruct;
import lombok.extern.slf4j.Slf4j;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.http.*;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;
import org.springframework.web.client.RestTemplate;
import org.trade.solana.config.CfWorkersApiConfig;
import org.trade.solana.entity.DepositWithdrawConfigEntity;
import org.trade.solana.service.IDepositWithdrawConfigService;

import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * 出入金币种配置同步任务
 *
 * mullet_deposit_withdraw_config 由 mullet 管理后台维护；Cloudflare Worker 够不到内网 MySQL，
 * 故由本任务定时（+启动时）读取全量配置 POST 推送到 worker /api/deposit-config/sync，
 * worker 落 D1 并驱动 supportedChains / supportedTokens 与内部限额/费率校验。
 */
@Slf4j
@Component
public class DepositConfigSyncTask {

    @Autowired
    private IDepositWithdrawConfigService depositWithdrawConfigService;

    @Autowired
    private CfWorkersApiConfig config;

    private RestTemplate restTemplate;

    @PostConstruct
    public void init() {
        // 必须设超时，避免远端 hang 拖垮调度线程
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(10_000);
        factory.setReadTimeout(30_000);
        this.restTemplate = new RestTemplate(factory);
    }

    /** 启动后同步一次（延迟 15s 等容器就绪） */
    @EventListener(ApplicationReadyEvent.class)
    public void syncOnStartup() {
        try {
            Thread.sleep(15_000);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        }
        syncConfig();
    }

    /** 定时同步（每 5 分钟） */
    @Scheduled(fixedDelay = 300_000, initialDelay = 300_000)
    public void scheduledSync() {
        syncConfig();
    }

    /** 读取全量配置并推送到 worker */
    public void syncConfig() {
        try {
            List<DepositWithdrawConfigEntity> configs = depositWithdrawConfigService.list();
            if (configs == null || configs.isEmpty()) {
                log.warn("[DepositConfigSync] mullet_deposit_withdraw_config 为空，跳过推送（避免清空 worker 配置）");
                return;
            }

            String url = buildUrl("/api/deposit-config/sync");
            Map<String, Object> body = new HashMap<>();
            body.put("configs", configs);

            HttpEntity<Map<String, Object>> entity = new HttpEntity<>(body, buildHeaders());
            ResponseEntity<String> resp = restTemplate.exchange(url, HttpMethod.POST, entity, String.class);

            if (resp.getStatusCode().is2xxSuccessful()) {
                log.info("[DepositConfigSync] ✅ 已推送 {} 条配置到 worker, resp={}", configs.size(), resp.getBody());
            } else {
                log.error("[DepositConfigSync] ❌ 推送失败 HTTP={}, body={}", resp.getStatusCode(), resp.getBody());
            }
        } catch (Exception e) {
            log.error("[DepositConfigSync] 推送异常: {}", e.getMessage(), e);
        }
    }

    private HttpHeaders buildHeaders() {
        HttpHeaders headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        if (config.getApiKey() != null && !config.getApiKey().isEmpty()) {
            // worker verifyServiceKey 同时接受 X-API-Key 与 Authorization: Bearer
            headers.set("X-API-Key", config.getApiKey());
            headers.set("Authorization", "Bearer " + config.getApiKey());
        }
        return headers;
    }

    private String buildUrl(String path) {
        String baseUrl = config.getBaseUrl();
        if (baseUrl != null && baseUrl.endsWith("/")) {
            baseUrl = baseUrl.substring(0, baseUrl.length() - 1);
        }
        if (!path.startsWith("/")) {
            path = "/" + path;
        }
        return baseUrl + path;
    }
}
