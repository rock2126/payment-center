package org.trade.solana.listener;

import com.alibaba.fastjson.JSON;
import com.rabbitmq.client.Channel;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.amqp.core.Message;
import org.springframework.amqp.core.MessageProperties;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.trade.solana.config.CfWorkersApiConfig;
import org.trade.solana.constant.TradeMqConstant;
import org.trade.solana.entity.PrivyTransactionEntity;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.enums.PrivyTransactionType;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.service.IPrivyTransactionService;
import org.trade.solana.vo.privy.PrivyTransferResponse;
import org.trade.solana.vo.privy.PrivyWithdrawRequest;
import org.trade.solana.vo.privy.PrivyWithdrawResponse;

import java.math.BigDecimal;
import java.util.HashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * FundsChangeQueueHandler 单元测试
 */
@ExtendWith(MockitoExtension.class)
class FundsChangeQueueHandlerTest {

    @Mock
    private ICfWorkersApiService cfWorkersApiService;

    @Mock
    private IPrivyTransactionService privyTransactionService;

    @Mock
    private RabbitTemplate rabbitTemplate;

    @Mock
    private CfWorkersApiConfig cfWorkersApiConfig;

    @Mock
    private Channel channel;

    @Mock
    private Message message;

    @Mock
    private MessageProperties messageProperties;

    @InjectMocks
    private FundsChangeQueueHandler handler;

    @BeforeEach
    void setUp() {
        when(message.getMessageProperties()).thenReturn(messageProperties);
        when(messageProperties.getDeliveryTag()).thenReturn(1L);
        // 成交结算（消费 changeType=3 目标 / 退款 changeType=4 来源）统一走 MUSD LD 结算钱包
        lenient().when(cfWorkersApiConfig.getMusdLdAddress()).thenReturn("MUSD-LD");
    }

    private String buildMessage(Integer changeType, String walletAddress, String toAddress, 
                                BigDecimal amount, Long syncId) {
        Map<String, Object> params = new HashMap<>();
        params.put("syncId", syncId);
        params.put("walletAddress", walletAddress);
        params.put("changeType", changeType);
        params.put("amount", amount);
        params.put("currency", "USDC");
        params.put("businessId", "BIZ-001");
        params.put("remark", "Test transaction");
        params.put("tradeAccountId", 100L);
        params.put("toAddress", toAddress);
        return JSON.toJSONString(params);
    }

    /**
     * 创建带 data 的 PrivyWithdrawResponse
     */
    private PrivyWithdrawResponse createWithdrawResponse(boolean success, String privyTransactionId, String error) {
        PrivyWithdrawResponse response = new PrivyWithdrawResponse();
        response.setSuccess(success);
        if (success && privyTransactionId != null) {
            PrivyWithdrawResponse.WithdrawData data = new PrivyWithdrawResponse.WithdrawData();
            data.setPrivyTransactionId(privyTransactionId);
            response.setData(data);
        }
        if (error != null) {
            response.setError(error);
        }
        return response;
    }

    /**
     * 创建带 data 的 PrivyTransferResponse
     */
    private PrivyTransferResponse createTransferResponse(boolean success, String privyTransactionId, String error) {
        PrivyTransferResponse response = new PrivyTransferResponse();
        response.setSuccess(success);
        if (success && privyTransactionId != null) {
            PrivyTransferResponse.TransferData data = new PrivyTransferResponse.TransferData();
            data.setPrivyTransactionId(privyTransactionId);
            response.setData(data);
        }
        if (error != null) {
            response.setError(error);
        }
        return response;
    }

    // ==================== 充值消息测试 ====================

    @Test
    @DisplayName("处理充值消息 - 跳过处理（由轮询处理）")
    void testHandleDeposit_Skip() throws Exception {
        // Given
        String messageParams = buildMessage(1, "WALLET-001", null, new BigDecimal("100.00"), 1001L);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then
        verify(channel).basicAck(1L, false);
        // 充值由轮询处理，不应调用 API
        verify(cfWorkersApiService, never()).withdraw(any());
        verify(cfWorkersApiService, never()).transfer(any());
    }

    // ==================== 提现消息测试 ====================

    @Test
    @DisplayName("处理提现消息 - 成功")
    void testHandleWithdraw_Success() throws Exception {
        // Given
        String messageParams = buildMessage(2, "FROM-WALLET", "TO-EXTERNAL", new BigDecimal("50.00"), 1002L);
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-001");
        when(privyTransactionService.createWithdrawTransaction(
            anyLong(), anyLong(), anyString(), anyString(), any(BigDecimal.class), anyString(), anyString()
        )).thenReturn(entity);
        
        PrivyWithdrawResponse response = createWithdrawResponse(true, "COBO-TX-001", null);
        when(cfWorkersApiService.withdraw(any())).thenReturn(response);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then
        verify(privyTransactionService).createWithdrawTransaction(
            eq(1002L), eq(100L), eq("FROM-WALLET"), eq("TO-EXTERNAL"), 
            eq(new BigDecimal("50.00")), eq("BIZ-001"), eq("Test transaction")
        );
        verify(cfWorkersApiService).withdraw(any());
        verify(privyTransactionService).updateById(any());
        verify(channel).basicAck(1L, false);
    }

    @Test
    @DisplayName("处理提现消息 - 失败发送回执")
    void testHandleWithdraw_Failed() throws Exception {
        // Given
        String messageParams = buildMessage(2, "FROM-WALLET", "TO-EXTERNAL", new BigDecimal("50.00"), 1003L);
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-002");
        when(privyTransactionService.createWithdrawTransaction(
            anyLong(), anyLong(), anyString(), anyString(), any(BigDecimal.class), anyString(), anyString()
        )).thenReturn(entity);
        
        PrivyWithdrawResponse response = createWithdrawResponse(false, null, "Insufficient balance");
        when(cfWorkersApiService.withdraw(any())).thenReturn(response);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then
        verify(rabbitTemplate).convertAndSend(
            eq(TradeMqConstant.FUNDS_STATUS_EXCHANGE),
            eq(TradeMqConstant.FUNDS_STATUS_ROUTING_KEY),
            anyString()
        );
        verify(channel).basicAck(1L, false);
    }

    // ==================== 消费消息测试 ====================

    @Test
    @DisplayName("处理消费消息 - 成功")
    void testHandleConsume_Success() throws Exception {
        // Given
        // 消费 changeType=3：目标一律为 MUSD LD 结算钱包（忽略消息里的 toAddress）
        String messageParams = buildMessage(3, "FROM-WALLET", "PLATFORM-WALLET", new BigDecimal("30.00"), 1004L);


        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-003");
        when(privyTransactionService.createTransferTransaction(
            anyLong(), anyLong(), anyString(), anyString(), any(BigDecimal.class), anyInt(), anyString(), anyString()
        )).thenReturn(entity);

        PrivyTransferResponse response = createTransferResponse(true, "COBO-TX-002", null);
        when(cfWorkersApiService.transfer(any())).thenReturn(response);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then
        verify(privyTransactionService).createTransferTransaction(
            eq(1004L), eq(100L), eq("FROM-WALLET"), eq("MUSD-LD"),
            eq(new BigDecimal("30.00")), eq(3), eq("BIZ-001"), eq("Test transaction")
        );
        verify(cfWorkersApiService).transfer(any());
        verify(channel).basicAck(1L, false);
    }

    // ==================== 退款消息测试 ====================

    @Test
    @DisplayName("处理退款消息 - 成功")
    void testHandleRefund_Success() throws Exception {
        // Given
        // 退款场景：fromAddress 从配置获取 MUSD LD 结算钱包地址, toAddress 是 walletAddress
        // buildMessage(changeType, walletAddress, toAddress, amount, syncId)
        // 对于退款 changeType=4，walletAddress="USER-WALLET" 是退款目标地址
        String messageParams = buildMessage(4, "USER-WALLET", null, new BigDecimal("20.00"), 1005L);

        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-004");
        when(privyTransactionService.createTransferTransaction(
            anyLong(), anyLong(), anyString(), anyString(), any(BigDecimal.class), anyInt(), anyString(), anyString()
        )).thenReturn(entity);
        
        PrivyTransferResponse response = createTransferResponse(true, "COBO-TX-003", null);
        when(cfWorkersApiService.transfer(any())).thenReturn(response);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then
        // fromAddress = MUSD LD 结算钱包, toAddress = walletAddress
        verify(privyTransactionService).createTransferTransaction(
            eq(1005L), eq(100L), eq("MUSD-LD"), eq("USER-WALLET"),
            eq(new BigDecimal("20.00")), eq(4), eq("BIZ-001"), eq("Test transaction")
        );
        verify(cfWorkersApiService).transfer(any());
        verify(channel).basicAck(1L, false);
    }

    // ==================== 异常处理测试 ====================

    @Test
    @DisplayName("处理未知 changeType")
    void testHandleUnknownChangeType() throws Exception {
        // Given
        String messageParams = buildMessage(99, "WALLET", "TO", new BigDecimal("10.00"), 1006L);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then
        verify(channel).basicAck(1L, false);
        // 不应调用任何 API
        verify(cfWorkersApiService, never()).withdraw(any());
        verify(cfWorkersApiService, never()).transfer(any());
    }

    @Test
    @DisplayName("处理无效 JSON 消息")
    void testHandleInvalidJson() throws Exception {
        // Given
        String invalidJson = "not a valid json";

        // When
        handler.fundsChangeHandlerManualAck(invalidJson, message, channel);

        // Then
        verify(channel).basicAck(1L, false);
    }

    @Test
    @DisplayName("处理过程中异常会被捕获并 ACK")
    void testHandleException_CaughtAndAck() throws Exception {
        // Given - handleWithdraw 内部捕获异常，不会导致 basicRecover
        String messageParams = buildMessage(2, "FROM", "TO", new BigDecimal("50.00"), 1007L);
        when(privyTransactionService.createWithdrawTransaction(
            anyLong(), anyLong(), anyString(), anyString(), any(BigDecimal.class), anyString(), anyString()
        )).thenThrow(new RuntimeException("Database error"));

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then - 内部异常被捕获，消息仍然 ACK
        verify(channel).basicAck(1L, false);
    }

    // ==================== 边界条件测试 ====================

    @Test
    @DisplayName("处理零金额提现请求")
    void testHandleWithdraw_ZeroAmount() throws Exception {
        // Given
        String messageParams = buildMessage(2, "FROM", "TO", BigDecimal.ZERO, 2001L);
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-ZERO");
        when(privyTransactionService.createWithdrawTransaction(
            anyLong(), anyLong(), anyString(), anyString(), any(BigDecimal.class), anyString(), anyString()
        )).thenReturn(entity);
        
        PrivyWithdrawResponse response = createWithdrawResponse(true, "COBO-ZERO", null);
        when(cfWorkersApiService.withdraw(any())).thenReturn(response);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then
        verify(privyTransactionService).createWithdrawTransaction(
            eq(2001L), eq(100L), eq("FROM"), eq("TO"), 
            eq(BigDecimal.ZERO), eq("BIZ-001"), eq("Test transaction")
        );
        verify(channel).basicAck(1L, false);
    }

    @Test
    @DisplayName("处理极大金额交易")
    void testHandleTransfer_LargeAmount() throws Exception {
        // Given
        BigDecimal largeAmount = new BigDecimal("999999999999.999999");
        String messageParams = buildMessage(3, "FROM", "TO", largeAmount, 2002L);
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-LARGE");
        when(privyTransactionService.createTransferTransaction(
            anyLong(), anyLong(), anyString(), anyString(), any(BigDecimal.class), anyInt(), anyString(), anyString()
        )).thenReturn(entity);
        
        PrivyTransferResponse response = createTransferResponse(true, "COBO-LARGE", null);
        when(cfWorkersApiService.transfer(any())).thenReturn(response);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then
        verify(privyTransactionService).createTransferTransaction(
            anyLong(), anyLong(), anyString(), anyString(), 
            eq(largeAmount), eq(3), anyString(), anyString()
        );
        verify(channel).basicAck(1L, false);
    }

    @Test
    @DisplayName("处理空 walletAddress")
    void testHandle_NullWalletAddress() throws Exception {
        // Given
        String messageParams = buildMessage(2, null, "TO", new BigDecimal("10.00"), 2003L);
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-NULL-FROM");
        when(privyTransactionService.createWithdrawTransaction(
            anyLong(), anyLong(), isNull(), anyString(), any(BigDecimal.class), anyString(), anyString()
        )).thenReturn(entity);
        
        PrivyWithdrawResponse response = createWithdrawResponse(true, "COBO-NULL-FROM", null);
        when(cfWorkersApiService.withdraw(any())).thenReturn(response);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then - 即使地址为空，仍然正常处理
        verify(channel).basicAck(1L, false);
    }

    @Test
    @DisplayName("处理空 toAddress 的提现")
    void testHandleWithdraw_NullToAddress() throws Exception {
        // Given
        String messageParams = buildMessage(2, "FROM", null, new BigDecimal("10.00"), 2004L);
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-NULL-TO");
        when(privyTransactionService.createWithdrawTransaction(
            anyLong(), anyLong(), anyString(), isNull(), any(BigDecimal.class), anyString(), anyString()
        )).thenReturn(entity);
        
        PrivyWithdrawResponse response = createWithdrawResponse(false, null, "toAddress is required");
        when(cfWorkersApiService.withdraw(any())).thenReturn(response);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then
        verify(rabbitTemplate).convertAndSend(
            eq(TradeMqConstant.FUNDS_STATUS_EXCHANGE),
            eq(TradeMqConstant.FUNDS_STATUS_ROUTING_KEY),
            anyString()
        );
        verify(channel).basicAck(1L, false);
    }

    @Test
    @DisplayName("处理空 JSON 对象 - 当作未知 changeType 处理")
    void testHandleEmptyJsonObject() throws Exception {
        // Given - 空 JSON 没有 changeType，convertSyncTypeToChangeType 返回 -1
        String emptyJson = "{}";

        // When
        handler.fundsChangeHandlerManualAck(emptyJson, message, channel);

        // Then - 空 JSON 被当作未知 changeType 处理，正常 ACK
        verify(channel).basicAck(1L, false);
        verify(cfWorkersApiService, never()).withdraw(any());
        verify(cfWorkersApiService, never()).transfer(any());
    }

    @Test
    @DisplayName("处理负数 changeType")
    void testHandleNegativeChangeType() throws Exception {
        // Given
        String messageParams = buildMessage(-1, "FROM", "TO", new BigDecimal("10.00"), 2005L);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then - 负数 changeType 应该被忽略
        verify(channel).basicAck(1L, false);
        verify(cfWorkersApiService, never()).withdraw(any());
        verify(cfWorkersApiService, never()).transfer(any());
    }

    // ==================== API 响应边界测试 ====================

    @Test
    @DisplayName("提现 API 返回 null 响应")
    void testHandleWithdraw_NullResponse() throws Exception {
        // Given
        String messageParams = buildMessage(2, "FROM", "TO", new BigDecimal("50.00"), 2006L);
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-NULL-RESP");
        when(privyTransactionService.createWithdrawTransaction(
            anyLong(), anyLong(), anyString(), anyString(), any(BigDecimal.class), anyString(), anyString()
        )).thenReturn(entity);
        
        when(cfWorkersApiService.withdraw(any())).thenReturn(null);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then - null 响应应该被处理为失败
        verify(rabbitTemplate).convertAndSend(
            eq(TradeMqConstant.FUNDS_STATUS_EXCHANGE),
            eq(TradeMqConstant.FUNDS_STATUS_ROUTING_KEY),
            anyString()
        );
        verify(channel).basicAck(1L, false);
    }

    @Test
    @DisplayName("转账 API 返回 null 响应")
    void testHandleTransfer_NullResponse() throws Exception {
        // Given
        String messageParams = buildMessage(3, "FROM", "TO", new BigDecimal("30.00"), 2007L);
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-TRANSFER-NULL");
        when(privyTransactionService.createTransferTransaction(
            anyLong(), anyLong(), anyString(), anyString(), any(BigDecimal.class), anyInt(), anyString(), anyString()
        )).thenReturn(entity);
        
        when(cfWorkersApiService.transfer(any())).thenReturn(null);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then
        verify(rabbitTemplate).convertAndSend(
            eq(TradeMqConstant.FUNDS_STATUS_EXCHANGE),
            eq(TradeMqConstant.FUNDS_STATUS_ROUTING_KEY),
            anyString()
        );
        verify(channel).basicAck(1L, false);
    }

    @Test
    @DisplayName("API 调用抛出异常")
    void testHandleWithdraw_ApiThrowsException() throws Exception {
        // Given
        String messageParams = buildMessage(2, "FROM", "TO", new BigDecimal("50.00"), 2008L);
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-EXCEPTION");
        when(privyTransactionService.createWithdrawTransaction(
            anyLong(), anyLong(), anyString(), anyString(), any(BigDecimal.class), anyString(), anyString()
        )).thenReturn(entity);
        
        when(cfWorkersApiService.withdraw(any())).thenThrow(new RuntimeException("Network timeout"));

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then - 异常被内部捕获，消息 ACK
        verify(channel).basicAck(1L, false);
    }

    // ==================== 消息格式验证测试 ====================

    @Test
    @DisplayName("验证提现成功时发送的回执格式")
    void testWithdrawSuccess_ReceiptFormat() throws Exception {
        // Given
        String messageParams = buildMessage(2, "FROM-ADDR", "TO-EXTERNAL", new BigDecimal("100.00"), 3001L);
        
        PrivyTransactionEntity entity = new PrivyTransactionEntity();
        entity.setRequestId("REQ-FORMAT-TEST");
        when(privyTransactionService.createWithdrawTransaction(
            anyLong(), anyLong(), anyString(), anyString(), any(BigDecimal.class), anyString(), anyString()
        )).thenReturn(entity);
        
        PrivyWithdrawResponse response = createWithdrawResponse(true, "COBO-FORMAT-TEST", null);
        when(cfWorkersApiService.withdraw(any())).thenReturn(response);

        // When
        handler.fundsChangeHandlerManualAck(messageParams, message, channel);

        // Then
        ArgumentCaptor<PrivyWithdrawRequest> requestCaptor = ArgumentCaptor.forClass(PrivyWithdrawRequest.class);
        verify(cfWorkersApiService).withdraw(requestCaptor.capture());
        
        PrivyWithdrawRequest capturedRequest = requestCaptor.getValue();
        assertEquals(100L, capturedRequest.getTradeAccountId());
        assertEquals("FROM-ADDR", capturedRequest.getFromAddress());
        assertEquals("TO-EXTERNAL", capturedRequest.getToAddress());
        // amount 是 String 类型（最小单位），100.00 转为最小单位
        assertNotNull(capturedRequest.getAmount());
        assertEquals("REQ-FORMAT-TEST", capturedRequest.getRequestId());
    }
}
