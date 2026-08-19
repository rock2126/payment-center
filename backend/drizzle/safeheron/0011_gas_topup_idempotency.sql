-- V4.4 manual gas top-up audit idempotency.
ALTER TABLE gas_topup_records ADD COLUMN idempotency_key TEXT;
CREATE UNIQUE INDEX idx_gtr_idempotency_key ON gas_topup_records(idempotency_key);