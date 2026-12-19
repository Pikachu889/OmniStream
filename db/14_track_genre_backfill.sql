USE omnistream;

-- Older provider imports used Electronic as a generic fallback. Reset only
-- non-demo, unalbumed provider tracks so MusicBrainz can classify them safely.
UPDATE Master_Tracks mt
INNER JOIN Genres old_genre ON old_genre.genre_id = mt.genre_id
INNER JOIN Genres unknown_genre ON unknown_genre.genre_name = 'Unclassified'
SET mt.genre_id = unknown_genre.genre_id,
    mt.genre_source = 'unknown'
WHERE mt.genre_source IN ('preserved', 'unknown')
  AND mt.is_demo = FALSE
  AND mt.album_id IS NULL
  AND old_genre.genre_name = 'Electronic'
  AND EXISTS (
    SELECT 1
    FROM Platform_Sources ps
    WHERE ps.master_track_id = mt.master_track_id
      AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
  );
