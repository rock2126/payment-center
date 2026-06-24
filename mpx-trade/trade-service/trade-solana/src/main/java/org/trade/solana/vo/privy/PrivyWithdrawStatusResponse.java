package org.trade.solana.vo.privy;

import lombok.Data;

import java.io.Serializable;

/**
 * Worker GET /api/v1/withdraw/status?requestId={requestId} 响应
 *
 * 用于 Safeheron 出金的异步状态查询：
 * 当 privyTransactionId 是 Safeheron 内部 key（非 Solana 88位签名）时，
 * confirmedTransaction() 轮询此接口获取真实链上 txHash。
 */
@Data
public class PrivyWithdrawStatusResponse implements Serializable {

    private static final long serialVersionUID = 1L;

    /** 请求是否成功 */
    private Boolean ok;

    /** 错误信息（ok=false 时） */
    private String error;

    /** 出金状态数据 */
    private WithdrawStatusData data;

    @Data
    public static class WithdrawStatusData implements Serializable {
        private static final long serialVersionUID = 1L;

        /** 业务请求 ID（对应 PrivyWithdrawRequest.requestId） */
        private String requestId;

        /** Worker 内部幂等 key（"withdraw:{requestId}"） */
        private String txKey;

        /** Safeheron 内部 txKey（由 Safeheron API 返回） */
        private String safeheronTxId;

        /**
         * 链上实际交易 hash（Safeheron 完成签名并广播后由 webhook 回填）
         * Solana: 88 位 base58；ETH/Tron: 0x 开头十六进制
         * 状态未到 success 时为 null
         */
        private String txHash;

        /**
         * 出金状态：
         * pending | processing | broadcasting | success | failed | rejected
         */
        private String status;

        /** 目标收款地址 */
        private String toAddress;

        /** 金额（人类可读字符串，如 "10.5"） */
        private String amount;

        /** Safeheron coinKey（如 USDC_SPLTOKEN_SOLANA_MAINNET） */
        private String coin;

        /** 链类型（SOL | ETH | TRON | BSC） */
        private String chainType;
    }

    public boolean isOk() {
        return Boolean.TRUE.equals(ok);
    }

    public boolean isSuccess() {
        return isOk() && data != null && "success".equals(data.getStatus());
    }

    public String getTxHash() {
        return data != null ? data.getTxHash() : null;
    }
}
