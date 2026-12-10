USE omnistream;

-- Mark fabricated 03_seed.sql tracks (1..50) explicitly as demo fixtures
UPDATE Master_Tracks
SET is_demo = TRUE
WHERE master_track_id BETWEEN 1 AND 50;

INSERT IGNORE INTO Source_Provenance (source_id, master_track_id, provider, external_id, origin_type, rights_attribution_url)
SELECT ps.source_id, ps.master_track_id, 'Demo_Fixture', ps.external_track_id, 'demo_fixture', NULL
FROM Platform_Sources ps
WHERE ps.master_track_id BETWEEN 1 AND 50;

-- Curated Public-Domain / Creative Commons (CC0) sample recordings with documented provenance
INSERT IGNORE INTO Artists (artist_id, name, bio, is_verified) VALUES
(13, 'Public Domain Archive', 'Curated CC0 and Public Domain classical/ambient recordings.', FALSE);

INSERT IGNORE INTO Master_Tracks (master_track_id, album_id, genre_id, title, duration_seconds, isrc_code, status, is_demo) VALUES
(51, NULL, 8, 'Gymnopédie No. 1 (Public Domain)', 195, NULL, 'Active', FALSE),
(52, NULL, 6, 'Moonlight Sonata Movement 1 (CC0)', 320, NULL, 'Active', FALSE);

INSERT IGNORE INTO Track_Artists (master_track_id, artist_id, role) VALUES
(51, 13, 'Primary'),
(52, 13, 'Primary');

INSERT IGNORE INTO Platform_Sources (source_id, master_track_id, platform, external_track_id, stream_uri, is_available) VALUES
(70, 51, 'Local_Upload', 'cc0_gymnopedie_1', 'https://upload.wikimedia.org/wikipedia/commons/3/35/Erik_Satie_-_Gymnopedie_No_1.ogg', TRUE),
(71, 52, 'Local_Upload', 'cc0_moonlight_1',  'https://upload.wikimedia.org/wikipedia/commons/e/eb/Beethoven_Moonlight_1st_movement.ogg', TRUE);

INSERT IGNORE INTO Source_Provenance (source_id, master_track_id, provider, external_id, origin_type, rights_attribution_url) VALUES
(70, 51, 'Public_Domain', 'cc0_gymnopedie_1', 'curated_cc', 'https://commons.wikimedia.org/wiki/File:Erik_Satie_-_Gymnopedie_No_1.ogg'),
(71, 52, 'Public_Domain', 'cc0_moonlight_1',  'curated_cc', 'https://commons.wikimedia.org/wiki/File:Beethoven_Moonlight_1st_movement.ogg');
