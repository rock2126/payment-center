package org.trade.solana.service.impl;

import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.JSONObject;
import lombok.extern.slf4j.Slf4j;
import org.p2p.solanaj.core.PublicKey;
import org.p2p.solanaj.rpc.RpcClient;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.*;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestTemplate;
import org.trade.solana.config.CfWorkersApiConfig;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.utils.SolanajConnectUtil;
import org.trade.solana.vo.privy.*;

import jakarta.annotation.PostConstruct;
import java.util.List;

/**
 * Cloudflare Workers Backend API 服务实现类
 * 用于调用 Privy 钱包相关的 backend API
 */
@Slf4j
@Service
public class CfWorkersApiServiceImpl implements ICfWorkersApiService {

    @Autowired
    private CfWorkersApiConfig config;

    private RestTemplate restTemplate;

    @PostConstruct
    public void init() {
        // 必须设超时：裸 new RestTemplate() 无超时，远端 hang 会无限阻塞调用线程，
        // 进而拖垮单线程 @Scheduled 调度器（pollDeposits 等全部停摆，充值不上账）。
        org.springframework.http.client.SimpleClientHttpRequestFactory factory =
                new org.springframework.http.client.SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(10_000);  // 连接超时 10s
        factory.setReadTimeout(60_000);     // 读超时 60s
        this.restTemplate = new RestTemplate(factory);
    }

    /**
     * 构建请求头
     */
    private HttpHeaders buildHeaders() {
        HttpHeaders headers = new HttpHeaders();
        headers.setContentType(MediaType.APPLICATION_JSON);
        if (config.getApiKey() != null && !config.getApiKey().isEmpty()) {
            headers.set("Authorization", "Bearer " + config.getApiKey());
        }
        return headers;
    }

    /**
     * 构建完整 URL
     */
    private String buildUrl(String path) {
        return buildUrl(config.getBaseUrl(), path);
    }

    private String buildUrl(String baseUrl, String path) {
        if (baseUrl.endsWith("/")) {
            baseUrl = baseUrl.substring(0, baseUrl.length() - 1);
        }
        if (!path.startsWith("/")) {
            path = "/" + path;
        }
        return baseUrl + path;
    }

    // ==================== Solana Memo 上链 ====================

    @Override
    public SolanaMemoResponse sendMemoTransaction(SolanaMemoRequest request) {
        String url = buildUrl("/api/solana-wallet/memo");
        int memoBytes = request.getMemo() != null ? request.getMemo().getBytes(java.nio.charset.StandardCharsets.UTF_8).length : 0;
        log.info("发送 Memo 上链请求: tradeAccountId={}, memo字节数={}", 
                 request.getTradeAccountId(), memoBytes);

        try {
            HttpEntity<SolanaMemoRequest> entity = new HttpEntity<>(request, buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.POST, entity, String.class);

            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                SolanaMemoResponse result = JSON.parseObject(response.getBody(), SolanaMemoResponse.class);
                log.info("Memo 上链响应: success={}, signature={}", result.getSuccess(), result.getSignature());
                return result;
            } else {
                log.error("Memo 上链失败，HTTP状态码: {}", response.getStatusCode());
                SolanaMemoResponse errorResponse = new SolanaMemoResponse();
                errorResponse.setSuccess(false);
                errorResponse.setError("HTTP error: " + response.getStatusCode());
                return errorResponse;
            }
        } catch (Exception e) {
            log.error("Memo 上链异常: tradeAccountId={}", request.getTradeAccountId(), e);
            SolanaMemoResponse errorResponse = new SolanaMemoResponse();
            errorResponse.setSuccess(false);
            errorResponse.setError(e.getMessage());
            return errorResponse;
        }
    }

    // ==================== 钱包管理 ====================

    @Override
    public PrivyWalletCreateResponse createWallet(PrivyWalletCreateRequest request) {
        String url = buildUrl("/api/v1/wallet/create");
        log.info("创建钱包请求: {}", JSON.toJSONString(request));

        try {
            HttpEntity<PrivyWalletCreateRequest> entity = new HttpEntity<>(request, buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.POST, entity, String.class);

            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                PrivyWalletCreateResponse result = JSON.parseObject(response.getBody(), PrivyWalletCreateResponse.class);
                log.info("创建钱包响应: {}", JSON.toJSONString(result));
                return result;
            } else {
                log.error("创建钱包失败，HTTP状态码: {}", response.getStatusCode());
                PrivyWalletCreateResponse errorResponse = new PrivyWalletCreateResponse();
                errorResponse.setSuccess(false);
                errorResponse.setError("HTTP error: " + response.getStatusCode());
                return errorResponse;
            }
        } catch (Exception e) {
            log.error("创建钱包异常: ", e);
            PrivyWalletCreateResponse errorResponse = new PrivyWalletCreateResponse();
            errorResponse.setSuccess(false);
            errorResponse.setError(e.getMessage());
            return errorResponse;
        }
    }

    @Override
    public PrivyBalanceResponse getBalance(String address) {
        String url = buildUrl("/api/v1/balance?address=" + address);
        log.info("查询余额请求: address={}", address);

        try {
            HttpEntity<Void> entity = new HttpEntity<>(buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.GET, entity, String.class);

            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                PrivyBalanceResponse result = JSON.parseObject(response.getBody(), PrivyBalanceResponse.class);
                log.info("查询余额响应: {}", JSON.toJSONString(result));
                return result;
            } else {
                log.error("查询余额失败，HTTP状态码: {}", response.getStatusCode());
                PrivyBalanceResponse errorResponse = new PrivyBalanceResponse();
                errorResponse.setSuccess(false);
                errorResponse.setError("HTTP error: " + response.getStatusCode());
                return errorResponse;
            }
        } catch (Exception e) {
            log.error("查询余额异常: ", e);
            PrivyBalanceResponse errorResponse = new PrivyBalanceResponse();
            errorResponse.setSuccess(false);
            errorResponse.setError(e.getMessage());
            return errorResponse;
        }
    }

    // ==================== 交易操作 ====================

    @Override
    public PrivyWithdrawResponse withdraw(PrivyWithdrawRequest request) {
        String url = buildUrl("/api/v1/withdraw");
        log.info("提现请求: {}", JSON.toJSONString(request));

        try {
            HttpEntity<PrivyWithdrawRequest> entity = new HttpEntity<>(request, buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.POST, entity, String.class);

            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                PrivyWithdrawResponse result = JSON.parseObject(response.getBody(), PrivyWithdrawResponse.class);
                log.info("提现响应: {}", JSON.toJSONString(result));
                return result;
            } else {
                log.error("提现失败，HTTP状态码: {}", response.getStatusCode());
                PrivyWithdrawResponse errorResponse = new PrivyWithdrawResponse();
                errorResponse.setSuccess(false);
                errorResponse.setError("HTTP error: " + response.getStatusCode());
                return errorResponse;
            }
        } catch (Exception e) {
            log.error("提现异常: tradeAccountId={}, requestId={}, amount={}, fromAddress={}, toAddress={}, coinKey={}, chainNetwork={}",
                    request != null ? request.getTradeAccountId() : null,
                    request != null ? request.getRequestId() : null,
                    request != null ? request.getAmount() : null,
                    request != null ? request.getFromAddress() : null,
                    request != null ? request.getToAddress() : null,
                    request != null ? request.getCoinKey() : null,
                    request != null ? request.getChainNetwork() : null,
                    e);
            PrivyWithdrawResponse errorResponse = new PrivyWithdrawResponse();
            errorResponse.setSuccess(false);
            errorResponse.setError(e.getMessage());
            return errorResponse;
        }
    }

    /** MUSD mint（Solana mainnet，6 位精度） */
    private static final String MUSD_MINT = "MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd";

    /**
     * 查询地址的链上 MUSD 余额，仅用于失败告警附加信息——查询本身出错不影响主流程。
     * 走独立的 Ankr RPC（而不是 connectMainnet() 的主力配额），避免密集失败时和主业务
     * 的充值轮询/交易查询抢同一份配额、互相拖累限流；仍保留一次重试兜偶发抖动。
     * ANKR_API_KEY 必须通过环境变量注入（之前硬编码在源码里的 key 已泄露进 git，需轮换）。
     */
    private String queryMusdBalance(String address) {
        if (address == null || address.isEmpty()) {
            return "N/A(无地址)";
        }
        String ankrApiKey = System.getenv("ANKR_API_KEY");
        if (ankrApiKey == null || ankrApiKey.isBlank()) {
            return "N/A(ANKR_API_KEY未配置)";
        }
        String ankrSolanaRpcUrl = "https://rpc.ankr.com/solana/" + ankrApiKey;
        for (int attempt = 1; attempt <= 2; attempt++) {
            try {
                RpcClient rpcClient = SolanajConnectUtil.connectCustom(ankrSolanaRpcUrl);
                PublicKey account = rpcClient.getApi().getTokenAccountsByOwner(new PublicKey(address), new PublicKey(MUSD_MINT));
                if (account == null) {
                    return "0(无MUSD账户)";
                }
                return rpcClient.getApi().getTokenAccountBalance(account).getUiAmountString();
            } catch (Exception ex) {
                // solanaj 对"该地址无此 mint 的 token account"不返回 null，而是抛这个固定文案的异常——
                // 语义上等价于余额 0，不是真的查询失败，无需重试、直接短路返回。
                if (ex.getMessage() != null && ex.getMessage().contains("unable to get token account by owner")) {
                    return "0(无MUSD账户)";
                }
                if (attempt == 1) {
                    try {
                        Thread.sleep(300);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                    continue;
                }
                return "查询失败(已重试):" + ex.getMessage();
            }
        }
        return "查询失败";
    }

    @Override
    public PrivyTransferResponse transfer(PrivyTransferRequest request) {
        String url = buildUrl("/api/v1/transfer");
        log.info("转账请求: {}", JSON.toJSONString(request));

        try {
            HttpEntity<PrivyTransferRequest> entity = new HttpEntity<>(request, buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.POST, entity, String.class);

            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                PrivyTransferResponse result = JSON.parseObject(response.getBody(), PrivyTransferResponse.class);
                log.info("转账响应: {}", JSON.toJSONString(result));
                return result;
            } else {
                // 不在这里打 ERROR：调用方（executeTransferWithMemo）会带着完整业务上下文统一告警，
                // 这里重复打只会让同一次失败弹好几条告警。这条留 WARN 供本地排查即可。
                log.warn("转账 HTTP 非成功状态: status={}, tradeAccountId={}", response.getStatusCode(), request.getTradeAccountId());
                PrivyTransferResponse errorResponse = new PrivyTransferResponse();
                errorResponse.setSuccess(false);
                errorResponse.setError("HTTP error: " + response.getStatusCode());
                return errorResponse;
            }
        } catch (Exception e) {
            // MUSD 转账失败时顺带查一下源地址当前链上余额，附加进 error 里，
            // 这样调用方统一告警时能直接看到余额，不用再单独查。
            String fromMusdBalance = "MUSD".equalsIgnoreCase(request.getToken())
                ? queryMusdBalance(request.getFromAddress())
                : "N/A(非MUSD转账)";
            // 同上：不在这里打 ERROR，避免和调用方的统一告警重复。
            log.warn("转账异常: tradeAccountId={}, fromAddress={}, 当前MUSD余额={}, error={}",
                request.getTradeAccountId(), request.getFromAddress(), fromMusdBalance, e.getMessage());
            PrivyTransferResponse errorResponse = new PrivyTransferResponse();
            errorResponse.setSuccess(false);
            errorResponse.setError(e.getMessage() + " | fromAddress=" + request.getFromAddress() + " 当前MUSD余额=" + fromMusdBalance);
            return errorResponse;
        }
    }

    // ==================== 状态查询（轮询用） ====================

    @Override
    public PrivyTransactionStatusResponse getTransactionStatus(String requestId) {
        String url = buildUrl("/api/v1/transactions/" + requestId);
        log.debug("查询交易状态请求: requestId={}", requestId);

        try {
            HttpEntity<Void> entity = new HttpEntity<>(buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.GET, entity, String.class);

            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                PrivyTransactionStatusResponse result = JSON.parseObject(response.getBody(), PrivyTransactionStatusResponse.class);
                log.debug("查询交易状态响应: {}", JSON.toJSONString(result));
                return result;
            } else {
                log.error("查询交易状态失败，HTTP状态码: {}", response.getStatusCode());
                PrivyTransactionStatusResponse errorResponse = new PrivyTransactionStatusResponse();
                errorResponse.setSuccess(false);
                errorResponse.setError("HTTP error: " + response.getStatusCode());
                return errorResponse;
            }
        } catch (Exception e) {
            log.error("查询交易状态异常: ", e);
            PrivyTransactionStatusResponse errorResponse = new PrivyTransactionStatusResponse();
            errorResponse.setSuccess(false);
            errorResponse.setError(e.getMessage());
            return errorResponse;
        }
    }

    @Override
    public PrivyWithdrawStatusResponse getWithdrawStatus(String requestId) {
        String url = buildUrl("/api/v1/withdraw/status") + "?requestId=" + requestId;
        log.debug("查询 Safeheron 出金状态: requestId={}", requestId);
        try {
            HttpEntity<Void> entity = new HttpEntity<>(buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.GET, entity, String.class);
            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                PrivyWithdrawStatusResponse result = JSON.parseObject(response.getBody(), PrivyWithdrawStatusResponse.class);
                log.debug("Safeheron 出金状态响应: requestId={}, status={}, txHash={}",
                        requestId,
                        result.getData() != null ? result.getData().getStatus() : null,
                        result.getData() != null ? result.getData().getTxHash() : null);
                return result;
            }
            log.warn("Safeheron 出金状态查询失败，HTTP={}: requestId={}", response.getStatusCode(), requestId);
            PrivyWithdrawStatusResponse err = new PrivyWithdrawStatusResponse();
            err.setOk(false);
            err.setError("HTTP " + response.getStatusCode());
            return err;
        } catch (Exception e) {
            log.warn("Safeheron 出金状态查询异常: requestId={}", requestId, e);
            PrivyWithdrawStatusResponse err = new PrivyWithdrawStatusResponse();
            err.setOk(false);
            err.setError(e.getMessage());
            return err;
        }
    }

    @Override
    public JSONObject refundWithdrawMusd(String requestId, boolean allowUnsubmitted) {
        String url = buildUrl("/api/v1/withdraw/refund-musd");
        try {
            JSONObject body = new JSONObject();
            body.put("requestId", requestId);
            if (allowUnsubmitted) {
                body.put("allowUnsubmitted", true);
            }
            HttpEntity<String> entity = new HttpEntity<>(body.toJSONString(), buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.POST, entity, String.class);
            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                return JSON.parseObject(response.getBody());
            }
            log.warn("出金失败 MUSD 退回请求失败，HTTP={}: requestId={}", response.getStatusCode(), requestId);
            return null;
        } catch (Exception e) {
            log.warn("出金失败 MUSD 退回请求异常: requestId={}", requestId, e);
            return null;
        }
    }

    @Override
    public PrivyWithdrawStatusResponse getSafeheronTxStatus(String requestId, String safeheronTxId) {
        StringBuilder urlBuilder = new StringBuilder(buildUrl("/api/v1/transaction/status"));
        boolean hasQuery = false;
        if (requestId != null && !requestId.isEmpty()) {
            urlBuilder.append("?requestId=").append(requestId);
            hasQuery = true;
        }
        if (safeheronTxId != null && !safeheronTxId.isEmpty()) {
            urlBuilder.append(hasQuery ? "&" : "?").append("safeheronTxId=").append(safeheronTxId);
        }
        String url = urlBuilder.toString();
        log.debug("查询 Safeheron 交易状态: requestId={}, safeheronTxId={}", requestId, safeheronTxId);
        try {
            HttpEntity<Void> entity = new HttpEntity<>(buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.GET, entity, String.class);
            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                PrivyWithdrawStatusResponse result = JSON.parseObject(response.getBody(), PrivyWithdrawStatusResponse.class);
                log.debug("Safeheron 交易状态响应: requestId={}, status={}, txHash={}",
                        requestId,
                        result.getData() != null ? result.getData().getStatus() : null,
                        result.getData() != null ? result.getData().getTxHash() : null);
                return result;
            }
            // 404（未找到，通常是 webhook 尚未回填）不告警，返回 ok=false 让调用方下一轮再查
            PrivyWithdrawStatusResponse err = new PrivyWithdrawStatusResponse();
            err.setOk(false);
            err.setError("HTTP " + response.getStatusCode());
            return err;
        } catch (Exception e) {
            log.warn("Safeheron 交易状态查询异常: requestId={}, safeheronTxId={}", requestId, safeheronTxId, e);
            PrivyWithdrawStatusResponse err = new PrivyWithdrawStatusResponse();
            err.setOk(false);
            err.setError(e.getMessage());
            return err;
        }
    }

    @Override
    public PrivyDepositsResponse getPendingDeposits(List<String> addresses, Long since) {
        return getPendingDeposits(addresses, since, 100);
    }

    @Override
    public PrivyDepositsResponse getPendingDeposits(List<String> addresses, Long since, Integer limit) {
        StringBuilder urlBuilder = new StringBuilder(buildUrl("/api/v1/deposits/pending"));
        urlBuilder.append("?addresses=").append(String.join(",", addresses));
        if (since != null) {
            urlBuilder.append("&since=").append(since);
        }
        if (limit != null) {
            urlBuilder.append("&limit=").append(limit);
        }
        String url = urlBuilder.toString();
        log.debug("查询待处理充值记录请求: addresses={}, since={}, limit={}", addresses, since, limit);

        try {
            HttpEntity<Void> entity = new HttpEntity<>(buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.GET, entity, String.class);

            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                PrivyDepositsResponse result = JSON.parseObject(response.getBody(), PrivyDepositsResponse.class);
                log.debug("查询待处理充值记录响应: {}", JSON.toJSONString(result));
                return result;
            } else {
                log.error("查询待处理充值记录失败，HTTP状态码: {}", response.getStatusCode());
                PrivyDepositsResponse errorResponse = new PrivyDepositsResponse();
                errorResponse.setSuccess(false);
                errorResponse.setError("HTTP error: " + response.getStatusCode());
                return errorResponse;
            }
        } catch (Exception e) {
            log.error("查询待处理充值记录异常: ", e);
            PrivyDepositsResponse errorResponse = new PrivyDepositsResponse();
            errorResponse.setSuccess(false);
            errorResponse.setError(e.getMessage());
            return errorResponse;
        }
    }

    @Override
    public PrivyDepositsResponse getPendingMusdDeposits(Integer limit) {
        StringBuilder urlBuilder = new StringBuilder(buildUrl("/api/v1/musd-deposits/pending"));
        if (limit != null) {
            urlBuilder.append("?limit=").append(limit);
        }
        String url = urlBuilder.toString();
        try {
            HttpEntity<Void> entity = new HttpEntity<>(buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.GET, entity, String.class);
            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                return JSON.parseObject(response.getBody(), PrivyDepositsResponse.class);
            }
            log.error("查询待通知 MUSD 到账失败，HTTP状态码: {}", response.getStatusCode());
            PrivyDepositsResponse err = new PrivyDepositsResponse();
            err.setSuccess(false);
            err.setError("HTTP error: " + response.getStatusCode());
            return err;
        } catch (Exception e) {
            log.error("查询待通知 MUSD 到账异常: ", e);
            PrivyDepositsResponse err = new PrivyDepositsResponse();
            err.setSuccess(false);
            err.setError(e.getMessage());
            return err;
        }
    }

    @Override
    public boolean markMusdDepositNotified(String depositTxHash) {
        String url = buildUrl("/api/v1/musd-deposits/mark-notified");
        try {
            JSONObject body = new JSONObject();
            body.put("depositTxHash", depositTxHash);
            HttpEntity<String> entity = new HttpEntity<>(body.toJSONString(), buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.POST, entity, String.class);
            return response.getStatusCode().is2xxSuccessful();
        } catch (Exception e) {
            log.error("标记 MUSD 到账已通知异常: depositTxHash={}", depositTxHash, e);
            return false;
        }
    }

    // ==================== 交易记录查询 ====================

    @Override
    public PrivyTransactionsResponse getTransactions(String address, Integer page, Integer size) {
        StringBuilder urlBuilder = new StringBuilder(buildUrl("/api/v1/transactions"));
        urlBuilder.append("?address=").append(address);
        if (page != null) {
            urlBuilder.append("&page=").append(page);
        }
        if (size != null) {
            urlBuilder.append("&size=").append(size);
        }
        String url = urlBuilder.toString();
        log.debug("查询交易记录请求: address={}, page={}, size={}", address, page, size);

        try {
            HttpEntity<Void> entity = new HttpEntity<>(buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.GET, entity, String.class);

            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                PrivyTransactionsResponse result = JSON.parseObject(response.getBody(), PrivyTransactionsResponse.class);
                log.debug("查询交易记录响应: {}", JSON.toJSONString(result));
                return result;
            } else {
                log.error("查询交易记录失败，HTTP状态码: {}", response.getStatusCode());
                PrivyTransactionsResponse errorResponse = new PrivyTransactionsResponse();
                errorResponse.setSuccess(false);
                errorResponse.setError("HTTP error: " + response.getStatusCode());
                return errorResponse;
            }
        } catch (Exception e) {
            log.error("查询交易记录异常: ", e);
            PrivyTransactionsResponse errorResponse = new PrivyTransactionsResponse();
            errorResponse.setSuccess(false);
            errorResponse.setError(e.getMessage());
            return errorResponse;
        }
    }

    @Override
    public PrivyAddressesResponse getAllAddresses() {
        String url = buildUrl("/api/v1/addresses/all");
        log.debug("获取所有钱包地址请求");

        try {
            HttpEntity<Void> entity = new HttpEntity<>(buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.GET, entity, String.class);

            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                PrivyAddressesResponse result = JSON.parseObject(response.getBody(), PrivyAddressesResponse.class);
                log.debug("获取所有钱包地址响应: {} 个地址", result.getCount());
                return result;
            } else {
                log.error("获取所有钱包地址失败，HTTP状态码: {}", response.getStatusCode());
                PrivyAddressesResponse errorResponse = new PrivyAddressesResponse();
                errorResponse.setSuccess(false);
                errorResponse.setError("HTTP error: " + response.getStatusCode());
                return errorResponse;
            }
        } catch (Exception e) {
            log.error("获取所有钱包地址异常: ", e);
            PrivyAddressesResponse errorResponse = new PrivyAddressesResponse();
            errorResponse.setSuccess(false);
            errorResponse.setError(e.getMessage());
            return errorResponse;
        }
    }

    // ==================== 高频任务触发（管理接口） ====================

    @Override
    public boolean triggerFastTasks() {
        String fastTasksBaseUrl = config.getFastTasksBaseUrl();
        String url = buildUrl(
                fastTasksBaseUrl == null || fastTasksBaseUrl.isBlank() ? config.getBaseUrl() : fastTasksBaseUrl,
                "/api/admin/fast-tasks/run");
        try {
            HttpEntity<Void> entity = new HttpEntity<>(buildHeaders());
            ResponseEntity<String> response = restTemplate.exchange(url, HttpMethod.POST, entity, String.class);

            if (response.getStatusCode().is2xxSuccessful() && response.getBody() != null) {
                JSONObject body = JSON.parseObject(response.getBody());
                boolean success = Boolean.TRUE.equals(body.getBoolean("success"));
                log.debug("触发 fast-tasks 响应: success={}, durationMs={}", success, body.getLong("durationMs"));
                return success;
            }
            log.warn("触发 fast-tasks 失败，HTTP状态码: {}", response.getStatusCode());
            return false;
        } catch (Exception e) {
            log.warn("触发 fast-tasks 异常: {}", e.getMessage());
            return false;
        }
    }
}
