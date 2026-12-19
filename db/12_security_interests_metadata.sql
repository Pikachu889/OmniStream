USE omnistream;

-- Keep this migration safe to rerun if DDL completed but Schema_Migrations did not.
SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'Users' AND column_name = 'email_verified') = 0,
  'ALTER TABLE Users ADD COLUMN email_verified BOOLEAN NOT NULL DEFAULT FALSE AFTER account_status',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;

SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'Platform_Sources' AND column_name = 'verification_status') = 0,
  'ALTER TABLE Platform_Sources ADD COLUMN verification_status ENUM(''Unverified'', ''Verified'', ''Unavailable'') NOT NULL DEFAULT ''Unverified'' AFTER is_available',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;

SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE() AND table_name = 'Master_Tracks' AND column_name = 'genre_source') = 0,
  'ALTER TABLE Master_Tracks ADD COLUMN genre_source ENUM(''preserved'', ''unknown'', ''musicbrainz'') NOT NULL DEFAULT ''preserved'' AFTER is_demo',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;

INSERT IGNORE INTO Genres (genre_name) VALUES ('Unclassified');

CREATE TABLE IF NOT EXISTS Registration_OTP_Challenges (
  challenge_id CHAR(36) NOT NULL PRIMARY KEY,
  normalized_email VARCHAR(255) NOT NULL,
  username VARCHAR(50) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  otp_hash CHAR(64) NOT NULL,
  expires_at DATETIME NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  resend_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
  last_sent_at DATETIME NOT NULL,
  ip_hash CHAR(64) NOT NULL,
  consumed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_registration_otp_email (normalized_email, created_at),
  INDEX idx_registration_otp_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS OTP_Abuse_Events (
  event_id BIGINT AUTO_INCREMENT PRIMARY KEY,
  event_type ENUM('start', 'sent', 'send_failed', 'verify_failed', 'verify_succeeded', 'resend_limited', 'verify_limited') NOT NULL,
  email_hash CHAR(64) NOT NULL,
  ip_hash CHAR(64) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_otp_abuse_ip_time (ip_hash, created_at),
  INDEX idx_otp_abuse_email_time (email_hash, created_at),
  INDEX idx_otp_abuse_type_time (event_type, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS User_Artist_Interests (
  user_id INT NOT NULL,
  artist_id INT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, artist_id),
  CONSTRAINT fk_user_artist_interest_user FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_user_artist_interest_artist FOREIGN KEY (artist_id) REFERENCES Artists(artist_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_user_artist_interest_artist (artist_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS Track_Metadata_Provenance (
  metadata_id BIGINT AUTO_INCREMENT PRIMARY KEY,
  master_track_id INT NOT NULL,
  field_name VARCHAR(80) NOT NULL,
  field_value VARCHAR(255) NOT NULL,
  source_name VARCHAR(40) NOT NULL,
  source_recording_id VARCHAR(64) NULL,
  match_score DECIMAL(5,2) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_metadata_provenance_track FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  UNIQUE KEY uq_track_metadata_provenance (master_track_id, field_name, source_recording_id),
  INDEX idx_track_metadata_source (source_name, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS MusicBrainz_Cache (
  cache_key CHAR(64) NOT NULL PRIMARY KEY,
  payload_json JSON NOT NULL,
  expires_at DATETIME NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_musicbrainz_cache_expiry (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS MusicBrainz_Rate_Limit (
  singleton_id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  next_allowed_at DATETIME NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO MusicBrainz_Rate_Limit (singleton_id, next_allowed_at)
VALUES (1, '1970-01-01 00:00:00');
