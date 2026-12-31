USE omnistream;

-- Phase 20: Playback Feedback (Skipped / Completed terminal signals for recommendations)
CREATE TABLE IF NOT EXISTS Playback_Feedback (
  feedback_id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  occurrence_id CHAR(36) NOT NULL,
  outcome ENUM('skipped', 'completed') NOT NULL,
  source_used ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload') NOT NULL,
  master_track_id INT NULL,
  external_id VARCHAR(255) NULL,
  measured_seconds INT UNSIGNED NOT NULL,
  duration_seconds INT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_feedback_measured_seconds CHECK (measured_seconds <= 86400),
  CONSTRAINT chk_feedback_duration_seconds CHECK (duration_seconds <= 86400),
  CONSTRAINT fk_feedback_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_feedback_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  UNIQUE KEY uq_feedback_user_occurrence (user_id, occurrence_id),
  INDEX idx_feedback_user_created (user_id, created_at),
  INDEX idx_feedback_master_created (master_track_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
