package org.trade.solana.listener;

import org.junit.jupiter.api.Test;
import org.trade.solana.enums.PrivyTransactionType;
import org.trade.solana.enums.TradeSyncType;

import java.math.BigDecimal;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class TradeSolanaSyncCronAdjustmentTest {

    @Test
    void adjustmentEnumAndAuditTypeAreRegistered() {
        assertEquals("90", TradeSyncType.ADJUSTMENT.getCode());
        assertEquals("资金调账", TradeSyncType.ADJUSTMENT.getName());
        assertEquals("TRANSFER_ADJUSTMENT", PrivyTransactionType.TRANSFER_ADJUSTMENT.getCode());
    }

    @Test
    void positiveAdjustmentPaysFromManagerWalletToUser() {
        assertTrue(TradeSolanaSyncCron.isMusdManagerFlow(TradeSyncType.ADJUSTMENT));
        assertEquals(6, TradeSolanaSyncCron.resolveMusdManagerChangeType(
            TradeSyncType.ADJUSTMENT, new BigDecimal("12.34")));
        assertEquals("adjustment", TradeSolanaSyncCron.resolveMusdManagerBizType(TradeSyncType.ADJUSTMENT));
    }

    @Test
    void negativeAdjustmentReclaimsFromUserToManagerWallet() {
        assertEquals(3, TradeSolanaSyncCron.resolveMusdManagerChangeType(
            TradeSyncType.ADJUSTMENT, new BigDecimal("-12.34")));
    }

    @Test
    void zeroOrMissingAdjustmentAmountIsRejected() {
        assertThrows(IllegalArgumentException.class, () ->
            TradeSolanaSyncCron.resolveMusdManagerChangeType(TradeSyncType.ADJUSTMENT, BigDecimal.ZERO));
        assertThrows(IllegalArgumentException.class, () ->
            TradeSolanaSyncCron.resolveMusdManagerChangeType(TradeSyncType.ADJUSTMENT, null));
    }

    @Test
    void fiatDirectionsRemainStrictAndUnchanged() {
        assertEquals(6, TradeSolanaSyncCron.resolveMusdManagerChangeType(
            TradeSyncType.FIAT_DEPOSIT, BigDecimal.ONE));
        assertEquals(3, TradeSolanaSyncCron.resolveMusdManagerChangeType(
            TradeSyncType.FIAT_WITHDRAWAL, BigDecimal.ONE.negate()));
        assertThrows(IllegalArgumentException.class, () ->
            TradeSolanaSyncCron.resolveMusdManagerChangeType(TradeSyncType.FIAT_DEPOSIT, BigDecimal.ONE.negate()));
        assertThrows(IllegalArgumentException.class, () ->
            TradeSolanaSyncCron.resolveMusdManagerChangeType(TradeSyncType.FIAT_WITHDRAWAL, BigDecimal.ONE));
    }
}
