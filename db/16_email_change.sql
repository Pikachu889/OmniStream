USE omnistream;

-- Phase 17: Verified Email Change Challenges, DB-Backed Rate Limits, and OAuth Scope Metadata

CREATE TABLE IF NOT EXISTS Email_Change_Challenges (
  challenge_id CHAR(36) NOT NULL PRIMARY KEY,
  user_id INT NOT NULL,
  auth_version INT UNSIGNED NOT NULL DEFAULT 0,
  new_normalized_email VARCHAR(255) NOT NULL,
  otp_hash CHAR(64) NOT NULL,
  expires_at DATETIME NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  last_sent_at DATETIME NOT NULL,
  ip_hash CHAR(64) NOT NULL,
  consumed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_email_change_user FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_email_change_user (user_id, created_at),
  INDEX idx_email_change_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS Email_Change_Rate_Limits (
  bucket_key VARCHAR(80) NOT NULL PRIMARY KEY,
  window_started_at DATETIME NOT NULL,
  request_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  INDEX idx_email_change_rate_window (window_started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Optional granted scope metadata on Connected_Accounts; NULL preserves backwards compatibility
SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'Connected_Accounts' AND column_name = 'granted_scopes') = 0,
  'ALTER TABLE Connected_Accounts ADD COLUMN granted_scopes VARCHAR(512) NULL AFTER token_expires_at',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;
