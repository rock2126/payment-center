package org.trade.solana.service;

import org.trade.solana.vo.cobo.*;

import java.util.List;

/**
 * Cloudflare Workers Backend API 服务接口
 * 用于调用 Cobo 钱包相关的 backend API
 */
public interface ICfWorkersApiService {

    // ==================== 钱包管理 ====================

    /**
     * 创建钱包地址
     * @param request 创建钱包请求
     * @return 创建结果，包含钱包地址
     */
    CoboWalletCreateResponse createWallet(CoboWalletCreateRequest request);

    /**
     * 查询钱包余额
     * @param address 钱包地址
     * @return 余额信息
     */
    CoboBalanceResponse getBalance(String address);

    // ==================== 交易操作 ====================

    /**
     * 发起提现
     * @param request 提现请求
     * @return 提现结果，包含 requestId
     */
    CoboWithdrawResponse withdraw(CoboWithdrawRequest request);

    /**
     * 发起转账（消费/退款）
     * @param request 转账请求
     * @return 转账结果，包含 requestId
     */
    CoboTransferResponse transfer(CoboTransferRequest request);

    // ==================== 状态查询（轮询用） ====================

    /**
     * 查询单笔交易状态
     * @param requestId 请求ID
     * @return 交易状态
     */
    CoboTransactionStatusResponse getTransactionStatus(String requestId);

    /**
     * 查询充值记录（轮询用）
     * @param address 钱包地址
     * @param lastId 上次查询的最后一条记录ID（分页用）
     * @param limit 每页数量
     * @return 充值记录列表
     */
    CoboDepositsResponse getDeposits(String address, String lastId, Integer limit);

    /**
     * 查询所有待处理的充值记录
     * @param addresses 钱包地址列表
     * @param since 开始时间戳（毫秒）
     * @return 充值记录列表
     */
    CoboDepositsResponse getPendingDeposits(List<String> addresses, Long since);

    /**
     * 获取待处理充值（带分页）
     * @param addresses 钱包地址列表
     * @param since 开始时间戳（毫秒）
     * @param limit 每页数量
     * @return 充值记录列表
     */
    CoboDepositsResponse getPendingDeposits(List<String> addresses, Long since, Integer limit);

    // ==================== 交易记录查询 ====================

    /**
     * 查询交易记录
     * @param address 钱包地址
     * @param page 页码
     * @param size 每页数量
     * @return 交易记录列表
     */
    CoboTransactionsResponse getTransactions(String address, Integer page, Integer size);

    // ==================== 钱包地址查询 ====================

    /**
     * 获取所有钱包地址（用于充值轮询）
     * @return 钱包地址列表
     */
    CoboAddressesResponse getAllAddresses();
}
