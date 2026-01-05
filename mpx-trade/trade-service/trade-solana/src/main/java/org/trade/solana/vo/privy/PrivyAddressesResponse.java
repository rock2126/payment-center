package org.trade.solana.vo.privy;

import lombok.Data;
import java.util.List;

/**
 * 钱包地址列表响应
 */
@Data
public class PrivyAddressesResponse {

    /**
     * 是否成功
     */
    private Boolean success;

    /**
     * 错误信息
     */
    private String error;

    /**
     * 钱包地址列表
     */
    private List<String> addresses;

    /**
     * 地址数量
     */
    private Integer count;
}
