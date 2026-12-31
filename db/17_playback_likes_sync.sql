USE omnistream;

-- Phase 18: User Likes, Qualified Listening Occurrences, and Playlist Sync Drift Links

-- 1. User Liked Tracks (virtual Liked Songs collection)
CREATE TABLE IF NOT EXISTS User_Liked_Tracks (
  user_id INT NOT NULL,
  master_track_id INT NOT NULL,
  liked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, master_track_id),
  CONSTRAINT fk_liked_tracks_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_liked_tracks_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_liked_tracks_user_time (user_id, liked_at, master_track_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Playlist Provider Links (baseline snapshots and per-revision drift suppression)
CREATE TABLE IF NOT EXISTS Playlist_Provider_Links (
  link_id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  playlist_id INT NOT NULL,
  platform ENUM('Spotify', 'YouTube') NOT NULL,
  external_user_id VARCHAR(255) NOT NULL,
  external_playlist_id VARCHAR(255) NOT NULL,
  local_baseline CHAR(64) NULL,
  remote_baseline CHAR(64) NULL,
  local_baseline_snapshot JSON NULL,
  remote_baseline_snapshot JSON NULL,
  dismissed_revision CHAR(64) NULL,
  snoozed_revision CHAR(64) NULL,
  snoozed_until DATETIME NULL,
  checked_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_ppl_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_ppl_playlist
    FOREIGN KEY (playlist_id) REFERENCES Playlists(playlist_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  UNIQUE KEY uq_ppl_user_playlist_platform (user_id, playlist_id, platform),
  UNIQUE KEY uq_ppl_user_platform_ext (user_id, platform, external_user_id, external_playlist_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Playlist Drift Resolutions (idempotent consent-gated resolution records)
CREATE TABLE IF NOT EXISTS Playlist_Drift_Resolutions (
  user_id INT NOT NULL,
  link_id INT NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL,
  action ENUM('reimport', 'export_copy') NOT NULL,
  revision CHAR(64) NOT NULL,
  response_json JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, link_id, idempotency_key),
  CONSTRAINT fk_pdr_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_pdr_link
    FOREIGN KEY (link_id) REFERENCES Playlist_Provider_Links(link_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Additive, idempotent Listening_History updates for qualified playback occurrences
SET @ddl := IF(
  (SELECT IS_NULLABLE FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'Listening_History' AND column_name = 'master_track_id'
   LIMIT 1) = 'NO',
  'ALTER TABLE Listening_History MODIFY COLUMN master_track_id INT NULL',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;

SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'Listening_History' AND column_name = 'occurrence_id') = 0,
  'ALTER TABLE Listening_History ADD COLUMN occurrence_id CHAR(36) NULL AFTER duration_listened_seconds',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;

SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'Listening_History' AND column_name = 'external_id') = 0,
  'ALTER TABLE Listening_History ADD COLUMN external_id VARCHAR(255) NULL AFTER occurrence_id',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;

SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'Listening_History' AND column_name = 'track_title') = 0,
  'ALTER TABLE Listening_History ADD COLUMN track_title VARCHAR(255) NULL AFTER external_id',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;

SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'Listening_History' AND column_name = 'track_artists') = 0,
  'ALTER TABLE Listening_History ADD COLUMN track_artists VARCHAR(255) NULL AFTER track_title',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;

SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'Listening_History' AND column_name = 'artwork_url') = 0,
  'ALTER TABLE Listening_History ADD COLUMN artwork_url VARCHAR(1024) NULL AFTER track_artists',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;

SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.statistics
   WHERE table_schema = DATABASE() AND table_name = 'Listening_History' AND index_name = 'uq_history_user_occurrence') = 0,
  'ALTER TABLE Listening_History ADD UNIQUE KEY uq_history_user_occurrence (user_id, occurrence_id)',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;
