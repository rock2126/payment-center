package org.trade.solana.service;

import org.trade.solana.entity.TradeSolanaSyncEntity;

import java.math.BigDecimal;

/**
 * 交易系统回调服务接口
 * 
 * 用于在上链完成后回调交易系统
 */
public interface ITradeCoreCallbackService {

    /**
     * 回调上链记录状态（成功）
     * 
     * @param solanaSyncId 上链同步记录ID
     * @param signature 交易签名
     * @param fee Gas费
     * @param slot 区块高度
     * @return 是否回调成功
     */
    boolean callbackRecordStatusSuccess(Long solanaSyncId, String signature, BigDecimal fee, Long slot);

    /**
     * 回调上链记录状态（失败）
     * 用于出金失败时通知交易系统退回金额
     * 
     * @param solanaSyncId 上链同步记录ID
     * @param signature 交易签名
     * @param error 错误信息
     * @return 是否回调成功
     */
    boolean callbackRecordStatusFailed(Long solanaSyncId, String signature, String error);

    /**
     * 回调 Memo 已发送（中间态）
     *
     * mpx-trade 发送 Memo 上链成功后立即调用，通知 trade-core 更新
     * trade_solana_sync.status = 20（等待链上确认）并存储 signature。
     *
     * @param solanaSyncId trade_solana_sync 主键
     * @param signature    Solana 交易签名
     * @param tradeAccountId 交易账户ID（用于日志）
     * @return 是否回调成功
     */
    boolean callbackMemoSent(Long solanaSyncId, String signature, Long tradeAccountId);

    /**
     * 出金最终成功回调（用真实链上 txHash 完成 trade-core 记录）。
     *
     * 新出金流程专用：提交时不回调，Safeheron 确认成功后才调本方法，把真实 txHash 作为 trade-core 的
     * 首次（也是唯一一次）完成回调，避免提交时先发 txKey 把记录"完成"后再也改不了。
     *
     * 返回值（调用方据此决定是否停止轮询）：
     *   true  = trade-core 已接受成功，或该记录已是完成态（旧流程遗留，trade-core 回"已完成"）——均应置本地终态停止轮询；
     *   false = 可重试失败（网络异常 / trade-core 其它错误）——保持非终态，下一轮重试。
     *
     * @param solanaSyncId   trade_solana_sync 主键
     * @param musdTxHash     MUSD 回收交易 hash（用户→MUSD管理钱包，可能为空——余额为0时会跳过回收）
     * @param realTxHash     出金目标链真实交易 hash
     * @param tradeAccountId 交易账户ID（日志）
     */
    boolean callbackWithdrawFinalSuccess(Long solanaSyncId, String musdTxHash, String realTxHash, Long tradeAccountId);

    /**
     * 回调钱包充值
     *
     * @param tradeAccountId 交易账户ID
     * @param address 钱包地址
     * @param amount 充值金额
     * @param signature 交易签名
     * @param fee Gas费
     * @param slot 区块高度
     * @return 是否回调成功
     */
    boolean callbackWalletRecharge(Long tradeAccountId, String address, BigDecimal amount, 
                                   String signature, BigDecimal fee, Long slot);

    /**
     * 回调钱包充值（多链版本，含 coinKey）
     *
     * @param tradeAccountId 交易账户ID
     * @param address 钱包地址
     * @param amount 充值金额
     * @param signature 交易签名/txHash
     * @param fee Gas费
     * @param slot 区块高度
     * @param coinKey 币种Key (e.g. SOL_USDC, ETH_USDT, TRON_USDT)
     * @return 是否回调成功
     */
    boolean callbackWalletRecharge(Long tradeAccountId, String address, BigDecimal amount,
                                   String signature, BigDecimal fee, Long slot, String coinKey);

    /**
     * 回调钱包充值（多链版本，含 coinKey + 原始入金链网络 + 合约地址）
     *
     * @param tradeAccountId  交易账户ID
     * @param address         钱包地址
     * @param amount          充值金额
     * @param signature       交易签名/txHash
     * @param fee             Gas费
     * @param slot            区块高度
     * @param coinKey         币种Key (e.g. SOL_USDC, ETH_USDT, TRON_USDT)
     * @param chainNetwork    原始入金链网络：Ethereum / Tron / Solana
     * @param contractAddress 原始链上该币种合约地址
     * @return 是否回调成功
     */
    boolean callbackWalletRecharge(Long tradeAccountId, String address, BigDecimal amount,
                                   String signature, BigDecimal fee, Long slot, String coinKey,
                                   String chainNetwork, String contractAddress);

    /**
     * 回调钱包充值（MUSD 双钱包版本：区分【真实入金】和【MUSD 发放】两笔交易）
     *
     * @param tradeAccountId  交易账户ID
     * @param address         MUSD 交易钱包地址（trade-core 存此地址、以此匹配）
     * @param amount          充值金额（人类可读，= 入金额 1:1）
     * @param signature       MUSD 发放交易签名（Solana 链上 MUSD mint/transfer tx）
     * @param fee             Gas费
     * @param slot            区块高度
     * @param coinKey         币种Key (e.g. SOL_USDC, ETH_USDT, TRON_USDT)——真实入金信息
     * @param chainNetwork    原始入金链网络：Ethereum / Tron / Solana——真实入金信息
     * @param contractAddress 原始链上该币种合约地址——真实入金信息
     * @param depositTxHash   真实入金交易 hash（用户实际转入 USDC/USDT 的那笔链上交易，非 MUSD 发放交易）
     * @return 是否回调成功
     */
    boolean callbackWalletRecharge(Long tradeAccountId, String address, BigDecimal amount,
                                   String signature, BigDecimal fee, Long slot, String coinKey,
                                   String chainNetwork, String contractAddress, String depositTxHash);
}
