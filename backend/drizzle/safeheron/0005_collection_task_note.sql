-- Records the reason for an empty/lock-contended collection run.
-- The application schema and production already contain this column; Test
-- lagged behind and therefore could not persist the diagnostic result.
ALTER TABLE collection_tasks ADD COLUMN note TEXT;
