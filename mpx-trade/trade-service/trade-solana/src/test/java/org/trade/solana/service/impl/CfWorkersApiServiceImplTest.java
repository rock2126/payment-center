package org.trade.solana.service.impl;

import com.alibaba.fastjson.JSON;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.http.*;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.client.RestTemplate;
import org.trade.solana.config.CfWorkersApiConfig;
import org.trade.solana.vo.privy.*;

import java.math.BigDecimal;
import java.util.Arrays;
import java.util.Arrays;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * CfWorkersApiServiceImpl 单元测试
 */
@ExtendWith(MockitoExtension.class)
class CfWorkersApiServiceImplTest {

    @Mock
    private CfWorkersApiConfig config;

    @Mock
    private RestTemplate restTemplate;

    @InjectMocks
    private CfWorkersApiServiceImpl cfWorkersApiService;

    @BeforeEach
    void setUp() {
        when(config.getBaseUrl()).thenReturn("https://api.mulletfinance.xyz");
        when(config.getApiKey()).thenReturn("test-api-key");
        // 注入 mock 的 RestTemplate
        ReflectionTestUtils.setField(cfWorkersApiService, "restTemplate", restTemplate);
    }

    // ==================== 创建钱包测试 ====================

    @Test
    @DisplayName("createWallet - 创建钱包成功")
    void testCreateWallet_Success() {
        // Given
        PrivyWalletCreateRequest request = new PrivyWalletCreateRequest();
        request.setTradeAccountId(100L);
        request.setChain("SOL");

        String responseBody = "{\"success\":true,\"address\":\"WALLET-ADDR-001\",\"chain\":\"SOL\"}";
        ResponseEntity<String> response = new ResponseEntity<>(responseBody, HttpStatus.OK);
        when(restTemplate.exchange(anyString(), eq(HttpMethod.POST), any(HttpEntity.class), eq(String.class)))
            .thenReturn(response);

        // When
        PrivyWalletCreateResponse result = cfWorkersApiService.createWallet(request);

        // Then
        assertNotNull(result);
        assertTrue(result.getSuccess());
        assertEquals("WALLET-ADDR-001", result.getAddress());
    }

    @Test
    @DisplayName("createWallet - 创建钱包失败")
    void testCreateWallet_Failure() {
        // Given
        PrivyWalletCreateRequest request = new PrivyWalletCreateRequest();
        request.setTradeAccountId(100L);

        ResponseEntity<String> response = new ResponseEntity<>(HttpStatus.INTERNAL_SERVER_ERROR);
        when(restTemplate.exchange(anyString(), eq(HttpMethod.POST), any(HttpEntity.class), eq(String.class)))
            .thenReturn(response);

        // When
        PrivyWalletCreateResponse result = cfWorkersApiService.createWallet(request);

        // Then
        assertNotNull(result);
        assertFalse(result.getSuccess());
        assertNotNull(result.getError());
    }

    @Test
    @DisplayName("createWallet - 请求异常")
    void testCreateWallet_Exception() {
        // Given
        PrivyWalletCreateRequest request = new PrivyWalletCreateRequest();
        request.setTradeAccountId(100L);

        when(restTemplate.exchange(anyString(), eq(HttpMethod.POST), any(HttpEntity.class), eq(String.class)))
            .thenThrow(new RuntimeException("Connection refused"));

        // When
        PrivyWalletCreateResponse result = cfWorkersApiService.createWallet(request);

        // Then
        assertNotNull(result);
        assertFalse(result.getSuccess());
        assertTrue(result.getError().contains("Connection refused"));
    }

    // ==================== 查询余额测试 ====================

    @Test
    @DisplayName("getBalance - 查询余额成功")
    void testGetBalance_Success() {
        // Given
        String responseBody = "{\"success\":true,\"balance\":\"1000.50\",\"token\":\"USDC\"}";
        ResponseEntity<String> response = new ResponseEntity<>(responseBody, HttpStatus.OK);
        when(restTemplate.exchange(anyString(), eq(HttpMethod.GET), any(HttpEntity.class), eq(String.class)))
            .thenReturn(response);

        // When
        PrivyBalanceResponse result = cfWorkersApiService.getBalance("WALLET-001");

        // Then
        assertNotNull(result);
        assertTrue(result.getSuccess());
    }

    @Test
    @DisplayName("getBalance - 查询余额失败")
    void testGetBalance_Failure() {
        // Given
        ResponseEntity<String> response = new ResponseEntity<>(HttpStatus.NOT_FOUND);
        when(restTemplate.exchange(anyString(), eq(HttpMethod.GET), any(HttpEntity.class), eq(String.class)))
            .thenReturn(response);

        // When
        PrivyBalanceResponse result = cfWorkersApiService.getBalance("UNKNOWN-WALLET");

        // Then
        assertNotNull(result);
        assertFalse(result.getSuccess());
    }

    // ==================== 提现测试 ====================

    @Test
    @DisplayName("withdraw - 提现成功")
    void testWithdraw_Success() {
        // Given
        PrivyWithdrawRequest request = new PrivyWithdrawRequest();
        request.setTradeAccountId(100L);
        request.setFromAddress("FROM");
        request.setToAddress("TO");
        request.setAmount(new BigDecimal("50.00"));
        request.setRequestId("REQ-001");

        String responseBody = "{\"success\":true,\"privyTransactionId\":\"COBO-TX-001\"}";
        ResponseEntity<String> response = new ResponseEntity<>(responseBody, HttpStatus.OK);
        when(restTemplate.exchange(anyString(), eq(HttpMethod.POST), any(HttpEntity.class), eq(String.class)))
            .thenReturn(response);

        // When
        PrivyWithdrawResponse result = cfWorkersApiService.withdraw(request);

        // Then
        assertNotNull(result);
        assertTrue(result.getSuccess());
        assertEquals("COBO-TX-001", result.getPrivyTransactionId());
    }

    @Test
    @DisplayName("withdraw - 提现失败")
    void testWithdraw_Failure() {
        // Given
        PrivyWithdrawRequest request = new PrivyWithdrawRequest();
        request.setTradeAccountId(100L);
        request.setAmount(new BigDecimal("50.00"));

        String responseBody = "{\"success\":false,\"error\":\"Insufficient balance\"}";
        ResponseEntity<String> response = new ResponseEntity<>(responseBody, HttpStatus.OK);
        when(restTemplate.exchange(anyString(), eq(HttpMethod.POST), any(HttpEntity.class), eq(String.class)))
            .thenReturn(response);

        // When
        PrivyWithdrawResponse result = cfWorkersApiService.withdraw(request);

        // Then
        assertNotNull(result);
        assertFalse(result.getSuccess());
        assertEquals("Insufficient balance", result.getError());
    }

    // ==================== 转账测试 ====================

    @Test
    @DisplayName("transfer - 转账成功")
    void testTransfer_Success() {
        // Given
        PrivyTransferRequest request = new PrivyTransferRequest();
        request.setTradeAccountId(100L);
        request.setFromAddress("FROM");
        request.setToAddress("TO");
        request.setAmount(new BigDecimal("30.00"));
        request.setChangeType(3);
        request.setRequestId("REQ-002");

        String responseBody = "{\"success\":true,\"privyTransactionId\":\"COBO-TX-002\"}";
        ResponseEntity<String> response = new ResponseEntity<>(responseBody, HttpStatus.OK);
        when(restTemplate.exchange(anyString(), eq(HttpMethod.POST), any(HttpEntity.class), eq(String.class)))
            .thenReturn(response);

        // When
        PrivyTransferResponse result = cfWorkersApiService.transfer(request);

        // Then
        assertNotNull(result);
        assertTrue(result.getSuccess());
        assertEquals("COBO-TX-002", result.getPrivyTransactionId());
    }

    // ==================== 获取待处理充值测试 ====================

    @Test
    @DisplayName("getPendingDeposits - 获取待处理充值成功")
    void testGetPendingDeposits_Success() {
        // Given
        String responseBody = "{\"success\":true,\"deposits\":[{\"privyTransactionId\":\"DEP-001\",\"amount\":\"100.00\"}]}";
        ResponseEntity<String> response = new ResponseEntity<>(responseBody, HttpStatus.OK);
        when(restTemplate.exchange(anyString(), eq(HttpMethod.GET), any(HttpEntity.class), eq(String.class)))
            .thenReturn(response);

        // When
        PrivyDepositsResponse result = cfWorkersApiService.getPendingDeposits(
            Arrays.asList("ADDR1", "ADDR2"), System.currentTimeMillis() - 3600000L
        );

        // Then
        assertNotNull(result);
        assertTrue(result.getSuccess());
    }

    // ==================== 获取交易状态测试 ====================

    @Test
    @DisplayName("getTransactionStatus - 获取交易状态成功")
    void testGetTransactionStatus_Success() {
        // Given
        String responseBody = "{\"success\":true,\"status\":\"SUCCESS\",\"txHash\":\"TX-HASH-001\"}";
        ResponseEntity<String> response = new ResponseEntity<>(responseBody, HttpStatus.OK);
        when(restTemplate.exchange(anyString(), eq(HttpMethod.GET), any(HttpEntity.class), eq(String.class)))
            .thenReturn(response);

        // When
        PrivyTransactionStatusResponse result = cfWorkersApiService.getTransactionStatus("COBO-TX-001");

        // Then
        assertNotNull(result);
        assertTrue(result.getSuccess());
        assertEquals("SUCCESS", result.getStatus());
        assertEquals("TX-HASH-001", result.getTxHash());
    }

    // ==================== 获取所有地址测试 ====================

    @Test
    @DisplayName("getAllAddresses - 获取所有钱包地址成功")
    void testGetAllAddresses_Success() {
        // Given
        String responseBody = "{\"success\":true,\"addresses\":[\"ADDR1\",\"ADDR2\",\"ADDR3\"]}";
        ResponseEntity<String> response = new ResponseEntity<>(responseBody, HttpStatus.OK);
        when(restTemplate.exchange(anyString(), eq(HttpMethod.GET), any(HttpEntity.class), eq(String.class)))
            .thenReturn(response);

        // When
        PrivyAddressesResponse result = cfWorkersApiService.getAllAddresses();

        // Then
        assertNotNull(result);
        assertTrue(result.getSuccess());
        assertEquals(3, result.getAddresses().size());
        assertTrue(result.getAddresses().contains("ADDR1"));
    }

    @Test
    @DisplayName("getAllAddresses - 获取失败")
    void testGetAllAddresses_Failure() {
        // Given
        when(restTemplate.exchange(anyString(), eq(HttpMethod.GET), any(HttpEntity.class), eq(String.class)))
            .thenThrow(new RuntimeException("Network error"));

        // When
        PrivyAddressesResponse result = cfWorkersApiService.getAllAddresses();

        // Then
        assertNotNull(result);
        assertFalse(result.getSuccess());
        assertTrue(result.getError().contains("Network error"));
    }
}
