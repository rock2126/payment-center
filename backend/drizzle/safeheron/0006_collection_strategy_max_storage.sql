-- V4.4 collection strategy: immediately collect an address above this balance.
ALTER TABLE collection_strategies ADD COLUMN max_storage_amount TEXT;