USE omnistream;

-- Phase 10: Local Audio Uploads & Ownership Metadata

CREATE TABLE IF NOT EXISTS Local_Uploads (
  upload_id BIGINT AUTO_INCREMENT PRIMARY KEY,
  owner_id INT NOT NULL,
  master_track_id INT NOT NULL,
  source_id INT NOT NULL,
  storage_key VARCHAR(255) NOT NULL UNIQUE,
  original_filename VARCHAR(255) NOT NULL,
  mime_type VARCHAR(80) NOT NULL,
  file_size_bytes BIGINT UNSIGNED NOT NULL,
  rights_confirmed BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_uploads_owner
    FOREIGN KEY (owner_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_uploads_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_uploads_source
    FOREIGN KEY (source_id) REFERENCES Platform_Sources(source_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_local_uploads_owner (owner_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
