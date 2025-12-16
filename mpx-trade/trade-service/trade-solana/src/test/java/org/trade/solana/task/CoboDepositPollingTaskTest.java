package org.trade.solana.task;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.DisplayName;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.trade.solana.entity.CoboTransactionEntity;
import org.trade.solana.enums.CoboTransactionStatus;
import org.trade.solana.enums.CoboTransactionType;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.service.ICoboTransactionService;
import org.trade.solana.vo.cobo.CoboDepositsResponse;
import org.trade.solana.vo.cobo.CoboTransactionStatusResponse;

import java.math.BigDecimal;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;
import static org.mockito.Mockito.doThrow;

/**
 * CoboDepositPollingTask 单元测试
 */
@ExtendWith(MockitoExtension.class)
class CoboDepositPollingTaskTest {

    @Mock
    private ICoboTransactionService coboTransactionService;

    @Mock
    private ICfWorkersApiService cfWorkersApiService;

    @InjectMocks
    private CoboDepositPollingTask pollingTask;

    // ==================== 充值轮询测试 ====================

    @Test
    @DisplayName("pollDeposits - 没有活跃钱包地址时跳过")
    void testPollDeposits_NoAddresses() {
        // Given
        when(coboTransactionService.getActiveWalletAddresses()).thenReturn(null);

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
        when(coboTransactionService.getActiveWalletAddresses()).thenReturn(addresses);
        when(coboTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis() - 3600000L);

        CoboDepositsResponse.DepositRecord deposit = new CoboDepositsResponse.DepositRecord();
        deposit.setCoboTransactionId("COBO-DEP-001");
        deposit.setAddress("ADDR1");
        deposit.setFromAddress("EXTERNAL");
        deposit.setAmount(new BigDecimal("100.00"));
        deposit.setToken("USDC");
        deposit.setTxHash("TX-HASH");

        CoboDepositsResponse response = new CoboDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Collections.singletonList(deposit));

        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);
        when(coboTransactionService.isDepositProcessed("COBO-DEP-001")).thenReturn(false);
        when(coboTransactionService.saveDeposit(any())).thenReturn(true);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(coboTransactionService).saveDeposit(any(CoboTransactionEntity.class));
        verify(coboTransactionService).notifyDepositSuccess(any(CoboTransactionEntity.class));
        verify(coboTransactionService).updateLastDepositPollTime(anyLong());
    }

    @Test
    @DisplayName("pollDeposits - 跳过已处理的充值")
    void testPollDeposits_SkipProcessed() {
        // Given
        List<String> addresses = Arrays.asList("ADDR1");
        when(coboTransactionService.getActiveWalletAddresses()).thenReturn(addresses);
        when(coboTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis() - 3600000L);

        CoboDepositsResponse.DepositRecord deposit = new CoboDepositsResponse.DepositRecord();
        deposit.setCoboTransactionId("COBO-DEP-002");

        CoboDepositsResponse response = new CoboDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Collections.singletonList(deposit));

        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);
        when(coboTransactionService.isDepositProcessed("COBO-DEP-002")).thenReturn(true);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(coboTransactionService, never()).saveDeposit(any());
        verify(coboTransactionService, never()).notifyDepositSuccess(any());
    }

    @Test
    @DisplayName("pollDeposits - API 返回失败时不处理")
    void testPollDeposits_ApiFailure() {
        // Given
        when(coboTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1"));
        when(coboTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis());

        CoboDepositsResponse response = new CoboDepositsResponse();
        response.setSuccess(false);
        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(coboTransactionService, never()).saveDeposit(any());
    }

    // ==================== 交易状态轮询测试 ====================

    @Test
    @DisplayName("pollTransactionStatus - 没有待确认交易时跳过")
    void testPollTransactionStatus_NoTransactions() {
        // Given
        when(coboTransactionService.getPendingTransactions()).thenReturn(Collections.emptyList());

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(cfWorkersApiService, never()).getTransactionStatus(anyString());
    }

    @Test
    @DisplayName("pollTransactionStatus - 交易确认成功")
    void testPollTransactionStatus_Success() {
        // Given
        CoboTransactionEntity tx = new CoboTransactionEntity();
        tx.setId(1L);
        tx.setRequestId("REQ-001");
        tx.setCoboTransactionId("COBO-TX-001");
        tx.setType(CoboTransactionType.WITHDRAW);
        tx.setStatus(CoboTransactionStatus.SUBMITTED);

        when(coboTransactionService.getPendingTransactions()).thenReturn(Collections.singletonList(tx));

        CoboTransactionStatusResponse statusResponse = new CoboTransactionStatusResponse();
        statusResponse.setSuccess(true);
        statusResponse.setStatus("SUCCESS");
        statusResponse.setTxHash("TX-HASH-001");
        statusResponse.setConfirmations(10);
        when(cfWorkersApiService.getTransactionStatus("COBO-TX-001")).thenReturn(statusResponse);

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(coboTransactionService).updateById(any(CoboTransactionEntity.class));
        verify(coboTransactionService).notifyTransactionSuccess(any(CoboTransactionEntity.class));
    }

    @Test
    @DisplayName("pollTransactionStatus - 交易失败")
    void testPollTransactionStatus_Failed() {
        // Given
        CoboTransactionEntity tx = new CoboTransactionEntity();
        tx.setId(1L);
        tx.setRequestId("REQ-002");
        tx.setCoboTransactionId("COBO-TX-002");
        tx.setType(CoboTransactionType.WITHDRAW);
        tx.setStatus(CoboTransactionStatus.SUBMITTED);

        when(coboTransactionService.getPendingTransactions()).thenReturn(Collections.singletonList(tx));

        CoboTransactionStatusResponse statusResponse = new CoboTransactionStatusResponse();
        statusResponse.setSuccess(true);
        statusResponse.setStatus("FAILED");
        statusResponse.setFailReason("Insufficient balance");
        when(cfWorkersApiService.getTransactionStatus("COBO-TX-002")).thenReturn(statusResponse);

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(coboTransactionService).updateById(any(CoboTransactionEntity.class));
        verify(coboTransactionService).notifyTransactionFailed(any(CoboTransactionEntity.class));
    }

    @Test
    @DisplayName("pollTransactionStatus - 交易确认中")
    void testPollTransactionStatus_Confirming() {
        // Given
        CoboTransactionEntity tx = new CoboTransactionEntity();
        tx.setId(1L);
        tx.setRequestId("REQ-003");
        tx.setCoboTransactionId("COBO-TX-003");
        tx.setType(CoboTransactionType.WITHDRAW);
        tx.setStatus(CoboTransactionStatus.SUBMITTED);

        when(coboTransactionService.getPendingTransactions()).thenReturn(Collections.singletonList(tx));

        CoboTransactionStatusResponse statusResponse = new CoboTransactionStatusResponse();
        statusResponse.setSuccess(true);
        statusResponse.setStatus("CONFIRMING");
        statusResponse.setConfirmations(3);
        when(cfWorkersApiService.getTransactionStatus("COBO-TX-003")).thenReturn(statusResponse);

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(coboTransactionService).updateById(any(CoboTransactionEntity.class));
        verify(coboTransactionService, never()).notifyTransactionSuccess(any());
        verify(coboTransactionService, never()).notifyTransactionFailed(any());
    }

    // ==================== 重试失败交易测试 ====================

    @Test
    @DisplayName("retryFailedTransactions - 没有需要重试的交易")
    void testRetryFailedTransactions_NoTransactions() {
        // Given
        when(coboTransactionService.getRetryTransactions()).thenReturn(Collections.emptyList());

        // When
        pollingTask.retryFailedTransactions();

        // Then
        verify(coboTransactionService, never()).retryTransaction(any());
    }

    @Test
    @DisplayName("retryFailedTransactions - 重试交易")
    void testRetryFailedTransactions_Success() {
        // Given
        CoboTransactionEntity tx = new CoboTransactionEntity();
        tx.setId(1L);
        tx.setRequestId("REQ-004");
        tx.setStatus(CoboTransactionStatus.RETRY);
        tx.setRetryCount(1);

        when(coboTransactionService.getRetryTransactions()).thenReturn(Collections.singletonList(tx));

        // When
        pollingTask.retryFailedTransactions();

        // Then
        verify(coboTransactionService).retryTransaction(tx);
    }

    // ==================== 异常处理测试 ====================

    @Test
    @DisplayName("pollDeposits - 异常不影响后续执行")
    void testPollDeposits_Exception() {
        // Given
        when(coboTransactionService.getActiveWalletAddresses()).thenThrow(new RuntimeException("Database error"));

        // When - Should not throw
        pollingTask.pollDeposits();

        // Then - No exception thrown
        verify(cfWorkersApiService, never()).getPendingDeposits(anyList(), anyLong());
    }

    @Test
    @DisplayName("pollTransactionStatus - 异常不影响后续执行")
    void testPollTransactionStatus_Exception() {
        // Given
        when(coboTransactionService.getPendingTransactions()).thenThrow(new RuntimeException("Database error"));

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
        when(coboTransactionService.getActiveWalletAddresses()).thenReturn(Collections.emptyList());

        // When
        pollingTask.pollDeposits();

        // Then
        verify(cfWorkersApiService, never()).getPendingDeposits(anyList(), anyLong());
    }

    @Test
    @DisplayName("pollDeposits - API 返回 null 时不处理")
    void testPollDeposits_ApiReturnsNull() {
        // Given
        when(coboTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1"));
        when(coboTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis());
        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(null);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(coboTransactionService, never()).saveDeposit(any());
    }

    @Test
    @DisplayName("pollDeposits - API 返回空充值列表")
    void testPollDeposits_EmptyDeposits() {
        // Given
        when(coboTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1"));
        when(coboTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis());

        CoboDepositsResponse response = new CoboDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Collections.emptyList());
        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(coboTransactionService, never()).saveDeposit(any());
        verify(coboTransactionService).updateLastDepositPollTime(anyLong());
    }

    @Test
    @DisplayName("pollDeposits - 多个充值批量处理")
    void testPollDeposits_MultipleDeposits() {
        // Given
        when(coboTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1", "ADDR2"));
        when(coboTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis() - 3600000L);

        CoboDepositsResponse.DepositRecord deposit1 = new CoboDepositsResponse.DepositRecord();
        deposit1.setCoboTransactionId("COBO-DEP-BATCH-1");
        deposit1.setAddress("ADDR1");
        deposit1.setAmount(new BigDecimal("100.00"));

        CoboDepositsResponse.DepositRecord deposit2 = new CoboDepositsResponse.DepositRecord();
        deposit2.setCoboTransactionId("COBO-DEP-BATCH-2");
        deposit2.setAddress("ADDR2");
        deposit2.setAmount(new BigDecimal("200.00"));

        CoboDepositsResponse.DepositRecord deposit3 = new CoboDepositsResponse.DepositRecord();
        deposit3.setCoboTransactionId("COBO-DEP-BATCH-3");
        deposit3.setAddress("ADDR1");
        deposit3.setAmount(new BigDecimal("50.00"));

        CoboDepositsResponse response = new CoboDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Arrays.asList(deposit1, deposit2, deposit3));

        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);
        when(coboTransactionService.isDepositProcessed(anyString())).thenReturn(false);
        when(coboTransactionService.saveDeposit(any())).thenReturn(true);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(coboTransactionService, times(3)).saveDeposit(any(CoboTransactionEntity.class));
        verify(coboTransactionService, times(3)).notifyDepositSuccess(any(CoboTransactionEntity.class));
    }

    @Test
    @DisplayName("pollDeposits - 部分充值已处理")
    void testPollDeposits_PartiallyProcessed() {
        // Given
        when(coboTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1"));
        when(coboTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis() - 3600000L);

        CoboDepositsResponse.DepositRecord deposit1 = new CoboDepositsResponse.DepositRecord();
        deposit1.setCoboTransactionId("COBO-PARTIAL-1");
        deposit1.setAddress("ADDR1");

        CoboDepositsResponse.DepositRecord deposit2 = new CoboDepositsResponse.DepositRecord();
        deposit2.setCoboTransactionId("COBO-PARTIAL-2");
        deposit2.setAddress("ADDR1");

        CoboDepositsResponse response = new CoboDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Arrays.asList(deposit1, deposit2));

        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);
        when(coboTransactionService.isDepositProcessed("COBO-PARTIAL-1")).thenReturn(true); // 已处理
        when(coboTransactionService.isDepositProcessed("COBO-PARTIAL-2")).thenReturn(false); // 未处理
        when(coboTransactionService.saveDeposit(any())).thenReturn(true);

        // When
        pollingTask.pollDeposits();

        // Then
        verify(coboTransactionService, times(1)).saveDeposit(any(CoboTransactionEntity.class));
        verify(coboTransactionService, times(1)).notifyDepositSuccess(any(CoboTransactionEntity.class));
    }

    // ==================== 交易状态轮询边界测试 ====================

    @Test
    @DisplayName("pollTransactionStatus - 多个交易批量轮询")
    void testPollTransactionStatus_MultipleTransactions() {
        // Given
        CoboTransactionEntity tx1 = new CoboTransactionEntity();
        tx1.setId(1L);
        tx1.setRequestId("REQ-BATCH-1");
        tx1.setCoboTransactionId("COBO-BATCH-1");
        tx1.setType(CoboTransactionType.WITHDRAW);
        tx1.setStatus(CoboTransactionStatus.SUBMITTED);

        CoboTransactionEntity tx2 = new CoboTransactionEntity();
        tx2.setId(2L);
        tx2.setRequestId("REQ-BATCH-2");
        tx2.setCoboTransactionId("COBO-BATCH-2");
        tx2.setType(CoboTransactionType.TRANSFER_CONSUME);
        tx2.setStatus(CoboTransactionStatus.SUBMITTED);

        when(coboTransactionService.getPendingTransactions()).thenReturn(Arrays.asList(tx1, tx2));

        CoboTransactionStatusResponse status1 = new CoboTransactionStatusResponse();
        status1.setSuccess(true);
        status1.setStatus("SUCCESS");
        status1.setTxHash("HASH-1");
        when(cfWorkersApiService.getTransactionStatus("COBO-BATCH-1")).thenReturn(status1);

        CoboTransactionStatusResponse status2 = new CoboTransactionStatusResponse();
        status2.setSuccess(true);
        status2.setStatus("CONFIRMING");
        when(cfWorkersApiService.getTransactionStatus("COBO-BATCH-2")).thenReturn(status2);

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(cfWorkersApiService).getTransactionStatus("COBO-BATCH-1");
        verify(cfWorkersApiService).getTransactionStatus("COBO-BATCH-2");
        verify(coboTransactionService, times(2)).updateById(any(CoboTransactionEntity.class));
        verify(coboTransactionService, times(1)).notifyTransactionSuccess(any());
    }

    @Test
    @DisplayName("pollTransactionStatus - API 返回 null 时跳过")
    void testPollTransactionStatus_ApiReturnsNull() {
        // Given
        CoboTransactionEntity tx = new CoboTransactionEntity();
        tx.setId(1L);
        tx.setCoboTransactionId("COBO-NULL-STATUS");
        tx.setStatus(CoboTransactionStatus.SUBMITTED);

        when(coboTransactionService.getPendingTransactions()).thenReturn(Collections.singletonList(tx));
        when(cfWorkersApiService.getTransactionStatus("COBO-NULL-STATUS")).thenReturn(null);

        // When
        pollingTask.pollTransactionStatus();

        // Then
        verify(coboTransactionService, never()).updateById(any());
        verify(coboTransactionService, never()).notifyTransactionSuccess(any());
    }

    @Test
    @DisplayName("pollTransactionStatus - 未知状态处理")
    void testPollTransactionStatus_UnknownStatus() {
        // Given
        CoboTransactionEntity tx = new CoboTransactionEntity();
        tx.setId(1L);
        tx.setCoboTransactionId("COBO-UNKNOWN");
        tx.setStatus(CoboTransactionStatus.SUBMITTED);

        when(coboTransactionService.getPendingTransactions()).thenReturn(Collections.singletonList(tx));

        CoboTransactionStatusResponse statusResponse = new CoboTransactionStatusResponse();
        statusResponse.setSuccess(true);
        statusResponse.setStatus("UNKNOWN_STATUS");
        when(cfWorkersApiService.getTransactionStatus("COBO-UNKNOWN")).thenReturn(statusResponse);

        // When
        pollingTask.pollTransactionStatus();

        // Then - 未知状态不应导致通知
        verify(coboTransactionService, never()).notifyTransactionSuccess(any());
        verify(coboTransactionService, never()).notifyTransactionFailed(any());
    }

    // ==================== 重试测试增强 ====================

    @Test
    @DisplayName("retryFailedTransactions - 多个交易重试")
    void testRetryFailedTransactions_MultipleRetries() {
        // Given
        CoboTransactionEntity tx1 = new CoboTransactionEntity();
        tx1.setId(1L);
        tx1.setRequestId("RETRY-1");
        tx1.setStatus(CoboTransactionStatus.RETRY);
        tx1.setRetryCount(1);

        CoboTransactionEntity tx2 = new CoboTransactionEntity();
        tx2.setId(2L);
        tx2.setRequestId("RETRY-2");
        tx2.setStatus(CoboTransactionStatus.RETRY);
        tx2.setRetryCount(2);

        when(coboTransactionService.getRetryTransactions()).thenReturn(Arrays.asList(tx1, tx2));

        // When
        pollingTask.retryFailedTransactions();

        // Then
        verify(coboTransactionService).retryTransaction(tx1);
        verify(coboTransactionService).retryTransaction(tx2);
    }

    @Test
    @DisplayName("retryFailedTransactions - 重试过程异常不影响其他交易")
    void testRetryFailedTransactions_ExceptionDoesNotAffectOthers() {
        // Given
        CoboTransactionEntity tx1 = new CoboTransactionEntity();
        tx1.setId(1L);
        tx1.setRequestId("RETRY-ERROR-1");

        CoboTransactionEntity tx2 = new CoboTransactionEntity();
        tx2.setId(2L);
        tx2.setRequestId("RETRY-ERROR-2");

        when(coboTransactionService.getRetryTransactions()).thenReturn(Arrays.asList(tx1, tx2));
        
        // tx1 重试时抛异常
        doThrow(new RuntimeException("Retry failed")).when(coboTransactionService).retryTransaction(tx1);
        // tx2 正常

        // When
        pollingTask.retryFailedTransactions();

        // Then - 两个都应该被调用（即使 tx1 失败，tx2 仍然执行）
        verify(coboTransactionService).retryTransaction(tx1);
        verify(coboTransactionService).retryTransaction(tx2);
    }

    @Test
    @DisplayName("pollDeposits - saveDeposit 失败时不发送通知")
    void testPollDeposits_SaveFailsNoNotification() {
        // Given
        when(coboTransactionService.getActiveWalletAddresses()).thenReturn(Arrays.asList("ADDR1"));
        when(coboTransactionService.getLastDepositPollTime()).thenReturn(System.currentTimeMillis() - 3600000L);

        CoboDepositsResponse.DepositRecord deposit = new CoboDepositsResponse.DepositRecord();
        deposit.setCoboTransactionId("COBO-SAVE-FAIL");
        deposit.setAddress("ADDR1");

        CoboDepositsResponse response = new CoboDepositsResponse();
        response.setSuccess(true);
        response.setDeposits(Collections.singletonList(deposit));

        when(cfWorkersApiService.getPendingDeposits(anyList(), anyLong())).thenReturn(response);
        when(coboTransactionService.isDepositProcessed("COBO-SAVE-FAIL")).thenReturn(false);
        when(coboTransactionService.saveDeposit(any())).thenReturn(false); // 保存失败

        // When
        pollingTask.pollDeposits();

        // Then - 保存失败时不应发送通知
        verify(coboTransactionService).saveDeposit(any(CoboTransactionEntity.class));
        verify(coboTransactionService, never()).notifyDepositSuccess(any());
    }
}
