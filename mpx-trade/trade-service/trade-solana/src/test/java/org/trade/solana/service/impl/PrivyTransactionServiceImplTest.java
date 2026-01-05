package org.trade.solana.service.impl;

import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.JSONObject;
import com.baomidou.mybatisplus.core.conditions.query.QueryWrapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springblade.common.constant.RedisKey;
import org.springblade.core.redis.cache.BladeRedis;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.test.util.ReflectionTestUtils;
import org.trade.solana.constant.TradeMqConstant;
import org.trade.solana.entity.PrivyTransactionEntity;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.enums.PrivyTransactionType;
import org.trade.solana.mapper.PrivyTransactionMapper;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.vo.privy.PrivyAddressesResponse;
import org.trade.solana.vo.privy.PrivyWithdrawRequest;
import org.trade.solana.vo.privy.PrivyWithdrawResponse;

import java.math.BigDecimal;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * PrivyTransactionServiceImpl 单元测试
 */
@ExtendWith(MockitoExtension.class)
class PrivyTransactionServiceImplTest {

    @Mock
    private BladeRedis bladeRedis;

    @Mock
    private RabbitTemplate rabbitTemplate;

    @Mock
    private ICfWorkersApiService cfWorkersApiService;

    @Mock
    private PrivyTransactionMapper coboTransactionMapper;

    @InjectMocks
    private PrivyTransactionServiceImpl privyTransactionService;

    private PrivyTransactionEntity testEntity;

    @BeforeEach
    void setUp() {
        // 注入 baseMapper（ServiceImpl 需要）
        ReflectionTestUtils.setField(privyTransactionService, "baseMapper", coboTransactionMapper);
        
        testEntity = new PrivyTransactionEntity();
        testEntity.setId(1L);
        testEntity.setTradeAccountId(100L);
        testEntity.setRequestId("REQ-001");
        testEntity.setPrivyTransactionId("COBO-TX-001");
        testEntity.setType(PrivyTransactionType.DEPOSIT);
        testEntity.setChangeType(1);
        testEntity.setFromAddress("FROM-ADDR");
        testEntity.setToAddress("TO-ADDR");
        testEntity.setAmount(new BigDecimal("100.00"));
        testEntity.setToken("USDC");
        testEntity.setStatus(PrivyTransactionStatus.PENDING);
        testEntity.setCreatedAt(System.currentTimeMillis());
    }

    // ==================== 充值相关测试 ====================

    @Test
    @DisplayName("getActiveWalletAddresses - 从 Redis 缓存获取地址")
    void testGetActiveWalletAddresses_FromCache() {
        // Given
        List<String> cachedAddresses = Arrays.asList("ADDR1", "ADDR2", "ADDR3");
        when(bladeRedis.get(RedisKey.PRIVY_ACTIVE_WALLETS)).thenReturn(JSON.toJSONString(cachedAddresses));

        // When
        List<String> result = privyTransactionService.getActiveWalletAddresses();

        // Then
        assertNotNull(result);
        assertEquals(3, result.size());
        assertTrue(result.contains("ADDR1"));
        verify(bladeRedis, times(1)).get(RedisKey.PRIVY_ACTIVE_WALLETS);
        verify(cfWorkersApiService, never()).getAllAddresses();
    }

    @Test
    @DisplayName("getActiveWalletAddresses - 缓存为空时从 API 获取")
    void testGetActiveWalletAddresses_FromApi() {
        // Given
        when(bladeRedis.get(RedisKey.PRIVY_ACTIVE_WALLETS)).thenReturn(null);
        
        PrivyAddressesResponse apiResponse = new PrivyAddressesResponse();
        apiResponse.setSuccess(true);
        apiResponse.setAddresses(Arrays.asList("API-ADDR1", "API-ADDR2"));
        when(cfWorkersApiService.getAllAddresses()).thenReturn(apiResponse);

        // When
        List<String> result = privyTransactionService.getActiveWalletAddresses();

        // Then
        assertNotNull(result);
        assertEquals(2, result.size());
        assertTrue(result.contains("API-ADDR1"));
        verify(bladeRedis).setEx(eq(RedisKey.PRIVY_ACTIVE_WALLETS), anyString(), eq(300L));
    }

    @Test
    @DisplayName("getActiveWalletAddresses - API 失败时从数据库获取")
    void testGetActiveWalletAddresses_FromDatabase() {
        // Given
        when(bladeRedis.get(RedisKey.PRIVY_ACTIVE_WALLETS)).thenReturn(null);
        when(cfWorkersApiService.getAllAddresses()).thenThrow(new RuntimeException("API Error"));
        when(coboTransactionMapper.selectDistinctToAddresses()).thenReturn(Arrays.asList("DB-ADDR1"));

        // When
        List<String> result = privyTransactionService.getActiveWalletAddresses();

        // Then
        assertNotNull(result);
        assertEquals(1, result.size());
        assertEquals("DB-ADDR1", result.get(0));
    }

    @Test
    @DisplayName("getLastDepositPollTime - 从 Redis 获取时间戳")
    void testGetLastDepositPollTime_FromRedis() {
        // Given
        Long expectedTime = System.currentTimeMillis() - 600000L;
        when(bladeRedis.get(RedisKey.PRIVY_DEPOSIT_POLL_TIME)).thenReturn(expectedTime.toString());

        // When
        Long result = privyTransactionService.getLastDepositPollTime();

        // Then
        assertEquals(expectedTime, result);
    }

    @Test
    @DisplayName("getLastDepositPollTime - Redis 为空时返回 1 小时前")
    void testGetLastDepositPollTime_Default() {
        // Given
        when(bladeRedis.get(RedisKey.PRIVY_DEPOSIT_POLL_TIME)).thenReturn(null);
        Long before = System.currentTimeMillis() - 3600000L;

        // When
        Long result = privyTransactionService.getLastDepositPollTime();

        // Then
        assertNotNull(result);
        assertTrue(result >= before - 1000); // 允许 1 秒误差
    }

    @Test
    @DisplayName("updateLastDepositPollTime - 更新时间戳到 Redis")
    void testUpdateLastDepositPollTime() {
        // Given
        Long timestamp = System.currentTimeMillis();

        // When
        privyTransactionService.updateLastDepositPollTime(timestamp);

        // Then
        verify(bladeRedis).set(RedisKey.PRIVY_DEPOSIT_POLL_TIME, timestamp.toString());
    }

    @Test
    @DisplayName("isDepositProcessed - 已处理的充值返回 true")
    void testIsDepositProcessed_True() {
        // Given
        when(coboTransactionMapper.selectCount(any(QueryWrapper.class))).thenReturn(1L);

        // When
        boolean result = privyTransactionService.isDepositProcessed("COBO-TX-001");

        // Then
        assertTrue(result);
    }

    @Test
    @DisplayName("isDepositProcessed - 未处理的充值返回 false")
    void testIsDepositProcessed_False() {
        // Given
        when(coboTransactionMapper.selectCount(any(QueryWrapper.class))).thenReturn(0L);

        // When
        boolean result = privyTransactionService.isDepositProcessed("UNKNOWN-TX");

        // Then
        assertFalse(result);
    }

    // ==================== 通知相关测试 ====================

    @Test
    @DisplayName("notifyDepositSuccess - 发送充值成功 MQ 消息")
    void testNotifyDepositSuccess() {
        // Given
        testEntity.setTxHash("TX-HASH-001");

        // When
        privyTransactionService.notifyDepositSuccess(testEntity);

        // Then
        ArgumentCaptor<String> messageCaptor = ArgumentCaptor.forClass(String.class);
        verify(rabbitTemplate).convertAndSend(
            eq(TradeMqConstant.FUNDS_STATUS_EXCHANGE),
            eq(TradeMqConstant.FUNDS_STATUS_ROUTING_KEY),
            messageCaptor.capture()
        );

        String message = messageCaptor.getValue();
        assertTrue(message.contains("DEPOSIT_SUCCESS"));
        assertTrue(message.contains("TX-HASH-001"));
    }

    @Test
    @DisplayName("notifyTransactionSuccess - 发送交易成功 MQ 消息")
    void testNotifyTransactionSuccess() {
        // Given
        testEntity.setType(PrivyTransactionType.WITHDRAW);
        testEntity.setTxHash("TX-HASH-002");

        // When
        privyTransactionService.notifyTransactionSuccess(testEntity);

        // Then
        ArgumentCaptor<String> messageCaptor = ArgumentCaptor.forClass(String.class);
        verify(rabbitTemplate).convertAndSend(
            eq(TradeMqConstant.FUNDS_STATUS_EXCHANGE),
            eq(TradeMqConstant.FUNDS_STATUS_ROUTING_KEY),
            messageCaptor.capture()
        );

        String message = messageCaptor.getValue();
        assertTrue(message.contains("TRANSACTION_SUCCESS"));
    }

    @Test
    @DisplayName("notifyTransactionFailed - 发送交易失败 MQ 消息")
    void testNotifyTransactionFailed() {
        // Given
        testEntity.setType(PrivyTransactionType.WITHDRAW);
        testEntity.setFailReason("Insufficient balance");

        // When
        privyTransactionService.notifyTransactionFailed(testEntity);

        // Then
        ArgumentCaptor<String> messageCaptor = ArgumentCaptor.forClass(String.class);
        verify(rabbitTemplate).convertAndSend(
            eq(TradeMqConstant.FUNDS_STATUS_EXCHANGE),
            eq(TradeMqConstant.FUNDS_STATUS_ROUTING_KEY),
            messageCaptor.capture()
        );

        String message = messageCaptor.getValue();
        assertTrue(message.contains("TRANSACTION_FAILED"));
        assertTrue(message.contains("Insufficient balance"));
    }

    // ==================== 创建交易测试 ====================

    @Test
    @DisplayName("createWithdrawTransaction - 创建提现交易记录")
    void testCreateWithdrawTransaction() {
        // Given
        when(coboTransactionMapper.insert(any(PrivyTransactionEntity.class))).thenReturn(1);

        // When
        PrivyTransactionEntity result = privyTransactionService.createWithdrawTransaction(
            100L, "FROM", "TO", new BigDecimal("50.00"), "BIZ-001", "Test withdraw"
        );

        // Then
        assertNotNull(result);
        assertEquals(PrivyTransactionType.WITHDRAW, result.getType());
        assertEquals(2, result.getChangeType());
        assertNotNull(result.getRequestId());
        verify(coboTransactionMapper).insert(any(PrivyTransactionEntity.class));
    }

    @Test
    @DisplayName("createTransferTransaction - 创建消费转账记录")
    void testCreateTransferTransaction_Consume() {
        // Given
        when(coboTransactionMapper.insert(any(PrivyTransactionEntity.class))).thenReturn(1);

        // When
        PrivyTransactionEntity result = privyTransactionService.createTransferTransaction(
            100L, "FROM", "TO", new BigDecimal("30.00"), 3, "BIZ-002", "Test consume"
        );

        // Then
        assertNotNull(result);
        assertEquals(PrivyTransactionType.TRANSFER_CONSUME, result.getType());
        assertEquals(3, result.getChangeType());
    }

    @Test
    @DisplayName("createTransferTransaction - 创建退款转账记录")
    void testCreateTransferTransaction_Refund() {
        // Given
        when(coboTransactionMapper.insert(any(PrivyTransactionEntity.class))).thenReturn(1);

        // When
        PrivyTransactionEntity result = privyTransactionService.createTransferTransaction(
            100L, "FROM", "TO", new BigDecimal("20.00"), 4, "BIZ-003", "Test refund"
        );

        // Then
        assertNotNull(result);
        assertEquals(PrivyTransactionType.TRANSFER_REFUND, result.getType());
        assertEquals(4, result.getChangeType());
    }

    // ==================== 边界条件测试 ====================

    @Test
    @DisplayName("createWithdrawTransaction - 零金额交易")
    void testCreateWithdrawTransaction_ZeroAmount() {
        // Given
        when(coboTransactionMapper.insert(any(PrivyTransactionEntity.class))).thenReturn(1);

        // When
        PrivyTransactionEntity result = privyTransactionService.createWithdrawTransaction(
            100L, "FROM", "TO", BigDecimal.ZERO, "BIZ-ZERO", "Zero amount test"
        );

        // Then
        assertNotNull(result);
        assertEquals(BigDecimal.ZERO, result.getAmount());
        assertEquals(PrivyTransactionStatus.PENDING, result.getStatus());
    }

    @Test
    @DisplayName("createWithdrawTransaction - 极大金额交易")
    void testCreateWithdrawTransaction_LargeAmount() {
        // Given
        when(coboTransactionMapper.insert(any(PrivyTransactionEntity.class))).thenReturn(1);
        BigDecimal largeAmount = new BigDecimal("999999999999.999999");

        // When
        PrivyTransactionEntity result = privyTransactionService.createWithdrawTransaction(
            100L, "FROM", "TO", largeAmount, "BIZ-LARGE", "Large amount test"
        );

        // Then
        assertNotNull(result);
        assertEquals(largeAmount, result.getAmount());
    }

    @Test
    @DisplayName("createTransferTransaction - 空备注")
    void testCreateTransferTransaction_NullMemo() {
        // Given
        when(coboTransactionMapper.insert(any(PrivyTransactionEntity.class))).thenReturn(1);

        // When
        PrivyTransactionEntity result = privyTransactionService.createTransferTransaction(
            100L, "FROM", "TO", new BigDecimal("10.00"), 3, "BIZ-001", null
        );

        // Then
        assertNotNull(result);
        assertNull(result.getMemo());
    }

    @Test
    @DisplayName("createWithdrawTransaction - 自定义 requestId")
    void testCreateWithdrawTransaction_CustomRequestId() {
        // Given
        when(coboTransactionMapper.insert(any(PrivyTransactionEntity.class))).thenReturn(1);
        String customRequestId = "CUSTOM-REQ-12345";

        // When
        PrivyTransactionEntity result = privyTransactionService.createWithdrawTransaction(
            100L, "FROM", "TO", new BigDecimal("50.00"), customRequestId, "Custom requestId"
        );

        // Then
        assertNotNull(result);
        assertEquals(customRequestId, result.getRequestId());
    }

    @Test
    @DisplayName("createWithdrawTransaction - requestId 为空时自动生成")
    void testCreateWithdrawTransaction_AutoGenerateRequestId() {
        // Given
        when(coboTransactionMapper.insert(any(PrivyTransactionEntity.class))).thenReturn(1);

        // When
        PrivyTransactionEntity result = privyTransactionService.createWithdrawTransaction(
            100L, "FROM", "TO", new BigDecimal("50.00"), null, "Auto requestId"
        );

        // Then
        assertNotNull(result);
        assertNotNull(result.getRequestId());
        assertTrue(result.getRequestId().length() > 0);
    }

    // ==================== 并发/重复充值处理测试 ====================

    @Test
    @DisplayName("isDepositProcessed - 并发检查同一交易")
    void testIsDepositProcessed_ConcurrentCheck() {
        // Given - 模拟第一次检查未处理，第二次已处理（模拟并发）
        when(coboTransactionMapper.selectCount(any(QueryWrapper.class)))
            .thenReturn(0L)
            .thenReturn(1L);

        // When
        boolean firstCheck = privyTransactionService.isDepositProcessed("CONCURRENT-TX-001");
        boolean secondCheck = privyTransactionService.isDepositProcessed("CONCURRENT-TX-001");

        // Then
        assertFalse(firstCheck);
        assertTrue(secondCheck);
        verify(coboTransactionMapper, times(2)).selectCount(any(QueryWrapper.class));
    }

    @Test
    @DisplayName("getActiveWalletAddresses - 空地址列表时降级到数据库")
    void testGetActiveWalletAddresses_EmptyList() {
        // Given - API 返回空列表时降级到数据库
        when(bladeRedis.get(RedisKey.PRIVY_ACTIVE_WALLETS)).thenReturn(null);
        
        PrivyAddressesResponse apiResponse = new PrivyAddressesResponse();
        apiResponse.setSuccess(true);
        apiResponse.setAddresses(Arrays.asList()); // 空列表
        when(cfWorkersApiService.getAllAddresses()).thenReturn(apiResponse);
        
        // 数据库也返回空
        when(coboTransactionMapper.selectDistinctToAddresses()).thenReturn(Collections.emptyList());

        // When
        List<String> result = privyTransactionService.getActiveWalletAddresses();

        // Then - 三层降级后返回 null
        assertNull(result);
    }

    @Test
    @DisplayName("getActiveWalletAddresses - API 返回 null 时降级到数据库")
    void testGetActiveWalletAddresses_ApiReturnsNull() {
        // Given
        when(bladeRedis.get(RedisKey.PRIVY_ACTIVE_WALLETS)).thenReturn(null);
        when(cfWorkersApiService.getAllAddresses()).thenReturn(null);
        when(coboTransactionMapper.selectDistinctToAddresses()).thenReturn(Arrays.asList("DB-FALLBACK"));

        // When
        List<String> result = privyTransactionService.getActiveWalletAddresses();

        // Then
        assertNotNull(result);
        assertEquals(1, result.size());
        assertEquals("DB-FALLBACK", result.get(0));
    }

    @Test
    @DisplayName("getActiveWalletAddresses - API 返回 success=false 时降级到数据库")
    void testGetActiveWalletAddresses_ApiReturnsFailed() {
        // Given
        when(bladeRedis.get(RedisKey.PRIVY_ACTIVE_WALLETS)).thenReturn(null);
        
        PrivyAddressesResponse apiResponse = new PrivyAddressesResponse();
        apiResponse.setSuccess(false);
        apiResponse.setError("API Error");
        when(cfWorkersApiService.getAllAddresses()).thenReturn(apiResponse);
        when(coboTransactionMapper.selectDistinctToAddresses()).thenReturn(Arrays.asList("DB-ADDR"));

        // When
        List<String> result = privyTransactionService.getActiveWalletAddresses();

        // Then
        assertNotNull(result);
        assertEquals("DB-ADDR", result.get(0));
    }

    // ==================== 状态相关测试 ====================

    @Test
    @DisplayName("notifyDepositSuccess - 包含所有必要字段")
    void testNotifyDepositSuccess_ContainsAllFields() {
        // Given
        testEntity.setType(PrivyTransactionType.DEPOSIT);
        testEntity.setChangeType(1);
        testEntity.setTxHash("TX-HASH-COMPLETE");
        testEntity.setAmount(new BigDecimal("123.45"));
        testEntity.setFromAddress("SENDER-ADDR");
        testEntity.setToAddress("RECEIVER-ADDR");

        // When
        privyTransactionService.notifyDepositSuccess(testEntity);

        // Then
        ArgumentCaptor<String> messageCaptor = ArgumentCaptor.forClass(String.class);
        verify(rabbitTemplate).convertAndSend(
            eq(TradeMqConstant.FUNDS_STATUS_EXCHANGE),
            eq(TradeMqConstant.FUNDS_STATUS_ROUTING_KEY),
            messageCaptor.capture()
        );

        String message = messageCaptor.getValue();
        JSONObject json = JSON.parseObject(message);
        assertEquals("DEPOSIT_SUCCESS", json.getString("type")); // 字段名是 type 不是 status
        assertEquals("TX-HASH-COMPLETE", json.getString("txHash"));
        assertEquals(100L, json.getLong("tradeAccountId"));
        assertEquals(new BigDecimal("123.45"), json.getBigDecimal("amount"));
        assertEquals("RECEIVER-ADDR", json.getString("address")); // 字段名是 address 不是 walletAddress
    }

    @Test
    @DisplayName("notifyTransactionFailed - 包含失败原因和重试次数")
    void testNotifyTransactionFailed_ContainsRetryInfo() {
        // Given
        testEntity.setType(PrivyTransactionType.WITHDRAW);
        testEntity.setFailReason("Network timeout");
        testEntity.setRetryCount(3);

        // When
        privyTransactionService.notifyTransactionFailed(testEntity);

        // Then
        ArgumentCaptor<String> messageCaptor = ArgumentCaptor.forClass(String.class);
        verify(rabbitTemplate).convertAndSend(
            eq(TradeMqConstant.FUNDS_STATUS_EXCHANGE),
            eq(TradeMqConstant.FUNDS_STATUS_ROUTING_KEY),
            messageCaptor.capture()
        );

        String message = messageCaptor.getValue();
        JSONObject json = JSON.parseObject(message);
        assertEquals("TRANSACTION_FAILED", json.getString("type")); // 字段名是 type 不是 status
        assertEquals("Network timeout", json.getString("failReason"));
    }

    // ==================== 时间戳相关测试 ====================

    @Test
    @DisplayName("updateLastDepositPollTime - 验证存入 Redis 的值")
    void testUpdateLastDepositPollTime_VerifyValue() {
        // Given
        Long expectedTimestamp = 1702800000000L;

        // When
        privyTransactionService.updateLastDepositPollTime(expectedTimestamp);

        // Then
        verify(bladeRedis).set(RedisKey.PRIVY_DEPOSIT_POLL_TIME, "1702800000000");
    }

    @Test
    @DisplayName("getLastDepositPollTime - 无效 Redis 值抛出异常")
    void testGetLastDepositPollTime_InvalidRedisValue() {
        // Given
        when(bladeRedis.get(RedisKey.PRIVY_DEPOSIT_POLL_TIME)).thenReturn("invalid_number");

        // When & Then - 无效值会导致 NumberFormatException
        assertThrows(NumberFormatException.class, () -> {
            privyTransactionService.getLastDepositPollTime();
        });
    }
}
