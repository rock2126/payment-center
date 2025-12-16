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
                    case 1:
                        // 充值：由轮询处理，这里只记录日志
                        log.info("充值消息 syncId={} 由轮询处理，跳过", syncId);
                        success = true;
                        break;
                        
                    case 2:
                        // 提现
                        success = handleWithdraw(tradeAccountId, walletAddress, toAddress, amount, businessId, remark);
                        if (!success) {
                            errorMsg = "提现请求失败";
                        }
                        break;
                        
                    case 3:
                        // 消费
                        success = handleTransfer(tradeAccountId, walletAddress, toAddress, amount, 3, businessId, remark);
                        if (!success) {
                            errorMsg = "消费转账请求失败";
                        }
                        break;
                        
                    case 4:
                        // 退款
                        success = handleTransfer(tradeAccountId, walletAddress, toAddress, amount, 4, businessId, remark);
                        if (!success) {
                            errorMsg = "退款转账请求失败";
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
     * 处理提现
     */
    private boolean handleWithdraw(Long tradeAccountId, String fromAddress, String toAddress, 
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
                entity.setCoboTransactionId(response.getCoboTransactionId());
                entity.setStatus(CoboTransactionStatus.SUBMITTED);
                coboTransactionService.updateById(entity);
                log.info("提现请求成功: requestId={}, coboTxId={}", 
                    entity.getRequestId(), response.getCoboTransactionId());
                return true;
            } else {
                // 标记为待重试
                entity.setStatus(CoboTransactionStatus.RETRY);
                entity.setFailReason(response != null ? response.getError() : "Unknown error");
                coboTransactionService.updateById(entity);
                log.error("提现请求失败: {}", response != null ? response.getError() : "Unknown error");
                return false;
            }
        } catch (Exception e) {
            log.error("处理提现异常: ", e);
            return false;
        }
    }

    /**
     * 处理转账（消费/退款）
     */
    private boolean handleTransfer(Long tradeAccountId, String fromAddress, String toAddress,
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
                entity.setCoboTransactionId(response.getCoboTransactionId());
                entity.setStatus(CoboTransactionStatus.SUBMITTED);
                coboTransactionService.updateById(entity);
                log.info("转账请求成功: requestId={}, coboTxId={}, changeType={}", 
                    entity.getRequestId(), response.getCoboTransactionId(), changeType);
                return true;
            } else {
                // 标记为待重试
                entity.setStatus(CoboTransactionStatus.RETRY);
                entity.setFailReason(response != null ? response.getError() : "Unknown error");
                coboTransactionService.updateById(entity);
                log.error("转账请求失败: {}", response != null ? response.getError() : "Unknown error");
                return false;
            }
        } catch (Exception e) {
            log.error("处理转账异常: ", e);
            return false;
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
}
