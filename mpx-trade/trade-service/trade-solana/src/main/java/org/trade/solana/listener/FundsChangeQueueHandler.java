package org.trade.solana.listener;

import com.alibaba.fastjson.JSON;
import com.alibaba.fastjson.JSONObject;
import com.rabbitmq.client.Channel;
import lombok.extern.slf4j.Slf4j;
import org.springframework.amqp.core.Message;
import org.springframework.amqp.rabbit.annotation.RabbitHandler;
import org.springframework.amqp.rabbit.annotation.RabbitListener;
import org.springframework.amqp.rabbit.core.RabbitTemplate;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;
import org.trade.solana.config.CfWorkersApiConfig;
import org.trade.solana.constant.TradeMqConstant;
import org.trade.solana.entity.PrivyTransactionEntity;
import org.trade.solana.enums.PrivyTransactionStatus;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.service.IPrivyTransactionService;
import org.trade.solana.vo.privy.*;

import java.io.IOException;
import java.math.BigDecimal;
import java.util.HashMap;
import java.util.Map;

/**
 * 资金变更 MQ 处理器
 * 
 * 消费 funds.change.exchange / funds.change.record 队列消息
 * 处理 changeType:
 *   0 - 创建钱包（调用 Privy 创建钱包）
 *   1 - 充值（由轮询处理，此处忽略）
 *   2 - 提现（调用 Privy 提现）
 *   3 - 消费（调用 Privy 转账）
 *   4 - 退款（调用 Privy 转账）
 */
@Slf4j
// @Component  // MQ 已废弃，禁用
// @RabbitListener(queues = TradeMqConstant.FUNDS_CHANGE_QUEUE)
public class FundsChangeQueueHandler {

    @Autowired
    private ICfWorkersApiService cfWorkersApiService;

    @Autowired
    private IPrivyTransactionService privyTransactionService;

    @Autowired
    private RabbitTemplate rabbitTemplate;

    @Autowired
    private CfWorkersApiConfig cfWorkersApiConfig;

    /**
     * 监听资金变更队列消息
     * 
     * 参数格式：
     * {
     *   "syncSolanaId": 12312312,
     *   "syncSolanaType": "TRADE_RECORD", // TRADE_RECORD:成交记录, ADD_SUB_MARGIN:追加减少保证金, WITHDRAW:出金
     *   "accountAddress": "36LtzERPXcPR7JvNX49JcxGaCVWBGvVw4YQsZxiwrysd",
     *   "withdrawAddress": null,
     *   "amount": 100
     * }
     */
    @RabbitHandler
    public void fundsChangeHandlerManualAck(String messageParams, Message message, Channel channel) {
        final long deliveryTag = message.getMessageProperties().getDeliveryTag();
        try {
            log.info("资金变更队列，接收消息：{}", messageParams);

            if (JSON.isValidObject(messageParams)) {
                JSONObject params = JSONObject.parseObject(messageParams);
                
                // 兼容新旧参数格式
                Long syncId = params.getLong("syncSolanaId") != null ? params.getLong("syncSolanaId") : params.getLong("syncId");
                String walletAddress = params.getString("accountAddress") != null ? params.getString("accountAddress") : params.getString("walletAddress");
                String toAddress = params.getString("withdrawAddress") != null ? params.getString("withdrawAddress") : params.getString("toAddress");
                BigDecimal amount = params.getBigDecimal("amount");
                
                // syncSolanaType 转换为 changeType
                // amount > 0: LD池划转到交易账号钱包（退款）
                // amount < 0: 交易账号钱包划转到LD池（消费）
                Integer changeType = convertSyncTypeToChangeType(params.getString("syncSolanaType"), params.getInteger("changeType"), amount);
                
                // 取 amount 绝对值用于实际转账
                BigDecimal absAmount = amount != null ? amount.abs() : BigDecimal.ZERO;
                
                String currency = params.getString("currency");
                String businessId = params.getString("businessId");
                String remark = params.getString("remark");
                Long tradeAccountId = params.getLong("tradeAccountId");

                boolean success = false;
                String requestId = null;
                String errorMsg = null;

                switch (changeType) {
                    case 0:
                        // 创建钱包已迁移到 Feign 接口，MQ 不再处理
                        log.info("创建钱包请求 tradeAccountId={} 应走 Feign 接口，跳过", tradeAccountId);
                        success = true;
                        break;
                        
                    case 1:
                        // 充值：由轮询处理，这里只记录日志
                        log.info("充值消息 syncId={} 由轮询处理，跳过", syncId);
                        success = true;
                        break;
                        
                    case 2:
                        // 提现
                        OperationResult withdrawResult = handleWithdraw(syncId, tradeAccountId, walletAddress, toAddress, absAmount, businessId, remark);
                        success = withdrawResult.isSuccess();
                        errorMsg = withdrawResult.getErrorMsg();
                        // 成功时立即发送已提交回执（包含 privyTransactionId）
                        if (success) {
                            sendWithdrawSubmittedReceipt(syncId, withdrawResult.getPrivyTransactionId());
                        }
                        break;
                        
                    case 3:
                        // 消费（amount < 0 时触发，交易账号钱包划转到 MUSD LD 结算钱包）
                        // fromAddress: 用户钱包地址, toAddress: MUSD LD 结算钱包（取代协议金库）
                        String consumeToAddress = settlementVaultAddress();
                        if (consumeToAddress == null || consumeToAddress.isEmpty()) {
                            errorMsg = "消费转账失败：MUSD LD 结算地址(及回退协议金库)未配置";
                            log.error(errorMsg);
                            success = false;
                        } else {
                            OperationResult consumeResult = handleTransfer(syncId, tradeAccountId, walletAddress, consumeToAddress, absAmount, 3, businessId, remark);
                            success = consumeResult.isSuccess();
                            errorMsg = consumeResult.getErrorMsg();
                            if (success) {
                                sendTransferSubmittedReceipt(syncId, consumeResult.getPrivyTransactionId(), 3);
                            }
                        }
                        break;
                        
                    case 4:
                        // 退款（amount > 0 时触发，MUSD LD 结算钱包划转到交易账号钱包）
                        // fromAddress: MUSD LD 结算钱包（取代协议金库）, toAddress: 用户钱包地址
                        String refundFromAddress = settlementVaultAddress();
                        String refundToAddress = walletAddress; // 退款到用户钱包
                        if (refundFromAddress == null || refundFromAddress.isEmpty()) {
                            errorMsg = "退款转账失败：MUSD LD 结算地址(及回退协议金库)未配置";
                            log.error(errorMsg);
                            success = false;
                        } else {
                            OperationResult refundResult = handleTransfer(syncId, tradeAccountId, refundFromAddress, refundToAddress, absAmount, 4, businessId, remark);
                            success = refundResult.isSuccess();
                            errorMsg = refundResult.getErrorMsg();
                            if (success) {
                                sendTransferSubmittedReceipt(syncId, refundResult.getPrivyTransactionId(), 4);
                            }
                        }
                        break;
                        
                    default:
                        log.warn("未知的 changeType: {}", changeType);
                        errorMsg = "未知的 changeType: " + changeType;
                }

                // 如果立即失败，发送失败回执
                if (!success && errorMsg != null) {
                    sendStatusReceipt(syncId, null, 3, errorMsg);
                }
                // 成功的情况下，由轮询定时任务在交易确认后发送成功回执
            }

            // ACK 消息
            channel.basicAck(deliveryTag, false);
        } catch (Exception e) {
            log.error("资金变更处理异常: ", e);
            try {
                // 处理失败，重新压入MQ
                channel.basicRecover();
            } catch (IOException e1) {
                log.error("重新压入MQ异常: ", e1);
            }
        }
    }

    /**
     * 成交结算金库地址 = MUSD LD 结算钱包（platform_wallets type=musd_ld）。
     * 用于 changeType=3 消费目标 / changeType=4 退款来源。
     */
    private String settlementVaultAddress() {
        return cfWorkersApiConfig.getMusdLdAddress();
    }

    /**
     * 处理创建钱包
     * @param tradeAccountId 交易账户ID
     * @param currency 币种（默认 USDC）
     * @return 创建成功返回钱包地址，失败返回 null
     */
    private String handleCreateWallet(Long tradeAccountId, String currency) {
        try {
            log.info("开始创建钱包: tradeAccountId={}, currency={}", tradeAccountId, currency);
            
            // 构建创建钱包请求
            PrivyWalletCreateRequest request = new PrivyWalletCreateRequest();
            request.setTradeAccountId(tradeAccountId);
            // backend 使用 userId 作为账户标识，设置为 tradeAccountId
            request.setUserId(String.valueOf(tradeAccountId));
            // 钱包名称格式: wallet_{tradeAccountId}
            request.setWalletName("wallet_" + tradeAccountId);
            request.setToken(currency != null ? currency : "USDC");
            
            // 调用 backend API 创建钱包
            PrivyWalletCreateResponse response = cfWorkersApiService.createWallet(request);
            
            if (response != null && response.getSuccess() && response.getAddress() != null) {
                log.info("创建钱包成功: tradeAccountId={}, address={}", 
                    tradeAccountId, response.getAddress());
                return response.getAddress();
            } else {
                String error = response != null ? response.getError() : "Unknown error";
                log.error("创建钱包失败: tradeAccountId={}, error={}", tradeAccountId, error);
                return null;
            }
        } catch (Exception e) {
            log.error("创建钱包异常: tradeAccountId={}", tradeAccountId, e);
            return null;
        }
    }

    /**
     * 处理提现
     * @return OperationResult 包含成功状态和 privyTransactionId
     */
    private OperationResult handleWithdraw(Long syncId, Long tradeAccountId, String fromAddress, String toAddress, 
            BigDecimal amount, String businessId, String remark) {
        try {
            // 创建本地交易记录（传入 syncSolanaId）
            PrivyTransactionEntity entity = privyTransactionService.createWithdrawTransaction(
                syncId, tradeAccountId, fromAddress, toAddress, amount, businessId, remark);

            // 调用 backend API
            PrivyWithdrawRequest request = new PrivyWithdrawRequest();
            request.setTradeAccountId(tradeAccountId);
            request.setFromAddress(fromAddress);
            request.setToAddress(toAddress);
            request.setAmount(amount);
            request.setRequestId(entity.getRequestId());
            request.setMemo(remark);

            PrivyWithdrawResponse response = cfWorkersApiService.withdraw(request);

            if (response != null && response.getSuccess()) {
                // 更新 Privy 交易ID
                String privyTxId = response.getPrivyTransactionId();
                entity.setPrivyTransactionId(privyTxId);
                entity.setStatus(PrivyTransactionStatus.SUBMITTED);
                privyTransactionService.updateById(entity);
                log.info("提现请求成功: requestId={}, privyTxId={}", 
                    entity.getRequestId(), privyTxId);
                return OperationResult.success(privyTxId);
            } else {
                // 标记为待重试
                String errorMsg = response != null ? response.getError() : "Unknown error";
                entity.setStatus(PrivyTransactionStatus.RETRY);
                entity.setFailReason(errorMsg);
                privyTransactionService.updateById(entity);
                log.error("提现请求失败: {}", errorMsg);
                return OperationResult.fail(errorMsg);
            }
        } catch (Exception e) {
            log.error("处理提现异常: ", e);
            return OperationResult.fail("提现异常: " + e.getMessage());
        }
    }

    /**
     * 处理转账（消费/退款）
     * @return OperationResult 包含成功状态和 privyTransactionId
     */
    private OperationResult handleTransfer(Long syncId, Long tradeAccountId, String fromAddress, String toAddress,
            BigDecimal amount, Integer changeType, String businessId, String remark) {
        try {
            // 创建本地交易记录（传入 syncSolanaId）
            PrivyTransactionEntity entity = privyTransactionService.createTransferTransaction(
                syncId, tradeAccountId, fromAddress, toAddress, amount, changeType, businessId, remark);

            // 调用 backend API
            PrivyTransferRequest request = new PrivyTransferRequest();
            request.setTradeAccountId(tradeAccountId);
            request.setFromAddress(fromAddress);
            request.setToAddress(toAddress);
            request.setAmount(amount);
            request.setChangeType(changeType);
            request.setRequestId(entity.getRequestId());
            request.setMemo(remark);

            PrivyTransferResponse response = cfWorkersApiService.transfer(request);

            if (response != null && response.getSuccess()) {
                // 更新 Privy 交易ID
                String privyTxId = response.getPrivyTransactionId();
                entity.setPrivyTransactionId(privyTxId);
                entity.setStatus(PrivyTransactionStatus.SUBMITTED);
                privyTransactionService.updateById(entity);
                log.info("转账请求成功: requestId={}, privyTxId={}, changeType={}", 
                    entity.getRequestId(), privyTxId, changeType);
                return OperationResult.success(privyTxId);
            } else {
                // 标记为待重试
                String errorMsg = response != null ? response.getError() : "Unknown error";
                entity.setStatus(PrivyTransactionStatus.RETRY);
                entity.setFailReason(errorMsg);
                privyTransactionService.updateById(entity);
                log.error("转账请求失败: {}", errorMsg);
                return OperationResult.fail(errorMsg);
            }
        } catch (Exception e) {
            log.error("处理转账异常: ", e);
            return OperationResult.fail("转账异常: " + e.getMessage());
        }
    }

    /**
     * 发送状态回执到上游
     */
    private void sendStatusReceipt(Long syncId, String txHash, Integer status, String remark) {
        try {
            Map<String, Object> receipt = new HashMap<>();
            receipt.put("syncSolanaId", syncId);
            receipt.put("txHash", txHash);
            receipt.put("status", status); // 2-成功, 3-失败
            receipt.put("processTime", System.currentTimeMillis());
            receipt.put("remark", remark);

            rabbitTemplate.convertAndSend(
                TradeMqConstant.FUNDS_STATUS_EXCHANGE,
                TradeMqConstant.FUNDS_STATUS_ROUTING_KEY,
                JSON.toJSONString(receipt)
            );
            log.info("发送状态回执: {}", JSON.toJSONString(receipt));
        } catch (Exception e) {
            log.error("发送状态回执失败: ", e);
        }
    }

    /**
     * 发送钱包创建成功回执到上游
     * 按照接口文档格式：type=WALLET_CREATED
     */
    private void sendWalletCreatedReceipt(Long tradeAccountId, String address) {
        try {
            Map<String, Object> receipt = new HashMap<>();
            receipt.put("type", "WALLET_CREATED");
            receipt.put("tradeAccountId", tradeAccountId);
            receipt.put("address", address);
            receipt.put("timestamp", System.currentTimeMillis());

            rabbitTemplate.convertAndSend(
                TradeMqConstant.FUNDS_STATUS_EXCHANGE,
                TradeMqConstant.FUNDS_STATUS_ROUTING_KEY,
                JSON.toJSONString(receipt)
            );
            log.info("发送钱包创建成功回执: {}", JSON.toJSONString(receipt));
        } catch (Exception e) {
            log.error("发送钱包创建回执失败: ", e);
        }
    }

    /**
     * 发送提现已提交回执到上游
     * 立即返回 privyTransactionId，不等待链上确认
     */
    private void sendWithdrawSubmittedReceipt(Long syncId, String privyTransactionId) {
        try {
            Map<String, Object> receipt = new HashMap<>();
            receipt.put("type", "WITHDRAW_SUBMITTED");
            receipt.put("syncSolanaId", syncId);
            receipt.put("signature", privyTransactionId);
            receipt.put("status", 1); // 1-已提交/处理中
            receipt.put("timestamp", System.currentTimeMillis());
            receipt.put("remark", "提现请求已提交到Privy，等待链上确认");

            rabbitTemplate.convertAndSend(
                TradeMqConstant.FUNDS_STATUS_EXCHANGE,
                TradeMqConstant.FUNDS_STATUS_ROUTING_KEY,
                JSON.toJSONString(receipt)
            );
            log.info("发送提现已提交回执: syncId={}, privyTxId={}", syncId, privyTransactionId);
        } catch (Exception e) {
            log.error("发送提现已提交回执失败: ", e);
        }
    }

    /**
     * 发送转账已提交回执到上游
     * 立即返回 privyTransactionId，不等待链上确认
     */
    private void sendTransferSubmittedReceipt(Long syncId, String privyTransactionId, Integer changeType) {
        try {
            String typeStr = changeType == 3 ? "CONSUME_SUBMITTED" : "REFUND_SUBMITTED";
            Map<String, Object> receipt = new HashMap<>();
            receipt.put("type", typeStr);
            receipt.put("syncSolanaId", syncId);
            receipt.put("signature", privyTransactionId);
            receipt.put("status", 1); // 1-已提交/处理中
            receipt.put("timestamp", System.currentTimeMillis());
            receipt.put("remark", "转账请求已提交到Privy，等待链上确认");

            rabbitTemplate.convertAndSend(
                TradeMqConstant.FUNDS_STATUS_EXCHANGE,
                TradeMqConstant.FUNDS_STATUS_ROUTING_KEY,
                JSON.toJSONString(receipt)
            );
            log.info("发送转账已提交回执: syncId={}, privyTxId={}, type={}", syncId, privyTransactionId, typeStr);
        } catch (Exception e) {
            log.error("发送转账已提交回执失败: ", e);
        }
    }

    /**
     * 将 syncSolanaType 转换为 changeType
     * 
     * syncSolanaType:
     *   TRADE_RECORD - 成交记录 -> 3 (消费)
     *   ADD_SUB_MARGIN - 追加减少保证金 -> amount > 0 ? 4(退款) : 3(消费)
     *   WITHDRAW - 出金 -> 2 (提现)
     * 
     * @param syncSolanaType 同步类型字符串
     * @param changeType 如果已有 changeType 则直接返回
     * @param amount 金额，用于判断消费/退款方向
     * @return changeType
     */
    private Integer convertSyncTypeToChangeType(String syncSolanaType, Integer changeType, BigDecimal amount) {
        // 如果已有 changeType，直接使用
        if (changeType != null) {
            return changeType;
        }
        
        // 根据 syncSolanaType 转换
        if (syncSolanaType == null) {
            return -1; // 未知类型
        }
        
        switch (syncSolanaType) {
            case "TRADE_RECORD":
                // 成交记录：根据 amount 正负判断
                // amount > 0: LD池划转到交易账号钱包 -> 退款
                // amount < 0: 交易账号钱包划转到LD池 -> 消费
                if (amount != null && amount.compareTo(BigDecimal.ZERO) > 0) {
                    return 4; // 退款
                }
                return 3; // 消费
            case "ADD_SUB_MARGIN":
                // 追加减少保证金：根据 amount 正负判断
                // amount > 0: LD池划转到交易账号钱包 -> 退款
                // amount < 0: 交易账号钱包划转到LD池 -> 消费
                if (amount != null && amount.compareTo(BigDecimal.ZERO) > 0) {
                    return 4; // 退款
                }
                return 3; // 消费
            case "WITHDRAW":
                return 2; // 出金 -> 提现
            default:
                log.warn("未知的 syncSolanaType: {}", syncSolanaType);
                return -1;
        }
    }
}
