-- 上线前清理：清空生产 D1（d1-safeheron-database）里 dev/test 环境独立建库(4a95c2a5)之前
-- 团队内部测试遗留的业务数据 + 已关闭 swap 通道签名失败重试循环产生的垃圾数据。
-- 详见 docs/DB_TEST_DATA_CLEANUP_2026-07-10.md。
--
-- 不动的表（真实系统配置，上线要用）：
--   platform_wallets, token_configs, channel_configs(除 test-channel-auto),
--   channel_token_configs, deposit_withdraw_config, collection_strategies,
--   partner_api_keys, permissions, d1_migrations, sqlite_sequence
--
-- 执行前必须先跑一次 wrangler d1 export --remote 做完整备份（见 cleanup-prod-test-data.sh）。

DELETE FROM otp_verifications;
DELETE FROM api_usage;
DELETE FROM applications;
DELETE FROM risk_limits;
DELETE FROM kv_store;
DELETE FROM ledger_events;
DELETE FROM channel_exceptions;
DELETE FROM swap_orders;
DELETE FROM bridge_orders;
DELETE FROM pending_bridge_summary;
DELETE FROM pending_swap_summary;
DELETE FROM transaction_logs;
DELETE FROM reconciliation_batches;
DELETE FROM monitored_wallets;
DELETE FROM collection_fail_streaks;
DELETE FROM collection_tasks;
DELETE FROM collection_transactions;
DELETE FROM deposit_compensations;
DELETE FROM deposit_fill_orders;
DELETE FROM gas_transactions;
DELETE FROM tron_energy_rentals;
DELETE FROM hot_wallet_watch;
DELETE FROM chain_task_log;
DELETE FROM chain_deposits;
DELETE FROM withdrawal_approvals;
DELETE FROM withdrawals;
DELETE FROM safeheron_transactions;
DELETE FROM musd_transactions;
DELETE FROM musd_tasks;
DELETE FROM musd_deposit;
DELETE FROM user_transactions;
DELETE FROM user_balances;
DELETE FROM cobo_addresses;
DELETE FROM cobo_wallets;
DELETE FROM user_deposit_addresses;
DELETE FROM api_keys;
DELETE FROM users;
DELETE FROM channel_configs WHERE channel_id = 'test-channel-auto';
