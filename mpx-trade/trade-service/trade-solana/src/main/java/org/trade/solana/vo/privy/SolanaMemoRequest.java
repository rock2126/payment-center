package org.trade.solana.vo.privy;

import lombok.Data;

/**
 * Solana Memo 上链请求
 * Java 侧只传递 tradeAccountId + memo 内容
 * backend 负责构造交易、签名、发送
 */
@Data
public class SolanaMemoRequest {

    /**
     * 交易账户ID（用于查找对应的 Privy 钱包）
     */
    private Long tradeAccountId;

    /**
     * memo 内容（业务 JSON）
     */
    private String memo;

    /**
     * 业务类型（可选，用于日志标识）
     */
    private String type;

    /**
     * 关联信息（可选，用于追踪）
     */
    private String correlation;
}
