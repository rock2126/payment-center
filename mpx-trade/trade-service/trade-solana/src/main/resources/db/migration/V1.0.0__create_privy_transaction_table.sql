-- Privy 交易记录表
-- 用于记录通过 Privy 进行的所有交易（充值、提现、消费、退款）

CREATE TABLE IF NOT EXISTS `trade_privy_transaction` (
    `id` bigint(20) NOT NULL AUTO_INCREMENT COMMENT '主键',
    `trade_account_id` bigint(20) DEFAULT NULL COMMENT '交易账户ID',
    `request_id` varchar(64) DEFAULT NULL COMMENT '业务请求ID（用于幂等）',
    `privy_transaction_id` varchar(128) DEFAULT NULL COMMENT 'Privy交易ID',
    `type` varchar(32) NOT NULL COMMENT '交易类型: DEPOSIT-充值, WITHDRAW-提现, TRANSFER_CONSUME-消费, TRANSFER_REFUND-退款',
    `change_type` tinyint(4) DEFAULT NULL COMMENT 'changeType: 1-充值, 2-提现, 3-消费, 4-退款',
    `from_address` varchar(128) DEFAULT NULL COMMENT '源地址',
    `to_address` varchar(128) DEFAULT NULL COMMENT '目标地址',
    `amount` decimal(20,8) NOT NULL COMMENT '交易金额',
    `token` varchar(32) DEFAULT 'USDC' COMMENT '代币类型',
    `status` varchar(32) NOT NULL DEFAULT 'PENDING' COMMENT '交易状态: PENDING-处理中, SUBMITTED-已提交, CONFIRMING-确认中, SUCCESS-成功, FAILED-失败, RETRY-待重试',
    `tx_hash` varchar(128) DEFAULT NULL COMMENT '链上交易哈希',
    `fee` decimal(20,8) DEFAULT NULL COMMENT '手续费',
    `confirmations` int(11) DEFAULT NULL COMMENT '确认数',
    `slot` bigint(20) DEFAULT NULL COMMENT '区块高度',
    `fail_reason` varchar(512) DEFAULT NULL COMMENT '失败原因',
    `retry_count` int(11) DEFAULT 0 COMMENT '重试次数',
    `correlation` text DEFAULT NULL COMMENT '关联信息（JSON格式）',
    `memo` varchar(256) DEFAULT NULL COMMENT '备注',
    `created_at` bigint(20) DEFAULT NULL COMMENT '创建时间（毫秒时间戳）',
    `updated_at` bigint(20) DEFAULT NULL COMMENT '更新时间（毫秒时间戳）',
    `confirmed_at` bigint(20) DEFAULT NULL COMMENT '确认时间（毫秒时间戳）',
    PRIMARY KEY (`id`),
    UNIQUE KEY `uk_request_id` (`request_id`),
    UNIQUE KEY `uk_privy_transaction_id` (`privy_transaction_id`),
    KEY `idx_trade_account_id` (`trade_account_id`),
    KEY `idx_status` (`status`),
    KEY `idx_type` (`type`),
    KEY `idx_to_address` (`to_address`),
    KEY `idx_created_at` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Cobo交易记录表';

-- 添加索引（如果表已存在）
-- ALTER TABLE `trade_privy_transaction` ADD UNIQUE KEY `uk_request_id` (`request_id`);
-- ALTER TABLE `trade_privy_transaction` ADD UNIQUE KEY `uk_privy_transaction_id` (`privy_transaction_id`);
