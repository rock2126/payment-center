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
 * 用于 mpx-trade 上链完成后回调交易系统
 */
@Data
public class RecordStatusReturnDTO implements Serializable {
    private static final long serialVersionUID = 1L;

    /**
     * 交易同步ID（与 trade_solana_sync 表中的 ID 一致）
     */
    @NotNull(message = "solanaSyncId 不能为空")
    @JsonSerialize(using = ToStringSerializer.class)
    private Long solanaSyncId;

    /**
     * 同步状态
     * type 类型 10:成交记录, 20:修改保证金, 30:账户资金划转 状态只能为 true
     * type 类型 40:出金 可以为 true 或 false, false 会退回出金金额
     */
    @NotNull(message = "status 不能为空")
    private Boolean status;

    /**
     * Gas 费（可选）
     */
    private BigDecimal fee;

    /**
     * 区块高度（可选）
     */
    private Long slot;

    /**
     * 错误信息（可选）
     */
    private String error;

    /**
     * Solana 交易签名
     */
    @NotBlank(message = "signature 不能为空")
    private String signature;

    /**
     * 创建成功状态的 DTO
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
     * 创建失败状态的 DTO（用于出金失败）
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
