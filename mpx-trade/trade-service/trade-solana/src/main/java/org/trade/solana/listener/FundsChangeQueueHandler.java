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
import org.trade.solana.constant.TradeMqConstant;
import org.trade.solana.entity.CoboTransactionEntity;
import org.trade.solana.enums.CoboTransactionStatus;
import org.trade.solana.service.ICfWorkersApiService;
import org.trade.solana.service.ICoboTransactionService;
import org.trade.solana.vo.cobo.*;

import java.io.IOException;
import java.math.BigDecimal;
import java.util.HashMap;
import java.util.Map;

/**
 * 资金变更 MQ 处理器
 * 
 * 消费 funds.change.exchange / funds.change.record 队列消息
 * 处理 changeType:
 *   0 - 创建钱包（调用 Cobo 创建钱包）
 *   1 - 充值（由轮询处理，此处忽略）
 *   2 - 提现（调用 Cobo 提现）
 *   3 - 消费（调用 Cobo 转账）
 *   4 - 退款（调用 Cobo 转账）
 */
@Slf4j
@Component
@RabbitListener(queues = TradeMqConstant.FUNDS_CHANGE_QUEUE)
public class FundsChangeQueueHandler {

    @Autowired
    private ICfWorkersApiService cfWorkersApiService;

    @Autowired
    private ICoboTransactionService coboTransactionService;

    @Autowired
    private RabbitTemplate rabbitTemplate;

    /**
     * 监听资金变更队列消息
     */
    @RabbitHandler
    public void fundsChangeHandlerManualAck(String messageParams, Message message, Channel channel) {
        final long deliveryTag = message.getMessageProperties().getDeliveryTag();
        try {
            log.info("资金变更队列，接收消息：{}", messageParams);

            if (JSON.isValidObject(messageParams)) {
                JSONObject params = JSONObject.parseObject(messageParams);
                
                Long syncId = params.getLong("syncId");
                String walletAddress = params.getString("walletAddress");
                Integer changeType = params.getInteger("changeType");
                BigDecimal amount = params.getBigDecimal("amount");
                String currency = params.getString("currency");
                String businessId = params.getString("businessId");
                String remark = params.getString("remark");
                Long tradeAccountId = params.getLong("tradeAccountId");
                String toAddress = params.getString("toAddress"); // 提现目标地址

                boolean success = false;
                String requestId = null;
                String errorMsg = null;

                switch (changeType) {
                    case 0:
                        // 创建钱包
                        String newAddress = handleCreateWallet(tradeAccountId, currency);
                        if (newAddress != null) {
                            success = true;
                            // 发送钱包创建成功回执
                            sendWalletCreatedReceipt(tradeAccountId, newAddress);
                        } else {
                            errorMsg = "创建钱包失败";
                        }
                        break;
                        
                    case 1:
                        // 充值：由轮询处理，这里只记录日志
                        log.info("充值消息 syncId={} 由轮询处理，跳过", syncId);
                        success = true;
                        break;
                        
                    case 2:
                        // 提现
                        OperationResult withdrawResult = handleWithdraw(syncId, tradeAccountId, walletAddress, toAddress, amount, businessId, remark);
                        success = withdrawResult.isSuccess();
                        errorMsg = withdrawResult.getErrorMsg();
                        // 成功时立即发送已提交回执（包含 coboTransactionId）
                        if (success) {
                            sendWithdrawSubmittedReceipt(syncId, withdrawResult.getCoboTransactionId());
                        }
                        break;
                        
                    case 3:
                        // 消费
                        OperationResult consumeResult = handleTransfer(syncId, tradeAccountId, walletAddress, toAddress, amount, 3, businessId, remark);
                        success = consumeResult.isSuccess();
                        errorMsg = consumeResult.getErrorMsg();
                        if (success) {
                            sendTransferSubmittedReceipt(syncId, consumeResult.getCoboTransactionId(), 3);
                        }
                        break;
                        
                    case 4:
                        // 退款
                        OperationResult refundResult = handleTransfer(syncId, tradeAccountId, walletAddress, toAddress, amount, 4, businessId, remark);
                        success = refundResult.isSuccess();
                        errorMsg = refundResult.getErrorMsg();
                        if (success) {
                            sendTransferSubmittedReceipt(syncId, refundResult.getCoboTransactionId(), 4);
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
     * 处理创建钱包
     * @param tradeAccountId 交易账户ID
     * @param currency 币种（默认 USDC）
     * @return 创建成功返回钱包地址，失败返回 null
     */
    private String handleCreateWallet(Long tradeAccountId, String currency) {
        try {
            log.info("开始创建钱包: tradeAccountId={}, currency={}", tradeAccountId, currency);
            
            // 构建创建钱包请求
            CoboWalletCreateRequest request = new CoboWalletCreateRequest();
            request.setTradeAccountId(tradeAccountId);
            // backend 使用 userId 作为账户标识，设置为 tradeAccountId
            request.setUserId(String.valueOf(tradeAccountId));
            // 钱包名称格式: wallet_{tradeAccountId}
            request.setWalletName("wallet_" + tradeAccountId);
            request.setToken(currency != null ? currency : "USDC");
            
            // 调用 backend API 创建钱包
            CoboWalletCreateResponse response = cfWorkersApiService.createWallet(request);
            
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
     * @return OperationResult 包含成功状态和 coboTransactionId
     */
    private OperationResult handleWithdraw(Long syncId, Long tradeAccountId, String fromAddress, String toAddress, 
            BigDecimal amount, String businessId, String remark) {
        try {
            // 创建本地交易记录
            CoboTransactionEntity entity = coboTransactionService.createWithdrawTransaction(
                tradeAccountId, fromAddress, toAddress, amount, businessId, remark);

            // 调用 backend API
            CoboWithdrawRequest request = new CoboWithdrawRequest();
            request.setTradeAccountId(tradeAccountId);
            request.setFromAddress(fromAddress);
            request.setToAddress(toAddress);
            request.setAmount(amount);
            request.setRequestId(entity.getRequestId());
            request.setMemo(remark);

            CoboWithdrawResponse response = cfWorkersApiService.withdraw(request);

            if (response != null && response.getSuccess()) {
                // 更新 Cobo 交易ID
                String coboTxId = response.getCoboTransactionId();
                entity.setCoboTransactionId(coboTxId);
                entity.setStatus(CoboTransactionStatus.SUBMITTED);
                coboTransactionService.updateById(entity);
                log.info("提现请求成功: requestId={}, coboTxId={}", 
                    entity.getRequestId(), coboTxId);
                return OperationResult.success(coboTxId);
            } else {
                // 标记为待重试
                String errorMsg = response != null ? response.getError() : "Unknown error";
                entity.setStatus(CoboTransactionStatus.RETRY);
                entity.setFailReason(errorMsg);
                coboTransactionService.updateById(entity);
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
     * @return OperationResult 包含成功状态和 coboTransactionId
     */
    private OperationResult handleTransfer(Long syncId, Long tradeAccountId, String fromAddress, String toAddress,
            BigDecimal amount, Integer changeType, String businessId, String remark) {
        try {
            // 创建本地交易记录
            CoboTransactionEntity entity = coboTransactionService.createTransferTransaction(
                tradeAccountId, fromAddress, toAddress, amount, changeType, businessId, remark);

            // 调用 backend API
            CoboTransferRequest request = new CoboTransferRequest();
            request.setTradeAccountId(tradeAccountId);
            request.setFromAddress(fromAddress);
            request.setToAddress(toAddress);
            request.setAmount(amount);
            request.setChangeType(changeType);
            request.setRequestId(entity.getRequestId());
            request.setMemo(remark);

            CoboTransferResponse response = cfWorkersApiService.transfer(request);

            if (response != null && response.getSuccess()) {
                // 更新 Cobo 交易ID
                String coboTxId = response.getCoboTransactionId();
                entity.setCoboTransactionId(coboTxId);
                entity.setStatus(CoboTransactionStatus.SUBMITTED);
                coboTransactionService.updateById(entity);
                log.info("转账请求成功: requestId={}, coboTxId={}, changeType={}", 
                    entity.getRequestId(), coboTxId, changeType);
                return OperationResult.success(coboTxId);
            } else {
                // 标记为待重试
                String errorMsg = response != null ? response.getError() : "Unknown error";
                entity.setStatus(CoboTransactionStatus.RETRY);
                entity.setFailReason(errorMsg);
                coboTransactionService.updateById(entity);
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
            receipt.put("syncId", syncId);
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
     * 立即返回 coboTransactionId，不等待链上确认
     */
    private void sendWithdrawSubmittedReceipt(Long syncId, String coboTransactionId) {
        try {
            Map<String, Object> receipt = new HashMap<>();
            receipt.put("type", "WITHDRAW_SUBMITTED");
            receipt.put("syncId", syncId);
            receipt.put("coboTransactionId", coboTransactionId);
            receipt.put("status", 1); // 1-已提交/处理中
            receipt.put("timestamp", System.currentTimeMillis());
            receipt.put("remark", "提现请求已提交到Cobo，等待链上确认");

            rabbitTemplate.convertAndSend(
                TradeMqConstant.FUNDS_STATUS_EXCHANGE,
                TradeMqConstant.FUNDS_STATUS_ROUTING_KEY,
                JSON.toJSONString(receipt)
            );
            log.info("发送提现已提交回执: syncId={}, coboTxId={}", syncId, coboTransactionId);
        } catch (Exception e) {
            log.error("发送提现已提交回执失败: ", e);
        }
    }

    /**
     * 发送转账已提交回执到上游
     * 立即返回 coboTransactionId，不等待链上确认
     */
    private void sendTransferSubmittedReceipt(Long syncId, String coboTransactionId, Integer changeType) {
        try {
            String typeStr = changeType == 3 ? "CONSUME_SUBMITTED" : "REFUND_SUBMITTED";
            Map<String, Object> receipt = new HashMap<>();
            receipt.put("type", typeStr);
            receipt.put("syncId", syncId);
            receipt.put("coboTransactionId", coboTransactionId);
            receipt.put("status", 1); // 1-已提交/处理中
            receipt.put("timestamp", System.currentTimeMillis());
            receipt.put("remark", "转账请求已提交到Cobo，等待链上确认");

            rabbitTemplate.convertAndSend(
                TradeMqConstant.FUNDS_STATUS_EXCHANGE,
                TradeMqConstant.FUNDS_STATUS_ROUTING_KEY,
                JSON.toJSONString(receipt)
            );
            log.info("发送转账已提交回执: syncId={}, coboTxId={}, type={}", syncId, coboTransactionId, typeStr);
        } catch (Exception e) {
            log.error("发送转账已提交回执失败: ", e);
        }
    }
}
