package org.trade.solana.task;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.trade.solana.entity.PrivyTransactionEntity;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.enums.PrivyTransactionType;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.service.IPrivyTransactionService;
import org.trade.solana.vo.privy.PrivyDepositsResponse;
import org.trade.solana.vo.privy.PrivyTransactionStatusResponse;

import java.math.BigDecimal;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.mockito.Mockito.doThrow;

/**
 * PrivyDepositPollingTask 单元测试
 */
@ExtendWith(MockitoExtension.class)
class PrivyDepositPollingTaskTest {

    @Mock
    private IPrivyTransactionService privyTransactionService;

    @Mock
    private ICfWorkersApiService cfWorkersApiService;

    @InjectMocks
    private PrivyDepositPollingTask pollingTask;

    // ==================== 充值轮询测试 ====================

    @Test
    @DisplayName("pollDeposits - 没有活跃钱包地址时跳过")
    void testPollDeposits_NoAddresses() {
        // Given
        when(privyTransactionService.getActiveWalletAddresses()).thenReturn(null);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(cfWorkersApiService, never()).getPendingDeposits(anyList(), anyLong());
    }

    @Test
    @DisplayName("pollDeposits - 成功处理新充值")
    void testPollDeposits_Success() {
        // Given
        List<String> addresses = Arrays.asList("ADDR1", "ADDR2");
        when(privyTransactionService.getActiveWalletAddresses()).thenReturn(addresses);
        when(privyTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis() - 3600000L);

        PrivyDepositsResponse.DepositRecord deposit = new PrivyDepositsResponse.DepositRecord();
        deposit.setPrivyTransactionId("COBO-DEP-001");
        deposit.setAddress("ADDR1");
        deposit.setFromAddress("EXTERNAL");
        deposit.setAmount(new BigDecimal("100.00"));
        deposit.setToken("USDC");
        deposit.setTxHash("TX-HASH");

        PrivyDepositsResponse response = new PrivyDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Collections.singletonList(deposit));

        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);
        when(privyTransactionService.isDepositProcessed("COBO-DEP-001")).thenReturn(false);
        when(privyTransactionService.saveDeposit(any())).thenReturn(true);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(privyTransactionService).saveDeposit(any(PrivyTransactionEntity.class));
        verify(privyTransactionService).notifyDepositSuccess(any(PrivyTransactionEntity.class));
        verify(privyTransactionService).updateLastDepositPollTime(anyLong());
    }

    @Test
    @DisplayName("pollDeposits - 跳过已处理的充值")
    void testPollDeposits_SkipProcessed() {
        // Given
        List<String> addresses = Arrays.asList("ADDR1");
        when(privyTransactionService.getActiveWalletAddresses()).thenReturn(addresses);
        when(privyTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis() - 3600000L);

        PrivyDepositsResponse.DepositRecord deposit = new PrivyDepositsResponse.DepositRecord();
        deposit.setPrivyTransactionId("COBO-DEP-002");

        PrivyDepositsResponse response = new PrivyDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Collections.singletonList(deposit));

        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);
        when(privyTransactionService.isDepositProcessed("COBO-DEP-002")).thenReturn(true);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(privyTransactionService, never()).saveDeposit(any());
        verify(privyTransactionService, never()).notifyDepositSuccess(any());
    }

    @Test
    @DisplayName("pollDeposits - API 返回失败时不处理")
    void testPollDeposits_ApiFailure() {
        // Given
        when(privyTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1"));
        when(privyTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis());

        PrivyDepositsResponse response = new PrivyDepositsResponse();
        response.setSuccess(false);
        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(privyTransactionService, never()).saveDeposit(any());
    }

    // ==================== 交易状态轮询测试 ====================

    @Test
    @DisplayName("pollTransactionStatus - 没有待确认交易时跳过")
    void testPollTransactionStatus_NoTransactions() {
        // Given
        when(privyTransactionService.getPendingTransactions()).thenReturn(Collections.emptyList());

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(cfWorkersApiService, never()).getTransactionStatus(anyString());
    }

    @Test
    @DisplayName("pollTransactionStatus - 交易确认成功")
    void testPollTransactionStatus_Success() {
        // Given
        PrivyTransactionEntity tx = new PrivyTransactionEntity();
        tx.setId(1L);
        tx.setRequestId("REQ-001");
        tx.setPrivyTransactionId("COBO-TX-001");
        tx.setType(PrivyTransactionType.WITHDRAW);
        tx.setStatus(PrivyTransactionStatus.SUBMITTED);

        when(privyTransactionService.getPendingTransactions()).thenReturn(Collections.singletonList(tx));

        PrivyTransactionStatusResponse statusResponse = new PrivyTransactionStatusResponse();
        statusResponse.setSuccess(true);
        statusResponse.setStatus("SUCCESS");
        statusResponse.setTxHash("TX-HASH-001");
        statusResponse.setConfirmations(10);
        when(cfWorkersApiService.getTransactionStatus("COBO-TX-001")).thenReturn(statusResponse);

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(privyTransactionService).updateById(any(PrivyTransactionEntity.class));
        verify(privyTransactionService).notifyTransactionSuccess(any(PrivyTransactionEntity.class));
    }

    @Test
    @DisplayName("pollTransactionStatus - 交易失败")
    void testPollTransactionStatus_Failed() {
        // Given
        PrivyTransactionEntity tx = new PrivyTransactionEntity();
        tx.setId(1L);
        tx.setRequestId("REQ-002");
        tx.setPrivyTransactionId("COBO-TX-002");
        tx.setType(PrivyTransactionType.WITHDRAW);
        tx.setStatus(PrivyTransactionStatus.SUBMITTED);

        when(privyTransactionService.getPendingTransactions()).thenReturn(Collections.singletonList(tx));

        PrivyTransactionStatusResponse statusResponse = new PrivyTransactionStatusResponse();
        statusResponse.setSuccess(true);
        statusResponse.setStatus("FAILED");
        statusResponse.setFailReason("Insufficient balance");
        when(cfWorkersApiService.getTransactionStatus("COBO-TX-002")).thenReturn(statusResponse);

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(privyTransactionService).updateById(any(PrivyTransactionEntity.class));
        verify(privyTransactionService).notifyTransactionFailed(any(PrivyTransactionEntity.class));
    }

    @Test
    @DisplayName("pollTransactionStatus - 交易确认中")
    void testPollTransactionStatus_Confirming() {
        // Given
        PrivyTransactionEntity tx = new PrivyTransactionEntity();
        tx.setId(1L);
        tx.setRequestId("REQ-003");
        tx.setPrivyTransactionId("COBO-TX-003");
        tx.setType(PrivyTransactionType.WITHDRAW);
        tx.setStatus(PrivyTransactionStatus.SUBMITTED);

        when(privyTransactionService.getPendingTransactions()).thenReturn(Collections.singletonList(tx));

        PrivyTransactionStatusResponse statusResponse = new PrivyTransactionStatusResponse();
        statusResponse.setSuccess(true);
        statusResponse.setStatus("CONFIRMING");
        statusResponse.setConfirmations(3);
        when(cfWorkersApiService.getTransactionStatus("COBO-TX-003")).thenReturn(statusResponse);

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(privyTransactionService).updateById(any(PrivyTransactionEntity.class));
        verify(privyTransactionService, never()).notifyTransactionSuccess(any());
        verify(privyTransactionService, never()).notifyTransactionFailed(any());
    }

    // ==================== 重试失败交易测试 ====================

    @Test
    @DisplayName("retryFailedTransactions - 没有需要重试的交易")
    void testRetryFailedTransactions_NoTransactions() {
        // Given
        when(privyTransactionService.getRetryTransactions()).thenReturn(Collections.emptyList());

        // When
        pollingTask.retryFailedTransactions();

        // Then
        verify(privyTransactionService, never()).retryTransaction(any());
    }

    @Test
    @DisplayName("retryFailedTransactions - 重试交易")
    void testRetryFailedTransactions_Success() {
        // Given
        PrivyTransactionEntity tx = new PrivyTransactionEntity();
        tx.setId(1L);
        tx.setRequestId("REQ-004");
        tx.setStatus(PrivyTransactionStatus.RETRY);
        tx.setRetryCount(1);

        when(privyTransactionService.getRetryTransactions()).thenReturn(Collections.singletonList(tx));

        // When
        pollingTask.retryFailedTransactions();

        // Then
        verify(privyTransactionService).retryTransaction(tx);
    }

    // ==================== 异常处理测试 ====================

    @Test
    @DisplayName("pollDeposits - 异常不影响后续执行")
    void testPollDeposits_Exception() {
        // Given
        when(privyTransactionService.getActiveWalletAddresses()).thenThrow(new RuntimeException("Database error"));

        // When - Should not throw
        pollingTask.pollDeposits();

        // Then - No exception thrown
        verify(cfWorkersApiService, never()).getPendingDeposits(anyList(), anyLong());
    }

    @Test
    @DisplayName("pollTransactionStatus - 异常不影响后续执行")
    void testPollTransactionStatus_Exception() {
        // Given
        when(privyTransactionService.getPendingTransactions()).thenThrow(new RuntimeException("Database error"));

        // When - Should not throw
        pollingTask.pollTransactionStatus();

        // Then - No exception thrown
        verify(cfWorkersApiService, never()).getTransactionStatus(anyString());
    }

    // ==================== 边界条件测试 ====================

    @Test
    @DisplayName("pollDeposits - 空地址列表时跳过")
    void testPollDeposits_EmptyAddressList() {
        // Given
        when(privyTransactionService.getActiveWalletAddresses()).thenReturn(Collections.emptyList());

        // When
        pollingTask.pollDeposits();

        // Then
        verify(cfWorkersApiService, never()).getPendingDeposits(anyList(), anyLong());
    }

    @Test
    @DisplayName("pollDeposits - API 返回 null 时不处理")
    void testPollDeposits_ApiReturnsNull() {
        // Given
        when(privyTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1"));
        when(privyTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis());
        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(null);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(privyTransactionService, never()).saveDeposit(any());
    }

    @Test
    @DisplayName("pollDeposits - API 返回空充值列表")
    void testPollDeposits_EmptyDeposits() {
        // Given
        when(privyTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1"));
        when(privyTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis());

        PrivyDepositsResponse response = new PrivyDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Collections.emptyList());
        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(privyTransactionService, never()).saveDeposit(any());
        verify(privyTransactionService).updateLastDepositPollTime(anyLong());
    }

    @Test
    @DisplayName("pollDeposits - 多个充值批量处理")
    void testPollDeposits_MultipleDeposits() {
        // Given
        when(privyTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1", "ADDR2"));
        when(privyTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis() - 3600000L);

        PrivyDepositsResponse.DepositRecord deposit1 = new PrivyDepositsResponse.DepositRecord();
        deposit1.setPrivyTransactionId("COBO-DEP-BATCH-1");
        deposit1.setAddress("ADDR1");
        deposit1.setAmount(new BigDecimal("100.00"));

        PrivyDepositsResponse.DepositRecord deposit2 = new PrivyDepositsResponse.DepositRecord();
        deposit2.setPrivyTransactionId("COBO-DEP-BATCH-2");
        deposit2.setAddress("ADDR2");
        deposit2.setAmount(new BigDecimal("200.00"));

        PrivyDepositsResponse.DepositRecord deposit3 = new PrivyDepositsResponse.DepositRecord();
        deposit3.setPrivyTransactionId("COBO-DEP-BATCH-3");
        deposit3.setAddress("ADDR1");
        deposit3.setAmount(new BigDecimal("50.00"));

        PrivyDepositsResponse response = new PrivyDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Arrays.asList(deposit1, deposit2, deposit3));

        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);
        when(privyTransactionService.isDepositProcessed(anyString())).thenReturn(false);
        when(privyTransactionService.saveDeposit(any())).thenReturn(true);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(privyTransactionService, times(3)).saveDeposit(any(PrivyTransactionEntity.class));
        verify(privyTransactionService, times(3)).notifyDepositSuccess(any(PrivyTransactionEntity.class));
    }

    @Test
    @DisplayName("pollDeposits - 部分充值已处理")
    void testPollDeposits_PartiallyProcessed() {
        // Given
        when(privyTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1"));
        when(privyTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis() - 3600000L);

        PrivyDepositsResponse.DepositRecord deposit1 = new PrivyDepositsResponse.DepositRecord();
        deposit1.setPrivyTransactionId("COBO-PARTIAL-1");
        deposit1.setAddress("ADDR1");

        PrivyDepositsResponse.DepositRecord deposit2 = new PrivyDepositsResponse.DepositRecord();
        deposit2.setPrivyTransactionId("COBO-PARTIAL-2");
        deposit2.setAddress("ADDR1");

        PrivyDepositsResponse response = new PrivyDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Arrays.asList(deposit1, deposit2));

        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);
        when(privyTransactionService.isDepositProcessed("COBO-PARTIAL-1")).thenReturn(true); // 已处理
        when(privyTransactionService.isDepositProcessed("COBO-PARTIAL-2")).thenReturn(false); // 未处理
        when(privyTransactionService.saveDeposit(any())).thenReturn(true);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(privyTransactionService, times(1)).saveDeposit(any(PrivyTransactionEntity.class));
        verify(privyTransactionService, times(1)).notifyDepositSuccess(any(PrivyTransactionEntity.class));
    }

    // ==================== 交易状态轮询边界测试 ====================

    @Test
    @DisplayName("pollTransactionStatus - 多个交易批量轮询")
    void testPollTransactionStatus_MultipleTransactions() {
        // Given
        PrivyTransactionEntity tx1 = new PrivyTransactionEntity();
        tx1.setId(1L);
        tx1.setRequestId("REQ-BATCH-1");
        tx1.setPrivyTransactionId("COBO-BATCH-1");
        tx1.setType(PrivyTransactionType.WITHDRAW);
        tx1.setStatus(PrivyTransactionStatus.SUBMITTED);

        PrivyTransactionEntity tx2 = new PrivyTransactionEntity();
        tx2.setId(2L);
        tx2.setRequestId("REQ-BATCH-2");
        tx2.setPrivyTransactionId("COBO-BATCH-2");
        tx2.setType(PrivyTransactionType.TRANSFER_CONSUME);
        tx2.setStatus(PrivyTransactionStatus.SUBMITTED);

        when(privyTransactionService.getPendingTransactions()).thenReturn(Arrays.asList(tx1, tx2));

        PrivyTransactionStatusResponse status1 = new PrivyTransactionStatusResponse();
        status1.setSuccess(true);
        status1.setStatus("SUCCESS");
        status1.setTxHash("HASH-1");
        when(cfWorkersApiService.getTransactionStatus("COBO-BATCH-1")).thenReturn(status1);

        PrivyTransactionStatusResponse status2 = new PrivyTransactionStatusResponse();
        status2.setSuccess(true);
        status2.setStatus("CONFIRMING");
        when(cfWorkersApiService.getTransactionStatus("COBO-BATCH-2")).thenReturn(status2);

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(cfWorkersApiService).getTransactionStatus("COBO-BATCH-1");
        verify(cfWorkersApiService).getTransactionStatus("COBO-BATCH-2");
        verify(privyTransactionService, times(2)).updateById(any(PrivyTransactionEntity.class));
        verify(privyTransactionService, times(1)).notifyTransactionSuccess(any());
    }

    @Test
    @DisplayName("pollTransactionStatus - API 返回 null 时跳过")
    void testPollTransactionStatus_ApiReturnsNull() {
        // Given
        PrivyTransactionEntity tx = new PrivyTransactionEntity();
        tx.setId(1L);
        tx.setPrivyTransactionId("COBO-NULL-STATUS");
        tx.setStatus(PrivyTransactionStatus.SUBMITTED);

        when(privyTransactionService.getPendingTransactions()).thenReturn(Collections.singletonList(tx));
        when(cfWorkersApiService.getTransactionStatus("COBO-NULL-STATUS")).thenReturn(null);

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(privyTransactionService, never()).updateById(any());
        verify(privyTransactionService, never()).notifyTransactionSuccess(any());
    }

    @Test
    @DisplayName("pollTransactionStatus - 未知状态处理")
    void testPollTransactionStatus_UnknownStatus() {
        // Given
        PrivyTransactionEntity tx = new PrivyTransactionEntity();
        tx.setId(1L);
        tx.setPrivyTransactionId("COBO-UNKNOWN");
        tx.setStatus(PrivyTransactionStatus.SUBMITTED);

        when(privyTransactionService.getPendingTransactions()).thenReturn(Collections.singletonList(tx));

        PrivyTransactionStatusResponse statusResponse = new PrivyTransactionStatusResponse();
        statusResponse.setSuccess(true);
        statusResponse.setStatus("UNKNOWN_STATUS");
        when(cfWorkersApiService.getTransactionStatus("COBO-UNKNOWN")).thenReturn(statusResponse);

        // When
        pollingTask.pollTransactionStatus();

        // Then - 未知状态不应导致通知
        verify(privyTransactionService, never()).notifyTransactionSuccess(any());
        verify(privyTransactionService, never()).notifyTransactionFailed(any());
    }

    // ==================== 重试测试增强 ====================

    @Test
    @DisplayName("retryFailedTransactions - 多个交易重试")
    void testRetryFailedTransactions_MultipleRetries() {
        // Given
        PrivyTransactionEntity tx1 = new PrivyTransactionEntity();
        tx1.setId(1L);
        tx1.setRequestId("RETRY-1");
        tx1.setStatus(PrivyTransactionStatus.RETRY);
        tx1.setRetryCount(1);

        PrivyTransactionEntity tx2 = new PrivyTransactionEntity();
        tx2.setId(2L);
        tx2.setRequestId("RETRY-2");
        tx2.setStatus(PrivyTransactionStatus.RETRY);
        tx2.setRetryCount(2);

        when(privyTransactionService.getRetryTransactions()).thenReturn(Arrays.asList(tx1, tx2));

        // When
        pollingTask.retryFailedTransactions();

        // Then
        verify(privyTransactionService).retryTransaction(tx1);
        verify(privyTransactionService).retryTransaction(tx2);
    }

    @Test
    @DisplayName("retryFailedTransactions - 重试过程异常不影响其他交易")
    void testRetryFailedTransactions_ExceptionDoesNotAffectOthers() {
        // Given
        PrivyTransactionEntity tx1 = new PrivyTransactionEntity();
        tx1.setId(1L);
        tx1.setRequestId("RETRY-ERROR-1");

        PrivyTransactionEntity tx2 = new PrivyTransactionEntity();
        tx2.setId(2L);
        tx2.setRequestId("RETRY-ERROR-2");

        when(privyTransactionService.getRetryTransactions()).thenReturn(Arrays.asList(tx1, tx2));
        
        // tx1 重试时抛异常
        doThrow(new RuntimeException("Retry failed")).when(privyTransactionService).retryTransaction(tx1);
        // tx2 正常

        // When
        pollingTask.retryFailedTransactions();

        // Then - 两个都应该被调用（即使 tx1 失败，tx2 仍然执行）
        verify(privyTransactionService).retryTransaction(tx1);
        verify(privyTransactionService).retryTransaction(tx2);
    }

    @Test
    @DisplayName("pollDeposits - saveDeposit 失败时不发送通知")
    void testPollDeposits_SaveFailsNoNotification() {
        // Given
        when(privyTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1"));
        when(privyTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis() - 3600000L);

        PrivyDepositsResponse.DepositRecord deposit = new PrivyDepositsResponse.DepositRecord();
        deposit.setPrivyTransactionId("COBO-SAVE-FAIL");
        deposit.setAddress("ADDR1");

        PrivyDepositsResponse response = new PrivyDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Collections.singletonList(deposit));

        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);
        when(privyTransactionService.isDepositProcessed("COBO-SAVE-FAIL")).thenReturn(false);
        when(privyTransactionService.saveDeposit(any())).thenReturn(false); // 保存失败

        // When
        pollingTask.pollDeposits();

        // Then - 保存失败时不应发送通知
        verify(privyTransactionService).saveDeposit(any(PrivyTransactionEntity.class));
        verify(privyTransactionService, never()).notifyDepositSuccess(any());
    }
}
