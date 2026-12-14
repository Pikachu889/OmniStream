USE omnistream;

-- Keep the provider and playlist context for each account-owned library save.
CREATE TABLE IF NOT EXISTS User_Import_Entries (
  entry_id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  master_track_id INT NOT NULL,
  provider ENUM('Spotify', 'YouTube', 'SoundCloud') NOT NULL,
  source_type ENUM('playlist', 'saved_tracks', 'recently_played', 'live_search') NOT NULL,
  external_playlist_id VARCHAR(255) NULL,
  external_playlist_title VARCHAR(255) NULL,
  external_track_id VARCHAR(255) NOT NULL,
  provider_url VARCHAR(1024) NOT NULL,
  imported_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_user_import_entry_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_user_import_entry_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  UNIQUE KEY uq_user_import_entry_source
    (user_id, provider, source_type, external_track_id, external_playlist_id),
  INDEX idx_user_import_entries_track (user_id, master_track_id),
  INDEX idx_user_import_entries_playlist (user_id, provider, external_playlist_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
