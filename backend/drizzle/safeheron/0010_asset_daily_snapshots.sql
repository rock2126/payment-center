-- V4.4 14-day asset trend snapshots.
CREATE TABLE asset_daily_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  snapshot_date TEXT NOT NULL UNIQUE,
  real_u_reserve TEXT NOT NULL DEFAULT '0',
  pending_collection TEXT NOT NULL DEFAULT '0',
  user_musd_liability TEXT NOT NULL DEFAULT '0',
  reserve_coverage_rate TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_ads_snapshot_date ON asset_daily_snapshots(snapshot_date);