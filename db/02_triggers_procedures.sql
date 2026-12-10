USE omnistream;

DELIMITER $$

-- ------------------------------------------------------------
-- 1. Playlist Metadata Triggers (track_count & total_duration_seconds)
-- ------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_playlist_tracks_after_insert$$
CREATE TRIGGER trg_playlist_tracks_after_insert
AFTER INSERT ON Playlist_Tracks
FOR EACH ROW
BEGIN
  DECLARE v_duration INT UNSIGNED DEFAULT 0;

  SELECT duration_seconds INTO v_duration
  FROM Master_Tracks
  WHERE master_track_id = NEW.master_track_id;

  UPDATE Playlists
  SET track_count = track_count + 1,
      total_duration_seconds = total_duration_seconds + COALESCE(v_duration, 0)
  WHERE playlist_id = NEW.playlist_id;
END$$

DROP TRIGGER IF EXISTS trg_playlist_tracks_after_delete$$
CREATE TRIGGER trg_playlist_tracks_after_delete
AFTER DELETE ON Playlist_Tracks
FOR EACH ROW
BEGIN
  DECLARE v_duration INT UNSIGNED DEFAULT 0;

  SELECT duration_seconds INTO v_duration
  FROM Master_Tracks
  WHERE master_track_id = OLD.master_track_id;

  UPDATE Playlists
  SET track_count = IF(track_count > 0, track_count - 1, 0),
      total_duration_seconds = IF(total_duration_seconds >= COALESCE(v_duration, 0),
                                  total_duration_seconds - COALESCE(v_duration, 0),
                                  0)
  WHERE playlist_id = OLD.playlist_id;
END$$

DROP TRIGGER IF EXISTS trg_playlist_tracks_after_update$$
CREATE TRIGGER trg_playlist_tracks_after_update
AFTER UPDATE ON Playlist_Tracks
FOR EACH ROW
BEGIN
  DECLARE v_old_duration INT UNSIGNED DEFAULT 0;
  DECLARE v_new_duration INT UNSIGNED DEFAULT 0;

  IF OLD.playlist_id <> NEW.playlist_id OR OLD.master_track_id <> NEW.master_track_id THEN
    SELECT duration_seconds INTO v_old_duration
    FROM Master_Tracks
    WHERE master_track_id = OLD.master_track_id;

    SELECT duration_seconds INTO v_new_duration
    FROM Master_Tracks
    WHERE master_track_id = NEW.master_track_id;

    UPDATE Playlists
    SET track_count = IF(track_count > 0, track_count - 1, 0),
        total_duration_seconds = IF(total_duration_seconds >= COALESCE(v_old_duration, 0),
                                    total_duration_seconds - COALESCE(v_old_duration, 0),
                                    0)
    WHERE playlist_id = OLD.playlist_id;

    UPDATE Playlists
    SET track_count = track_count + 1,
        total_duration_seconds = total_duration_seconds + COALESCE(v_new_duration, 0)
    WHERE playlist_id = NEW.playlist_id;
  END IF;
END$$

-- ------------------------------------------------------------
-- 2. Listening History Play Counter Trigger
-- ------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_listening_history_after_insert$$
CREATE TRIGGER trg_listening_history_after_insert
AFTER INSERT ON Listening_History
FOR EACH ROW
BEGIN
  UPDATE Master_Tracks
  SET total_plays = total_plays + 1
  WHERE master_track_id = NEW.master_track_id;
END$$

-- ------------------------------------------------------------
-- 3. Fallback Resolution Stored Procedure
-- ------------------------------------------------------------
DROP PROCEDURE IF EXISTS sp_resolve_track_stream$$
CREATE PROCEDURE sp_resolve_track_stream(
  IN p_master_track_id INT,
  IN p_preferred_platform VARCHAR(20)
)
BEGIN
  DECLARE v_primary_source_id INT DEFAULT NULL;
  DECLARE v_primary_available BOOLEAN DEFAULT FALSE;
  DECLARE v_resolved_source_id INT DEFAULT NULL;
  DECLARE v_fallback_triggered BOOLEAN DEFAULT FALSE;

  -- Ensure the master track exists and is Active
  IF EXISTS (
    SELECT 1
    FROM Master_Tracks
    WHERE master_track_id = p_master_track_id
      AND status = 'Active'
  ) THEN
    -- Locate preferred platform source if specified
    IF p_preferred_platform IS NOT NULL AND p_preferred_platform <> '' THEN
      SELECT ps.source_id, ps.is_available
      INTO v_primary_source_id, v_primary_available
      FROM Platform_Sources ps
      WHERE ps.master_track_id = p_master_track_id
        AND ps.platform = p_preferred_platform
      ORDER BY ps.source_id ASC
      LIMIT 1;
    END IF;

    -- Case A: Preferred source is available
    IF v_primary_source_id IS NOT NULL AND v_primary_available = TRUE THEN
      SET v_resolved_source_id = v_primary_source_id;
      SET v_fallback_triggered = FALSE;
    ELSE
      -- Case B: Preferred source unavailable -> check Track_Fallbacks ordered by priority_rank
      IF v_primary_source_id IS NOT NULL THEN
        SELECT tf.backup_source_id
        INTO v_resolved_source_id
        FROM Track_Fallbacks tf
        INNER JOIN Platform_Sources bs ON bs.source_id = tf.backup_source_id
        WHERE tf.primary_source_id = v_primary_source_id
          AND bs.master_track_id = p_master_track_id
          AND bs.is_available = TRUE
        ORDER BY tf.priority_rank ASC, bs.source_id ASC
        LIMIT 1;
      END IF;

      -- Case C: No preferred source or no explicit Track_Fallbacks row -> pick any available source
      IF v_resolved_source_id IS NULL THEN
        SELECT ps.source_id
        INTO v_resolved_source_id
        FROM Platform_Sources ps
        WHERE ps.master_track_id = p_master_track_id
          AND ps.is_available = TRUE
        ORDER BY FIELD(ps.platform, 'Spotify', 'YouTube', 'SoundCloud', 'Local_Upload'), ps.source_id ASC
        LIMIT 1;
      END IF;

      IF v_resolved_source_id IS NOT NULL AND v_primary_source_id IS NOT NULL THEN
        SET v_fallback_triggered = TRUE;
      END IF;
    END IF;
  END IF;

  -- Return resolved available source (empty result set if none available)
  SELECT
    ps.source_id,
    ps.master_track_id,
    ps.platform,
    ps.external_track_id,
    ps.stream_uri,
    v_fallback_triggered AS fallback_triggered,
    v_primary_source_id AS requested_source_id
  FROM Platform_Sources ps
  WHERE ps.source_id = v_resolved_source_id
    AND ps.is_available = TRUE;
END$$

-- ------------------------------------------------------------
-- 4. Blend Candidate SQL Helper
-- ------------------------------------------------------------
DROP PROCEDURE IF EXISTS sp_get_blend_candidates$$
CREATE PROCEDURE sp_get_blend_candidates(
  IN p_user_a INT,
  IN p_user_b INT,
  IN p_limit INT
)
BEGIN
  DECLARE v_limit INT DEFAULT 25;
  SET v_limit = IF(p_limit IS NULL OR p_limit <= 0, 25, LEAST(p_limit, 100));

  -- Aggregate user affinity per active track across Listening_History and User_Saved_Tracks
  SELECT
    mt.master_track_id,
    mt.title,
    mt.duration_seconds,
    g.genre_id,
    g.genre_name,
    COALESCE(ua.score_a, 0) AS user_a_score,
    COALESCE(ub.score_b, 0) AS user_b_score,
    (COALESCE(ua.score_a, 0) + COALESCE(ub.score_b, 0) +
      IF(COALESCE(ua.score_a, 0) > 0 AND COALESCE(ub.score_b, 0) > 0, 5, 0)
    ) AS combined_blend_score
  FROM Master_Tracks mt
  INNER JOIN Genres g ON g.genre_id = mt.genre_id
  LEFT JOIN (
    SELECT master_track_id, SUM(pts) AS score_a
    FROM (
      SELECT master_track_id, COUNT(*) * 2 AS pts
      FROM Listening_History
      WHERE user_id = p_user_a
      GROUP BY master_track_id
      UNION ALL
      SELECT master_track_id, 3 AS pts
      FROM User_Saved_Tracks
      WHERE user_id = p_user_a
    ) a_raw
    GROUP BY master_track_id
  ) ua ON ua.master_track_id = mt.master_track_id
  LEFT JOIN (
    SELECT master_track_id, SUM(pts) AS score_b
    FROM (
      SELECT master_track_id, COUNT(*) * 2 AS pts
      FROM Listening_History
      WHERE user_id = p_user_b
      GROUP BY master_track_id
      UNION ALL
      SELECT master_track_id, 3 AS pts
      FROM User_Saved_Tracks
      WHERE user_id = p_user_b
    ) b_raw
    GROUP BY master_track_id
  ) ub ON ub.master_track_id = mt.master_track_id
  WHERE mt.status = 'Active'
    AND (COALESCE(ua.score_a, 0) > 0 OR COALESCE(ub.score_b, 0) > 0)
    AND EXISTS (
      SELECT 1 FROM Platform_Sources ps
      WHERE ps.master_track_id = mt.master_track_id AND ps.is_available = TRUE
    )
  ORDER BY combined_blend_score DESC, mt.total_plays DESC, mt.master_track_id ASC
  LIMIT v_limit;
END$$

-- ------------------------------------------------------------
-- 5. User Taste Profile Recalculation Procedure
-- ------------------------------------------------------------
DROP PROCEDURE IF EXISTS sp_recalculate_taste_profile$$
CREATE PROCEDURE sp_recalculate_taste_profile(
  IN p_user_id INT
)
BEGIN
  DECLARE v_top_genre_id INT DEFAULT NULL;
  DECLARE v_top_artist_id INT DEFAULT NULL;
  DECLARE v_total_minutes INT UNSIGNED DEFAULT 0;

  SELECT mt.genre_id
  INTO v_top_genre_id
  FROM Listening_History lh
  INNER JOIN Master_Tracks mt ON mt.master_track_id = lh.master_track_id
  WHERE lh.user_id = p_user_id
  GROUP BY mt.genre_id
  ORDER BY COUNT(*) DESC, SUM(lh.duration_listened_seconds) DESC, mt.genre_id ASC
  LIMIT 1;

  SELECT ta.artist_id
  INTO v_top_artist_id
  FROM Listening_History lh
  INNER JOIN Track_Artists ta ON ta.master_track_id = lh.master_track_id
  WHERE lh.user_id = p_user_id
  GROUP BY ta.artist_id
  ORDER BY COUNT(*) DESC, SUM(lh.duration_listened_seconds) DESC, ta.artist_id ASC
  LIMIT 1;

  SELECT FLOOR(COALESCE(SUM(duration_listened_seconds), 0) / 60)
  INTO v_total_minutes
  FROM Listening_History
  WHERE user_id = p_user_id;

  INSERT INTO User_Taste_Profiles (user_id, top_genre_id, top_artist_id, total_listening_minutes)
  VALUES (p_user_id, v_top_genre_id, v_top_artist_id, v_total_minutes)
  ON DUPLICATE KEY UPDATE
    top_genre_id = VALUES(top_genre_id),
    top_artist_id = VALUES(top_artist_id),
    total_listening_minutes = VALUES(total_listening_minutes);
END$$

DELIMITER ;
