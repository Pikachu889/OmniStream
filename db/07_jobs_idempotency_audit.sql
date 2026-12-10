USE omnistream;

-- Phase 11: Import Jobs (Checkpointing & Idempotency) and Security Audit Logs

CREATE TABLE IF NOT EXISTS Import_Jobs (
  job_id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  platform ENUM('Spotify', 'YouTube', 'SoundCloud') NOT NULL,
  external_playlist_id VARCHAR(255) NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL UNIQUE,
  checkpoint_cursor VARCHAR(255) NULL,
  tracks_processed INT UNSIGNED NOT NULL DEFAULT 0,
  status ENUM('Running', 'Paused_Rate_Limit', 'Completed', 'Failed') NOT NULL DEFAULT 'Running',
  last_error TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_import_jobs_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_import_jobs_user_status (user_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS Audit_Logs (
  audit_id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NULL,
  action VARCHAR(80) NOT NULL,
  resource_type VARCHAR(60) NOT NULL,
  resource_id VARCHAR(80) NULL,
  outcome ENUM('Success', 'Denied', 'Error') NOT NULL,
  detail VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_audit_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  INDEX idx_audit_user_created (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
