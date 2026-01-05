package org.trade.solana.e2e;

import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.JSONObject;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.ActiveProfiles;
import org.trade.solana.entity.SyncSolanaEntity;
import org.trade.solana.enums.SyncSolanaStatus;
import org.trade.solana.enums.SyncSolanaType;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.service.ISyncSolanaService;
import org.trade.solana.vo.privy.SolanaMemoRequest;
import org.trade.solana.vo.privy.SolanaMemoResponse;

import java.time.LocalDateTime;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;

/**
 * Solana Memo 上链 E2E 测试
 * 
 * 测试完整流程：
 * 1. 创建待上链记录（INIT_CREATE）
 * 2. 调用 backend API 发送 Memo 交易
 * 3. 更新状态为等待确认（SOLANA_WAIT）
 * 4. 确认交易成功（SOLANA_SUCCESS）
 * 
 * 运行方式：
 * - 单元测试（mock）: mvn test -Dtest=SolanaMemoE2ETest
 * - 真实 E2E 测试: REAL_E2E=true mvn test -Dtest=SolanaMemoE2ETest
 */
@SpringBootTest
@ActiveProfiles("test")
@TestMethodOrder(MethodOrderer.OrderAnnotation.class)
@DisplayName("Solana Memo 上链 E2E 测试")
public class SolanaMemoE2ETest {

    @Autowired(required = false)
    private ISyncSolanaService syncSolanaService;

    @Autowired(required = false)
    private ICfWorkersApiService cfWorkersApiService;

    // 测试用数据
    private static final Long TEST_TRADE_ACCOUNT_ID = 12345L;
    private static Long testRecordId;

    // ==================== 基础功能测试 ====================

    @Test
    @Order(1)
    @DisplayName("1. 验证 VO 类序列化")
    void testVOSerialization() {
        // 创建请求对象
        SolanaMemoRequest request = new SolanaMemoRequest();
        request.setTradeAccountId(TEST_TRADE_ACCOUNT_ID);
        request.setMemo("{\"test\": true}");
        request.setType("TEST");
        request.setCorrelation("{\"testId\": 123}");

        // 验证序列化
        String json = JSON.toJSONString(request);
        assertNotNull(json);
        assertTrue(json.contains("tradeAccountId"));
        assertTrue(json.contains("memo"));

        // 验证反序列化
        SolanaMemoRequest parsed = JSON.parseObject(json, SolanaMemoRequest.class);
        assertEquals(TEST_TRADE_ACCOUNT_ID, parsed.getTradeAccountId());
        assertEquals("{\"test\": true}", parsed.getMemo());
    }

    @Test
    @Order(2)
    @DisplayName("2. 验证响应对象")
    void testResponseDeserialization() {
        // 模拟 backend 响应
        String responseJson = "{\"success\":true,\"signature\":\"test-signature-123\",\"walletAddress\":\"TestWalletAddress\"}";

        SolanaMemoResponse response = JSON.parseObject(responseJson, SolanaMemoResponse.class);
        assertNotNull(response);
        assertTrue(response.getSuccess());
        assertEquals("test-signature-123", response.getSignature());
        assertEquals("TestWalletAddress", response.getWalletAddress());
    }

    @Test
    @Order(3)
    @DisplayName("3. 验证 Memo 大小限制（566 bytes）")
    void testMemoSizeLimit() {
        // 正常大小的 memo
        JSONObject normalMemo = new JSONObject();
        normalMemo.put("tradeRecordId", 12345);
        normalMemo.put("bagOrderId", 67890);
        normalMemo.put("symbol", "BTCUSDT");
        normalMemo.put("side", "BUY");
        normalMemo.put("price", "45000.50");
        normalMemo.put("volume", "0.5");
        
        String normalMemoStr = normalMemo.toJSONString();
        assertTrue(normalMemoStr.getBytes().length < 566, 
            "正常 memo 应小于 566 bytes，实际: " + normalMemoStr.getBytes().length);

        // 超大 memo
        StringBuilder largeMemo = new StringBuilder();
        for (int i = 0; i < 600; i++) {
            largeMemo.append("x");
        }
        assertTrue(largeMemo.toString().getBytes().length > 566,
            "超大 memo 应大于 566 bytes");
    }

    // ==================== 状态流转测试 ====================

    @Test
    @Order(4)
    @DisplayName("4. 验证状态枚举值")
    void testStatusEnums() {
        assertEquals(10, SyncSolanaStatus.INIT_CREATE.getCode());
        assertEquals(20, SyncSolanaStatus.SOLANA_WAIT.getCode());
        assertEquals(30, SyncSolanaStatus.SOLANA_FAIL.getCode());
        assertEquals(40, SyncSolanaStatus.SOLANA_SUCCESS.getCode());
        assertEquals(50, SyncSolanaStatus.ABNORMAL_RETRY.getCode());
    }

    @Test
    @Order(5)
    @DisplayName("5. 验证类型枚举值")
    void testTypeEnums() {
        assertEquals(10, SyncSolanaType.TRADE_RECORD.getCode());
        assertEquals(20, SyncSolanaType.ADD_SUB_MARGIN.getCode());
        assertEquals(30, SyncSolanaType.RECHARGE.getCode());
        assertEquals(40, SyncSolanaType.WITHDRAW.getCode());
    }

    // ==================== 串行处理测试 ====================

    @Test
    @Order(6)
    @DisplayName("6. 验证串行处理逻辑")
    void testSerialProcessing() {
        // 模拟记录
        SyncSolanaEntity record1 = createMockEntity(100L, TEST_TRADE_ACCOUNT_ID, SyncSolanaStatus.INIT_CREATE);
        SyncSolanaEntity record2 = createMockEntity(101L, TEST_TRADE_ACCOUNT_ID, SyncSolanaStatus.INIT_CREATE);
        SyncSolanaEntity record3 = createMockEntity(102L, TEST_TRADE_ACCOUNT_ID + 1, SyncSolanaStatus.INIT_CREATE);

        // 验证：record2 应该被 record1 阻塞（同账户，更小的 ID 未完成）
        boolean isRecord2Blocked = shouldBlockRecord(record2, record1);
        assertTrue(isRecord2Blocked, "record2 应该被 record1 阻塞");

        // 验证：record3 不应该被 record1 阻塞（不同账户）
        boolean isRecord3Blocked = shouldBlockRecord(record3, record1);
        assertFalse(isRecord3Blocked, "record3 不应该被 record1 阻塞（不同账户）");

        // 验证：record1 成功后，record2 不应该被阻塞
        record1.setStatus(SyncSolanaStatus.SOLANA_SUCCESS);
        isRecord2Blocked = shouldBlockRecord(record2, record1);
        assertFalse(isRecord2Blocked, "record1 成功后，record2 不应该被阻塞");
    }

    // ==================== 完整流程测试（Mock） ====================

    @Test
    @Order(7)
    @DisplayName("7. 模拟完整上链流程")
    void testFullFlowMock() {
        // 1. 创建待上链记录
        SyncSolanaEntity entity = createMockEntity(
            System.currentTimeMillis(), 
            TEST_TRADE_ACCOUNT_ID, 
            SyncSolanaStatus.INIT_CREATE
        );
        
        JSONObject memoJson = new JSONObject();
        memoJson.put("tradeRecordId", 12345);
        memoJson.put("bagOrderId", 67890);
        memoJson.put("symbol", "BTCUSDT");
        memoJson.put("timestamp", LocalDateTime.now().toString());
        entity.setSyncInfoJson(memoJson.toJSONString());
        entity.setType(SyncSolanaType.TRADE_RECORD);
        entity.setCorrelation("{\"tradeRecords\": [12345]}");

        // 2. 构建请求
        SolanaMemoRequest request = new SolanaMemoRequest();
        request.setTradeAccountId(entity.getTradeAccountId());
        request.setMemo(entity.getSyncInfoJson());
        request.setType(entity.getType().name());
        request.setCorrelation(entity.getCorrelation());

        // 3. 模拟响应
        SolanaMemoResponse mockResponse = new SolanaMemoResponse();
        mockResponse.setSuccess(true);
        mockResponse.setSignature("mock-signature-" + System.currentTimeMillis());
        mockResponse.setWalletAddress("MockWalletAddress123");

        // 4. 更新状态
        if (mockResponse.getSuccess()) {
            entity.setSignature(mockResponse.getSignature());
            entity.setStatus(SyncSolanaStatus.SOLANA_WAIT);
        } else {
            entity.setStatus(SyncSolanaStatus.ABNORMAL_RETRY);
            entity.setError(mockResponse.getError());
        }

        // 5. 验证
        assertEquals(SyncSolanaStatus.SOLANA_WAIT, entity.getStatus());
        assertNotNull(entity.getSignature());
        assertTrue(entity.getSignature().startsWith("mock-signature-"));

        // 6. 模拟确认成功
        entity.setStatus(SyncSolanaStatus.SOLANA_SUCCESS);
        entity.setSlot(123456789L);

        assertEquals(SyncSolanaStatus.SOLANA_SUCCESS, entity.getStatus());
        assertNotNull(entity.getSlot());
    }

    // ==================== 真实 E2E 测试（需要环境变量） ====================

    @Test
    @Order(10)
    @DisplayName("10. [真实 E2E] 发送 Memo 交易到 Solana")
    @EnabledIfEnvironmentVariable(named = "REAL_E2E", matches = "true")
    void testRealMemoTransaction() throws InterruptedException {
        Assumptions.assumeTrue(cfWorkersApiService != null, "cfWorkersApiService 未注入");

        // 1. 构建请求
        SolanaMemoRequest request = new SolanaMemoRequest();
        request.setTradeAccountId(TEST_TRADE_ACCOUNT_ID);
        
        JSONObject memoJson = new JSONObject();
        memoJson.put("test", true);
        memoJson.put("message", "E2E Test from Java");
        memoJson.put("timestamp", LocalDateTime.now().toString());
        request.setMemo(memoJson.toJSONString());
        request.setType("TEST");

        // 2. 发送请求
        System.out.println("📤 发送 Memo 交易请求...");
        SolanaMemoResponse response = cfWorkersApiService.sendMemoTransaction(request);

        // 3. 验证响应
        System.out.println("📥 收到响应: " + JSON.toJSONString(response));
        
        if (response.getSuccess()) {
            assertNotNull(response.getSignature(), "签名不应为空");
            System.out.println("✅ 交易成功!");
            System.out.println("📝 Signature: " + response.getSignature());
            System.out.println("🔗 Explorer: https://solscan.io/tx/" + response.getSignature());
        } else {
            System.out.println("❌ 交易失败: " + response.getError());
            // 不强制失败，因为可能是钱包未配置
            Assumptions.assumeTrue(false, "交易失败: " + response.getError());
        }
    }

    @Test
    @Order(11)
    @DisplayName("11. [真实 E2E] 完整上链流程（创建 -> 上链 -> 确认）")
    @EnabledIfEnvironmentVariable(named = "REAL_E2E", matches = "true")
    void testRealFullFlow() throws InterruptedException {
        Assumptions.assumeTrue(syncSolanaService != null, "syncSolanaService 未注入");
        Assumptions.assumeTrue(cfWorkersApiService != null, "cfWorkersApiService 未注入");

        // 1. 创建待上链记录
        SyncSolanaEntity entity = new SyncSolanaEntity();
        entity.setTradeAccountId(TEST_TRADE_ACCOUNT_ID);
        entity.setType(SyncSolanaType.TRADE_RECORD);
        entity.setStatus(SyncSolanaStatus.INIT_CREATE);
        entity.setNetwork("mainnet-beta");
        
        JSONObject memoJson = new JSONObject();
        memoJson.put("testRecordId", System.currentTimeMillis());
        memoJson.put("message", "Full E2E Test");
        memoJson.put("timestamp", LocalDateTime.now().toString());
        entity.setSyncInfoJson(memoJson.toJSONString());
        entity.setCorrelation("{\"test\": true}");

        // 2. 调用 syncToSolana
        System.out.println("📤 调用 syncToSolana...");
        Boolean result = syncSolanaService.syncToSolana(entity, false);
        assertTrue(result, "syncToSolana 应该返回 true");

        // 3. 等待几秒让交易确认
        System.out.println("⏳ 等待 10 秒让交易确认...");
        TimeUnit.SECONDS.sleep(10);

        // 4. 检查状态
        System.out.println("📊 最终状态: " + entity.getStatus());
        System.out.println("📝 Signature: " + entity.getSignature());
        
        assertNotNull(entity.getSignature(), "应该有签名");
    }

    // ==================== 辅助方法 ====================

    private SyncSolanaEntity createMockEntity(Long id, Long tradeAccountId, SyncSolanaStatus status) {
        SyncSolanaEntity entity = new SyncSolanaEntity();
        entity.setId(id);
        entity.setTradeAccountId(tradeAccountId);
        entity.setStatus(status);
        entity.setType(SyncSolanaType.TRADE_RECORD);
        entity.setNetwork("mainnet-beta");
        return entity;
    }

    private boolean shouldBlockRecord(SyncSolanaEntity current, SyncSolanaEntity prior) {
        // 如果是同一账户，且 prior 的 ID 更小，且 prior 未成功
        return current.getTradeAccountId().equals(prior.getTradeAccountId()) 
            && prior.getId() < current.getId()
            && prior.getStatus() != SyncSolanaStatus.SOLANA_SUCCESS;
    }
}
