USE omnistream;

-- Phase 9: Demo Flag, Source Provenance Audit, and Ambiguous Match Review Queue

ALTER TABLE Master_Tracks
  ADD COLUMN IF NOT EXISTS is_demo BOOLEAN NOT NULL DEFAULT FALSE AFTER status;

CREATE TABLE IF NOT EXISTS Source_Provenance (
  provenance_id BIGINT AUTO_INCREMENT PRIMARY KEY,
  source_id INT NOT NULL,
  master_track_id INT NOT NULL,
  provider ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload', 'Public_Domain', 'Demo_Fixture') NOT NULL,
  external_id VARCHAR(255) NOT NULL,
  origin_type ENUM('demo_fixture', 'user_import', 'live_search', 'curated_cc', 'local_upload') NOT NULL,
  imported_by_user_id INT NULL,
  rights_attribution_url VARCHAR(1024) NULL,
  retrieved_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_provenance_source
    FOREIGN KEY (source_id) REFERENCES Platform_Sources(source_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_provenance_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_provenance_user
    FOREIGN KEY (imported_by_user_id) REFERENCES Users(user_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  INDEX idx_provenance_origin (origin_type, retrieved_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS Match_Review_Queue (
  review_id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NULL,
  candidate_master_track_id INT NOT NULL,
  provider ENUM('Spotify', 'YouTube', 'SoundCloud') NOT NULL,
  external_id VARCHAR(255) NOT NULL,
  title VARCHAR(255) NOT NULL,
  artists VARCHAR(255) NULL,
  duration_ms INT UNSIGNED NOT NULL DEFAULT 0,
  match_score DECIMAL(5,2) NOT NULL,
  status ENUM('Pending', 'Merged', 'Rejected') NOT NULL DEFAULT 'Pending',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_review_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT fk_review_candidate
    FOREIGN KEY (candidate_master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_review_status (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
