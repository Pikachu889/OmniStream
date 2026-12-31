USE omnistream;

-- Phase 21: Canonical Listening History, Spotify History Sync, Milestones, and Listening Atlas

-- 1. Add subject_generation to Connected_Accounts for CAS fencing across reconnects/subject changes
SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'Connected_Accounts' AND column_name = 'subject_generation') = 0,
  'ALTER TABLE Connected_Accounts ADD COLUMN subject_generation BIGINT UNSIGNED NOT NULL DEFAULT 1 AFTER external_user_id',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;

-- 2. Canonical per-user listening records (deduplicated across app, spotify_recent, spotify_extended)
CREATE TABLE IF NOT EXISTS User_Listens (
  listen_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  provider ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload') NOT NULL,
  master_track_id INT NULL,
  external_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  played_at DATETIME(6) NOT NULL,
  listened_ms INT UNSIGNED NULL,
  title VARCHAR(255) NOT NULL,
  artists JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_user_listens_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_user_listens_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  INDEX idx_user_listens_user_time (user_id, played_at, listen_id),
  INDEX idx_user_listens_user_provider_ext_time (user_id, provider, external_id, played_at),
  INDEX idx_user_listens_user_master_time (user_id, master_track_id, played_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Source-specific listen observations linked to canonical User_Listens
CREATE TABLE IF NOT EXISTS User_Listen_Observations (
  observation_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  listen_id BIGINT UNSIGNED NOT NULL,
  source_kind ENUM('app', 'spotify_recent', 'spotify_extended') NOT NULL,
  source_key VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  connection_id INT NULL,
  provider ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload') NOT NULL,
  master_track_id INT NULL,
  external_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  observed_at DATETIME(6) NOT NULL,
  listened_ms INT UNSIGNED NULL,
  title VARCHAR(255) NOT NULL,
  artists JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_user_obs_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_user_obs_listen
    FOREIGN KEY (listen_id) REFERENCES User_Listens(listen_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_user_obs_connection
    FOREIGN KEY (connection_id) REFERENCES Connected_Accounts(connection_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT fk_user_obs_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  UNIQUE KEY uq_user_obs_source (user_id, source_kind, source_key),
  INDEX idx_user_obs_listen (listen_id),
  INDEX idx_user_obs_connection (connection_id),
  INDEX idx_user_obs_user_kind (user_id, source_kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Opt-in Spotify Recently Played background polling state and lease tracking
CREATE TABLE IF NOT EXISTS Spotify_History_Sync (
  connection_id INT PRIMARY KEY,
  user_id INT NOT NULL UNIQUE,
  external_user_id VARCHAR(255) NOT NULL,
  subject_generation BIGINT UNSIGNED NOT NULL DEFAULT 1,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  coverage_started_at DATETIME(6) NULL,
  cursor_ms BIGINT UNSIGNED NULL,
  last_success_at DATETIME(6) NULL,
  next_poll_at DATETIME(6) NULL,
  status ENUM('disabled', 'active', 'paused_rate_limit', 'reconnect_required', 'error') NOT NULL DEFAULT 'disabled',
  consecutive_failures SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  coverage_gap BOOLEAN NOT NULL DEFAULT FALSE,
  last_error VARCHAR(255) NULL,
  lease_owner CHAR(36) NULL,
  lease_expires_at DATETIME(6) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_spotify_sync_connection
    FOREIGN KEY (connection_id) REFERENCES Connected_Accounts(connection_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_spotify_sync_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_spotify_sync_due (enabled, next_poll_at, lease_expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Shared Spotify polling rate-limit throttle singleton
CREATE TABLE IF NOT EXISTS Spotify_History_Poll_Throttle (
  singleton_id TINYINT UNSIGNED PRIMARY KEY,
  next_allowed_at DATETIME(6) NOT NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO Spotify_History_Poll_Throttle (singleton_id, next_allowed_at)
VALUES (1, '1970-01-01 00:00:00.000000');

-- 6. Per-user milestone sequence lock state
CREATE TABLE IF NOT EXISTS User_Milestone_State (
  user_id INT PRIMARY KEY,
  next_sequence BIGINT UNSIGNED NOT NULL DEFAULT 1,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_milestone_state_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 7. Permanent per-user milestone unlocks with immutable snapshots
CREATE TABLE IF NOT EXISTS User_Milestone_Unlocks (
  user_id INT NOT NULL,
  milestone_key VARCHAR(64) NOT NULL,
  sequence BIGINT UNSIGNED NOT NULL,
  unlocked_at DATETIME(6) NOT NULL,
  family VARCHAR(64) NOT NULL,
  display_name VARCHAR(120) NOT NULL,
  goal_snapshot INT UNSIGNED NOT NULL,
  progress_snapshot INT UNSIGNED NOT NULL,
  reward_snapshot VARCHAR(160) NOT NULL,
  xp_snapshot INT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, milestone_key),
  UNIQUE KEY uq_user_milestone_seq (user_id, sequence),
  CONSTRAINT fk_milestone_unlocks_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
