-- 入金补单记录表（管理后台人工补录）
CREATE TABLE IF NOT EXISTS `deposit_fill_orders` (
  `id`                  integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `fill_order_no`       text NOT NULL,
  `user_order_no`       text,
  `trade_account_id`    text,
  `channel_order_no`    text,
  `channel_name`        text,
  `channel_type`        text,
  `order_amount`        text,
  `base_order_amount`   text,
  `actual_amount`       text,
  `receipt_amount`      text,
  `base_receipt_amount` text,
  `exchange_rate`       text,
  `symbol`              text,
  `base_currency`       text,
  `remark`              text,
  `voucher_picture`     text,
  `status`              text NOT NULL DEFAULT 'WAIT_CALLBACK',
  `created_at`          integer NOT NULL,
  `updated_at`          integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_dfo_fill_order_no` ON `deposit_fill_orders` (`fill_order_no`);
--> statement-breakpoint
CREATE INDEX `idx_dfo_user_order_no` ON `deposit_fill_orders` (`user_order_no`);
--> statement-breakpoint
CREATE INDEX `idx_dfo_trade_account_id` ON `deposit_fill_orders` (`trade_account_id`);
--> statement-breakpoint
CREATE INDEX `idx_dfo_status` ON `deposit_fill_orders` (`status`);
--> statement-breakpoint
CREATE INDEX `idx_dfo_created_at` ON `deposit_fill_orders` (`created_at`);
