-- ================================================================
-- Migration: extend channel_configs with UI-required columns
-- Target: d1-cobo-database (D1_COBO_DATABASE)
-- ================================================================

-- 1. Add missing columns
ALTER TABLE channel_configs ADD COLUMN sort_order       INTEGER NOT NULL DEFAULT 0;
ALTER TABLE channel_configs ADD COLUMN integration_mode TEXT    NOT NULL DEFAULT 'API';     -- API | SDK | contract
ALTER TABLE channel_configs ADD COLUMN official_url     TEXT             DEFAULT '';         -- 官网/文档地址
ALTER TABLE channel_configs ADD COLUMN fee_type         TEXT    NOT NULL DEFAULT 'percentage'; -- fixed | percentage
ALTER TABLE channel_configs ADD COLUMN markup_enabled   INTEGER NOT NULL DEFAULT 0;          -- 0=关闭 1=开启
ALTER TABLE channel_configs ADD COLUMN markup_type      TEXT             DEFAULT NULL;        -- fixed | percentage | NULL
ALTER TABLE channel_configs ADD COLUMN markup_value     TEXT             DEFAULT '0';         -- 加价值

-- 2. Clear old placeholder seed data
DELETE FROM channel_configs;

-- 3. Insert real provider seed data (matches UI mockup)
INSERT INTO channel_configs
  (channel_id, channel_name, channel_type, sort_order, integration_mode, official_url,
   fee_type, fee_rate, markup_enabled, markup_type, markup_value,
   is_active, min_amount, max_amount, created_at, updated_at)
VALUES
  ('debridge', 'deBridge',  'bridge',       2, 'API',      'https://docs.debridge.com/',
   'fixed',      '0.001',  0, NULL,         '0',   1, '0', '0', strftime('%s','now')*1000, strftime('%s','now')*1000),

  ('rango',    'Rango',     'bridge_swap',  1, 'SDK',      '',
   'percentage', '0.03',   1, 'percentage', '0.01', 1, '0', '0', strftime('%s','now')*1000, strftime('%s','now')*1000),

  ('lifi',     'LiFi',      'bridge',       3, 'contract', '',
   'percentage', '0.03',   0, NULL,         '0',   0, '0', '0', strftime('%s','now')*1000, strftime('%s','now')*1000),

  ('rocketx',  'RocketX',   'bridge',       4, 'API',      'https://documenter.getpostman.com',
   'percentage', '0.03',   1, 'percentage', '0.01', 1, '0', '0', strftime('%s','now')*1000, strftime('%s','now')*1000),

  ('jupiter',  'Jupiter',   'swap',         5, 'SDK',      '',
   'percentage', '0.03',   0, NULL,         '0',   1, '0', '0', strftime('%s','now')*1000, strftime('%s','now')*1000);
