USE omnistream;

-- Additive, idempotent lookup indexes for canonical Listening_History play-count aggregation

SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.statistics
   WHERE table_schema = DATABASE() AND table_name = 'Listening_History' AND index_name = 'idx_history_master_occurrence') = 0,
  'ALTER TABLE Listening_History ADD INDEX idx_history_master_occurrence (master_track_id, occurrence_id)',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;

SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.statistics
   WHERE table_schema = DATABASE() AND table_name = 'Listening_History' AND index_name = 'idx_history_source_external_occurrence') = 0,
  'ALTER TABLE Listening_History ADD INDEX idx_history_source_external_occurrence (source_used, external_id, master_track_id, occurrence_id)',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;
