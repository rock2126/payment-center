package org.trade.solana.vo.callback;

import com.fasterxml.jackson.databind.annotation.JsonSerialize;
import com.fasterxml.jackson.databind.ser.std.ToStringSerializer;
import lombok.Data;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import java.io.Serializable;
import java.math.BigDecimal;

/**
 * 上链记录状态返回 DTO
 *
 * mpx-trade 通过 POST /feign/client/solana/record-status-return 回调 trade-core。
 * 同一接口承载三种语义，trade-core 按以下规则区分：
 *
 * ┌──────────────────────────┬────────┬──────────┬──────────┬──────────┬──────────────────────────────────────────┐
 * │ 场景                     │ status │ fee      │ slot     │ error    │ trade-core 动作                          │
 * ├──────────────────────────┼────────┼──────────┼──────────┼──────────┼──────────────────────────────────────────┤
 * │ Memo 已发送（中间态）    │ true   │ null     │ null     │ null     │ status→20，写入 signature，等待链上确认   │
 * │ 链上确认成功             │ true   │ 有值     │ 有值     │ null     │ status→30，写入 fee/slot                  │
 * │ 出金最终完成             │ true   │ null     │ null     │ null     │ status→30，写入 signature + realTxHash    │
 * │ 链上确认失败（出金）     │ false  │ null     │ null     │ 错误信息 │ status→40，退回出金金额                   │
 * │ 链上确认失败（资金划转） │ false  │ null     │ null     │ 错误信息 │ 通知 trade-core 账目对齐（Privy 已转账）  │
 * └──────────────────────────┴────────┴──────────┴──────────┴──────────┴──────────────────────────────────────────┘
 *
 * 注：成交记录(10)、修改保证金(20) 链上失败不回调（无 Privy 资金转移，由 trade-core 决策是否重试）。
 * 注：realTxHash 仅"出金最终完成"场景有值——出金存在两笔链上交易（MUSD 回收 + 目标链真实出金），
 *     signature 装 MUSD 回收 hash，realTxHash 装目标链真实出金 hash；其余场景该字段恒为 null。
 */
@Data
public class RecordStatusReturnDTO implements Serializable {
    private static final long serialVersionUID = 1L;

    /**
     * trade_solana_sync 表主键
     */
    @NotNull(message = "solanaSyncId 不能为空")
    @JsonSerialize(using = ToStringSerializer.class)
    private Long solanaSyncId;

    /**
     * 操作结果：true=成功或中间态，false=失败（仅出金场景）
     */
    @NotNull(message = "status 不能为空")
    private Boolean status;

    /**
     * Gas 费；链上确认成功时有值，其余场景为 null
     */
    private BigDecimal fee;

    /**
     * 区块高度；链上确认成功时有值，其余场景为 null
     */
    private Long slot;

    /**
     * 链上错误信息；链上确认失败时有值，其余场景为 null
     */
    private String error;

    /**
     * Solana 交易签名；三种场景均有值
     */
    @NotBlank(message = "signature 不能为空")
    private String signature;

    /**
     * 出金真实链上 txHash（仅出金场景有值，其余场景为 null）。
     * 出金存在两笔链上交易：MUSD 回收（signature 字段）+ 目标链真实出金（本字段）。
     */
    private String realTxHash;

    /**
     * 场景1、2：status=true 时使用。
     * - fee/slot 均为 null → Memo 已发送中间态
     * - fee/slot 均有值   → 链上确认成功
     */
    public static RecordStatusReturnDTO success(Long solanaSyncId, String signature, BigDecimal fee, Long slot) {
        RecordStatusReturnDTO dto = new RecordStatusReturnDTO();
        dto.setSolanaSyncId(solanaSyncId);
        dto.setStatus(true);
        dto.setSignature(signature);
        dto.setFee(fee);
        dto.setSlot(slot);
        return dto;
    }

    /**
     * 出金最终完成专用：signature 传 MUSD 回收 hash，realTxHash 传出金目标链真实 txHash。
     */
    public static RecordStatusReturnDTO successWithdraw(Long solanaSyncId, String signature, String realTxHash) {
        RecordStatusReturnDTO dto = success(solanaSyncId, signature, null, null);
        dto.setRealTxHash(realTxHash);
        return dto;
    }

    /**
     * 场景3：status=false，链上确认失败（仅出金），trade-core 退款。
     */
    public static RecordStatusReturnDTO fail(Long solanaSyncId, String signature, String error) {
        RecordStatusReturnDTO dto = new RecordStatusReturnDTO();
        dto.setSolanaSyncId(solanaSyncId);
        dto.setStatus(false);
        dto.setSignature(signature);
        dto.setError(error);
        return dto;
    }
}
