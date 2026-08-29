-- V4.4 自动补水设置四参数（原型「自动补水设置」弹窗：触发阈值 / 补至目标值 / 单次上限 / 单日上限）。
-- 全部可空：NULL = 沿用 env/内置默认（CATFEE_MIN_TRX / CATFEE_TOPUP_TRX），管理端设置后覆盖。
-- 单日上限按 gas_topup_records 中 method='auto' 的当日（UTC）累计判断。
ALTER TABLE gas_monitor_rules ADD COLUMN auto_topup_threshold TEXT;
ALTER TABLE gas_monitor_rules ADD COLUMN auto_topup_target TEXT;
ALTER TABLE gas_monitor_rules ADD COLUMN auto_topup_max_once TEXT;
ALTER TABLE gas_monitor_rules ADD COLUMN auto_topup_max_day TEXT;
