USE omnistream;

-- Extend Master_Tracks.genre_source ENUM to include 'provider' for server-verified
-- official provider genre classifications (e.g., SoundCloud/Spotify).
-- Safe to rerun if DDL completed previously.
SET @ddl := IF(
  (SELECT COUNT(*) FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND table_name = 'Master_Tracks'
     AND column_name = 'genre_source'
     AND column_type LIKE '%''provider''%') = 0,
  'ALTER TABLE Master_Tracks MODIFY COLUMN genre_source ENUM(''preserved'', ''unknown'', ''musicbrainz'', ''provider'') NOT NULL DEFAULT ''preserved''',
  'SELECT 1'
);
PREPARE migration_stmt FROM @ddl;
EXECUTE migration_stmt;
DEALLOCATE PREPARE migration_stmt;
