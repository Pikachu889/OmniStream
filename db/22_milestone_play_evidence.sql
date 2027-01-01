USE omnistream;

-- Phase 22: Server-authoritative playback evidence leases, verified play evidence, and content view evidence

-- 1. Single active playback evidence lease per account (DB-level 1-lease-per-account invariant)
CREATE TABLE IF NOT EXISTS User_Playback_Evidence_Leases (
  user_id INT PRIMARY KEY,
  occurrence_id CHAR(36) NOT NULL,
  lease_token_hash CHAR(64) NOT NULL,
  provider ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload') NOT NULL,
  master_track_id INT NULL,
  external_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  canonical_track_key VARCHAR(280) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  trusted_duration_ms INT UNSIGNED NULL,
  client_seq INT UNSIGNED NOT NULL DEFAULT 0,
  last_position_ms INT UNSIGNED NOT NULL DEFAULT 0,
  total_credited_ms INT UNSIGNED NOT NULL DEFAULT 0,
  timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  started_at DATETIME(6) NOT NULL,
  last_checkpoint_at DATETIME(6) NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  state ENUM('active', 'paused', 'closed') NOT NULL DEFAULT 'active',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_play_lease_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_play_lease_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  UNIQUE KEY uq_play_lease_user_occ (user_id, occurrence_id),
  INDEX idx_play_lease_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Verified per-occurrence playback evidence used for anti-cheat listening milestones
CREATE TABLE IF NOT EXISTS User_Milestone_Play_Evidence (
  evidence_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  occurrence_id CHAR(36) NOT NULL,
  provider ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload') NOT NULL,
  master_track_id INT NULL,
  external_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  canonical_track_key VARCHAR(280) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  genre_id INT NULL,
  trusted_duration_ms INT UNSIGNED NULL,
  credited_ms INT UNSIGNED NOT NULL DEFAULT 0,
  post_intent_credited_ms INT UNSIGNED NOT NULL DEFAULT 0,
  max_client_seq INT UNSIGNED NOT NULL DEFAULT 0,
  timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  first_event_at DATETIME(6) NOT NULL,
  last_event_at DATETIME(6) NOT NULL,
  local_date DATE NOT NULL,
  local_hour TINYINT UNSIGNED NOT NULL,
  is_late_night BOOLEAN NOT NULL DEFAULT FALSE,
  qualified_listen BOOLEAN NOT NULL DEFAULT FALSE,
  completed_90pct BOOLEAN NOT NULL DEFAULT FALSE,
  pending_intent_kind ENUM('manual_switch', 'fallback_rescue') NULL,
  pending_intent_provider ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload') NULL,
  pending_intent_external_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  manual_switch_verified BOOLEAN NOT NULL DEFAULT FALSE,
  manual_switch_from_provider ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload') NULL,
  fallback_rescue_verified BOOLEAN NOT NULL DEFAULT FALSE,
  fallback_from_provider ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload') NULL,
  recommendation_context_verified BOOLEAN NOT NULL DEFAULT FALSE,
  chart_context_verified BOOLEAN NOT NULL DEFAULT FALSE,
  closed_at DATETIME(6) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_mpe_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_mpe_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT fk_mpe_genre
    FOREIGN KEY (genre_id) REFERENCES Genres(genre_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  UNIQUE KEY uq_mpe_user_occ (user_id, occurrence_id),
  INDEX idx_mpe_user_qual_first (user_id, qualified_listen, first_event_at),
  INDEX idx_mpe_user_qual_date (user_id, qualified_listen, local_date),
  INDEX idx_mpe_user_qual_track (user_id, qualified_listen, canonical_track_key),
  INDEX idx_mpe_user_qual_prov (user_id, qualified_listen, provider)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Server-verified credits and lyrics views per distinct track
CREATE TABLE IF NOT EXISTS User_Milestone_Content_Views (
  view_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  content_kind ENUM('credits', 'lyrics') NOT NULL,
  normalized_track_key VARCHAR(280) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  master_track_id INT NULL,
  provider ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload') NULL,
  external_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL,
  content_status VARCHAR(32) NOT NULL,
  viewed_at DATETIME(6) NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_mcv_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_mcv_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  UNIQUE KEY uq_mcv_user_kind_track (user_id, content_kind, normalized_track_key),
  INDEX idx_mcv_user_kind (user_id, content_kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
