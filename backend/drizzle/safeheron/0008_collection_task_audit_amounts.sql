-- V4.4 collection batch audit fields: planned/actual amount and gas aggregate.
ALTER TABLE collection_tasks ADD COLUMN planned_amount TEXT NOT NULL DEFAULT '0';
ALTER TABLE collection_tasks ADD COLUMN actual_amount TEXT NOT NULL DEFAULT '0';
ALTER TABLE collection_tasks ADD COLUMN gas_amount TEXT NOT NULL DEFAULT '0';
ALTER TABLE collection_tasks ADD COLUMN gas_currency TEXT;