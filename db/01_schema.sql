-- OmniStream 3NF MySQL 8.0+ Schema (17 Tables)
CREATE DATABASE IF NOT EXISTS omnistream
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE omnistream;

SET NAMES utf8mb4;
SET FOREIGN_KEY_CHECKS = 0;

DROP TRIGGER IF EXISTS trg_fallbacks_no_self_insert;
DROP TRIGGER IF EXISTS trg_fallbacks_no_self_update;
DROP TRIGGER IF EXISTS trg_user_followers_no_self_insert;
DROP TRIGGER IF EXISTS trg_user_followers_no_self_update;

DROP TABLE IF EXISTS Sync_Logs;
DROP TABLE IF EXISTS User_Taste_Profiles;
DROP TABLE IF EXISTS Listening_History;
DROP TABLE IF EXISTS User_Saved_Tracks;
DROP TABLE IF EXISTS User_Followers;
DROP TABLE IF EXISTS Playlist_Collaborators;
DROP TABLE IF EXISTS Playlist_Tracks;
DROP TABLE IF EXISTS Playlists;
DROP TABLE IF EXISTS Track_Fallbacks;
DROP TABLE IF EXISTS Platform_Sources;
DROP TABLE IF EXISTS Track_Artists;
DROP TABLE IF EXISTS Master_Tracks;
DROP TABLE IF EXISTS Genres;
DROP TABLE IF EXISTS Albums;
DROP TABLE IF EXISTS Artists;
DROP TABLE IF EXISTS Connected_Accounts;
DROP TABLE IF EXISTS Users;

SET FOREIGN_KEY_CHECKS = 1;

-- 1. User & Identity
CREATE TABLE Users (
  user_id INT AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(50) NOT NULL UNIQUE,
  email VARCHAR(255) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('Listener', 'Creator', 'Admin') NOT NULL DEFAULT 'Listener',
  account_status ENUM('Active', 'Restricted', 'Suspended') NOT NULL DEFAULT 'Active',
  avatar_url VARCHAR(512) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE Connected_Accounts (
  connection_id INT AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  platform_name ENUM('Spotify', 'YouTube', 'SoundCloud') NOT NULL,
  external_user_id VARCHAR(255) NOT NULL,
  access_token TEXT NOT NULL,
  refresh_token TEXT NULL,
  token_expires_at DATETIME NULL,
  last_synced_at DATETIME NULL,
  CONSTRAINT fk_connected_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  UNIQUE KEY uq_user_platform (user_id, platform_name),
  INDEX idx_connected_platform_ext (platform_name, external_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Core Media & Routing
CREATE TABLE Artists (
  artist_id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  bio TEXT NULL,
  image_url VARCHAR(512) NULL,
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  INDEX idx_artists_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE Albums (
  album_id INT AUTO_INCREMENT PRIMARY KEY,
  artist_id INT NOT NULL,
  title VARCHAR(200) NOT NULL,
  release_date DATE NULL,
  cover_art_url VARCHAR(512) NULL,
  CONSTRAINT fk_albums_artist
    FOREIGN KEY (artist_id) REFERENCES Artists(artist_id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  INDEX idx_albums_artist (artist_id),
  INDEX idx_albums_title (title)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE Genres (
  genre_id INT AUTO_INCREMENT PRIMARY KEY,
  genre_name VARCHAR(80) NOT NULL UNIQUE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE Master_Tracks (
  master_track_id INT AUTO_INCREMENT PRIMARY KEY,
  album_id INT NULL,
  genre_id INT NOT NULL,
  title VARCHAR(255) NOT NULL,
  duration_seconds INT UNSIGNED NOT NULL,
  isrc_code VARCHAR(20) NULL UNIQUE,
  total_plays BIGINT UNSIGNED NOT NULL DEFAULT 0,
  status ENUM('Active', 'Suspended') NOT NULL DEFAULT 'Active',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_master_tracks_duration CHECK (duration_seconds > 0),
  CONSTRAINT fk_master_tracks_album
    FOREIGN KEY (album_id) REFERENCES Albums(album_id)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT fk_master_tracks_genre
    FOREIGN KEY (genre_id) REFERENCES Genres(genre_id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  INDEX idx_master_tracks_album (album_id),
  INDEX idx_master_tracks_genre (genre_id),
  INDEX idx_master_tracks_title (title),
  FULLTEXT INDEX ft_master_tracks_title (title)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE Track_Artists (
  master_track_id INT NOT NULL,
  artist_id INT NOT NULL,
  role ENUM('Primary', 'Featured', 'Remixer') NOT NULL DEFAULT 'Primary',
  PRIMARY KEY (master_track_id, artist_id),
  CONSTRAINT fk_track_artists_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_track_artists_artist
    FOREIGN KEY (artist_id) REFERENCES Artists(artist_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_track_artists_artist (artist_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE Platform_Sources (
  source_id INT AUTO_INCREMENT PRIMARY KEY,
  master_track_id INT NOT NULL,
  platform ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload') NOT NULL,
  external_track_id VARCHAR(255) NOT NULL,
  stream_uri VARCHAR(1024) NOT NULL,
  is_available BOOLEAN NOT NULL DEFAULT TRUE,
  last_verified_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_platform_sources_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  UNIQUE KEY uq_platform_ext_track (platform, external_track_id),
  INDEX idx_platform_sources_track_avail (master_track_id, is_available)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE Track_Fallbacks (
  fallback_id INT AUTO_INCREMENT PRIMARY KEY,
  primary_source_id INT NOT NULL,
  backup_source_id INT NOT NULL,
  priority_rank TINYINT UNSIGNED NOT NULL DEFAULT 1,
  match_confidence DECIMAL(5,2) NOT NULL DEFAULT 100.00,
  CONSTRAINT chk_fallbacks_rank CHECK (priority_rank >= 1),
  CONSTRAINT chk_fallbacks_confidence CHECK (match_confidence >= 0.00 AND match_confidence <= 100.00),
  CONSTRAINT fk_fallbacks_primary
    FOREIGN KEY (primary_source_id) REFERENCES Platform_Sources(source_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_fallbacks_backup
    FOREIGN KEY (backup_source_id) REFERENCES Platform_Sources(source_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  UNIQUE KEY uq_primary_backup (primary_source_id, backup_source_id),
  INDEX idx_fallbacks_primary_rank (primary_source_id, priority_rank)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Playlists & Social
CREATE TABLE Playlists (
  playlist_id INT AUTO_INCREMENT PRIMARY KEY,
  owner_id INT NOT NULL,
  title VARCHAR(150) NOT NULL,
  description TEXT NULL,
  playlist_type ENUM('Standard', 'Imported', 'Blend') NOT NULL DEFAULT 'Standard',
  is_public BOOLEAN NOT NULL DEFAULT TRUE,
  track_count INT UNSIGNED NOT NULL DEFAULT 0,
  total_duration_seconds INT UNSIGNED NOT NULL DEFAULT 0,
  last_exported_at DATETIME NULL,
  CONSTRAINT fk_playlists_owner
    FOREIGN KEY (owner_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_playlists_owner (owner_id),
  INDEX idx_playlists_type_public (playlist_type, is_public)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE Playlist_Tracks (
  playlist_id INT NOT NULL,
  master_track_id INT NOT NULL,
  added_by_user_id INT NOT NULL,
  order_index INT UNSIGNED NOT NULL DEFAULT 1,
  added_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (playlist_id, master_track_id),
  CONSTRAINT fk_playlist_tracks_playlist
    FOREIGN KEY (playlist_id) REFERENCES Playlists(playlist_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_playlist_tracks_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_playlist_tracks_user
    FOREIGN KEY (added_by_user_id) REFERENCES Users(user_id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  INDEX idx_playlist_tracks_order (playlist_id, order_index),
  INDEX idx_playlist_tracks_added_by (added_by_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE Playlist_Collaborators (
  playlist_id INT NOT NULL,
  user_id INT NOT NULL,
  permission_level ENUM('Editor', 'Viewer') NOT NULL DEFAULT 'Viewer',
  joined_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (playlist_id, user_id),
  CONSTRAINT fk_playlist_collab_playlist
    FOREIGN KEY (playlist_id) REFERENCES Playlists(playlist_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_playlist_collab_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_playlist_collab_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE User_Followers (
  follower_id INT NOT NULL,
  followee_id INT NOT NULL,
  followed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (follower_id, followee_id),
  CONSTRAINT fk_user_followers_follower
    FOREIGN KEY (follower_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_user_followers_followee
    FOREIGN KEY (followee_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_user_followers_followee (followee_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE User_Saved_Tracks (
  user_id INT NOT NULL,
  master_track_id INT NOT NULL,
  saved_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, master_track_id),
  CONSTRAINT fk_saved_tracks_user
    FOREIGN KEY (user_id) REFERENCES Users(user_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_saved_tracks_track
    FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  INDEX idx_saved_tracks_track (master_track_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Analytics & Logs
CREATE TABLE Listening_History (
history_id BIGINT AUTO_INCREMENT PRIMARY KEY,
user_id INT NOT NULL,
master_track_id INT NOT NULL,
source_used ENUM('Spotify', 'YouTube', 'SoundCloud', 'Local_Upload') NOT NULL,
played_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
duration_listened_seconds INT UNSIGNED NOT NULL DEFAULT 0,
CONSTRAINT fk_history_user
FOREIGN KEY (user_id) REFERENCES Users(user_id)
ON DELETE CASCADE ON UPDATE CASCADE,
CONSTRAINT fk_history_track
FOREIGN KEY (master_track_id) REFERENCES Master_Tracks(master_track_id)
ON DELETE CASCADE ON UPDATE CASCADE,
INDEX idx_history_user_played (user_id, played_at),
INDEX idx_history_track (master_track_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE User_Taste_Profiles (
profile_id INT AUTO_INCREMENT PRIMARY KEY,
user_id INT NOT NULL UNIQUE,
top_genre_id INT NULL,
top_artist_id INT NULL,
total_listening_minutes INT UNSIGNED NOT NULL DEFAULT 0,
last_calculated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
CONSTRAINT fk_taste_user
FOREIGN KEY (user_id) REFERENCES Users(user_id)
ON DELETE CASCADE ON UPDATE CASCADE,
CONSTRAINT fk_taste_genre
FOREIGN KEY (top_genre_id) REFERENCES Genres(genre_id)
ON DELETE SET NULL ON UPDATE CASCADE,
CONSTRAINT fk_taste_artist
FOREIGN KEY (top_artist_id) REFERENCES Artists(artist_id)
ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE Sync_Logs (
sync_id BIGINT AUTO_INCREMENT PRIMARY KEY,
user_id INT NOT NULL,
platform ENUM('Spotify', 'YouTube', 'SoundCloud') NOT NULL,
sync_direction ENUM('Import', 'Export') NOT NULL,
tracks_processed INT UNSIGNED NOT NULL DEFAULT 0,
status ENUM('Success', 'Partial_Failure', 'Rolled_Back') NOT NULL,
error_message TEXT NULL,
executed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
CONSTRAINT fk_sync_logs_user
FOREIGN KEY (user_id) REFERENCES Users(user_id)
ON DELETE CASCADE ON UPDATE CASCADE,
INDEX idx_sync_logs_user_exec (user_id, executed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- 5. Triggers for Self-Reference Validation
DELIMITER //
CREATE TRIGGER trg_fallbacks_no_self_insert
BEFORE INSERT ON Track_Fallbacks
FOR EACH ROW
BEGIN
IF NEW.primary_source_id = NEW.backup_source_id THEN
SIGNAL SQLSTATE '45000'
SET MESSAGE_TEXT = 'primary_source_id and backup_source_id cannot be the same.';
END IF;
END//
CREATE TRIGGER trg_fallbacks_no_self_update
BEFORE UPDATE ON Track_Fallbacks
FOR EACH ROW
BEGIN
IF NEW.primary_source_id = NEW.backup_source_id THEN
SIGNAL SQLSTATE '45000'
SET MESSAGE_TEXT = 'primary_source_id and backup_source_id cannot be the same.';
END IF;
END//
CREATE TRIGGER trg_user_followers_no_self_insert
BEFORE INSERT ON User_Followers
FOR EACH ROW
BEGIN
IF NEW.follower_id = NEW.followee_id THEN
SIGNAL SQLSTATE '45000'
SET MESSAGE_TEXT = 'follower_id and followee_id cannot be the same.';
END IF;
END//
CREATE TRIGGER trg_user_followers_no_self_update
BEFORE UPDATE ON User_Followers
FOR EACH ROW
BEGIN
IF NEW.follower_id = NEW.followee_id THEN
SIGNAL SQLSTATE '45000'
SET MESSAGE_TEXT = 'follower_id and followee_id cannot be the same.';
END IF;
END//
DELIMITER ;connected_accounts
