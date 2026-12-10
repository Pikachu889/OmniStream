USE omnistream;

-- ------------------------------------------------------------
-- 1. Users (5 users)
-- ------------------------------------------------------------
INSERT INTO Users (user_id, username, email, password_hash, role, account_status, avatar_url) VALUES
(1, 'ali_dev',   'ali@omnistream.edu',   '$2b$10$mockhashali000000000000000000000000000000000000001', 'Creator',  'Active', 'https://cdn.omnistream.local/avatars/ali.png'),
(2, 'sara_dev',  'sara@omnistream.edu',  '$2b$10$mockhashsara00000000000000000000000000000000000002', 'Creator',  'Active', 'https://cdn.omnistream.local/avatars/sara.png'),
(3, 'omar_k',    'omar@omnistream.edu',  '$2b$10$mockhashomar00000000000000000000000000000000000003', 'Listener', 'Active', 'https://cdn.omnistream.local/avatars/omar.png'),
(4, 'zara_m',    'zara@omnistream.edu',  '$2b$10$mockhashzara00000000000000000000000000000000000004', 'Listener', 'Active', 'https://cdn.omnistream.local/avatars/zara.png'),
(5, 'admin_sys', 'admin@omnistream.edu', '$2b$10$mockhashadmin0000000000000000000000000000000000005', 'Admin',    'Active', 'https://cdn.omnistream.local/avatars/admin.png');

-- ------------------------------------------------------------
-- 2. Connected_Accounts (Mock OAuth connections)
-- ------------------------------------------------------------
INSERT INTO Connected_Accounts (user_id, platform_name, external_user_id, access_token, refresh_token, token_expires_at, last_synced_at) VALUES
(1, 'Spotify',    'sp_user_ali_01',  'mock_sp_access_ali',  'mock_sp_refresh_ali',  '2027-01-01 00:00:00', '2026-12-08 10:00:00'),
(1, 'YouTube',    'yt_user_ali_01',  'mock_yt_access_ali',  'mock_yt_refresh_ali',  '2027-01-01 00:00:00', '2026-12-08 10:05:00'),
(2, 'Spotify',    'sp_user_sara_02', 'mock_sp_access_sara', 'mock_sp_refresh_sara', '2027-01-01 00:00:00', '2026-12-08 11:00:00'),
(2, 'SoundCloud', 'sc_user_sara_02', 'mock_sc_access_sara', 'mock_sc_refresh_sara', '2027-01-01 00:00:00', '2026-12-08 11:10:00'),
(3, 'YouTube',    'yt_user_omar_03', 'mock_yt_access_omar', 'mock_yt_refresh_omar', '2027-01-01 00:00:00', '2026-12-07 18:30:00');

-- ------------------------------------------------------------
-- 3. Genres (8 genres)
-- ------------------------------------------------------------
INSERT INTO Genres (genre_id, genre_name) VALUES
(1, 'Synthwave'),
(2, 'Indie Rock'),
(3, 'Lo-Fi Beats'),
(4, 'Electronic'),
(5, 'Hip-Hop'),
(6, 'Jazz Fusion'),
(7, 'Pop'),
(8, 'Ambient');

-- ------------------------------------------------------------
-- 4. Artists (12 artists)
-- ------------------------------------------------------------
INSERT INTO Artists (artist_id, name, bio, image_url, is_verified) VALUES
(1,  'Neon Horizon',     'Analog synthwave producer from Lahore.',      'https://cdn.omnistream.local/artists/1.jpg', TRUE),
(2,  'Velvet Echo',      'Dreamy indie rock quartet.',                  'https://cdn.omnistream.local/artists/2.jpg', TRUE),
(3,  'Kaito Chill',      'Late-night lo-fi beatmaker.',                 'https://cdn.omnistream.local/artists/3.jpg', TRUE),
(4,  'Pulse Circuit',    'Modular electronic & house collective.',      'https://cdn.omnistream.local/artists/4.jpg', TRUE),
(5,  'Raza Flow',        'Conscious boom-bap & alternative hip-hop.',   'https://cdn.omnistream.local/artists/5.jpg', TRUE),
(6,  'Saffron Brass',    'Modern jazz fusion ensemble.',                'https://cdn.omnistream.local/artists/6.jpg', FALSE),
(7,  'Mira Vox',         'Electro-pop vocalist and songwriter.',        'https://cdn.omnistream.local/artists/7.jpg', TRUE),
(8,  'Driftwood Static', 'Ambient soundscapes and field recordings.',   'https://cdn.omnistream.local/artists/8.jpg', FALSE),
(9,  'Solaris Nine',     'Outrun and retro-futuristic synth artist.',   'https://cdn.omnistream.local/artists/9.jpg', TRUE),
(10, 'Paper Lanterns',   'Acoustic-driven indie folk and rock.',        'https://cdn.omnistream.local/artists/10.jpg', FALSE),
(11, 'Subzero Beats',    'Instrumental hip-hop and chillhop.',          'https://cdn.omnistream.local/artists/11.jpg', TRUE),
(12, 'Astral Tide',      'Melodic techno and progressive electronic.',  'https://cdn.omnistream.local/artists/12.jpg', TRUE);

-- ------------------------------------------------------------
-- 5. Albums (12 albums)
-- ------------------------------------------------------------
INSERT INTO Albums (album_id, artist_id, title, release_date, cover_art_url) VALUES
(1,  1,  'Midnight Highway',    '2024-03-15', 'https://cdn.omnistream.local/albums/1.jpg'),
(2,  2,  'Glass Gardens',       '2023-11-02', 'https://cdn.omnistream.local/albums/2.jpg'),
(3,  3,  'Rainy Desk Sessions', '2025-01-20', 'https://cdn.omnistream.local/albums/3.jpg'),
(4,  4,  'Voltage Drop',        '2024-07-09', 'https://cdn.omnistream.local/albums/4.jpg'),
(5,  5,  'Concrete Poetry',     '2024-05-18', 'https://cdn.omnistream.local/albums/5.jpg'),
(6,  6,  'Blue Monsoon',        '2023-08-25', 'https://cdn.omnistream.local/albums/6.jpg'),
(7,  7,  'Prism Heart',         '2025-02-14', 'https://cdn.omnistream.local/albums/7.jpg'),
(8,  8,  'Northern Silence',    '2022-12-01', 'https://cdn.omnistream.local/albums/8.jpg'),
(9,  9,  'Chrome Sunset',       '2024-09-30', 'https://cdn.omnistream.local/albums/9.jpg'),
(10, 10, 'Autumn Letters',      '2023-10-12', 'https://cdn.omnistream.local/albums/10.jpg'),
(11, 11, 'Tape Deck Memories',  '2025-04-04', 'https://cdn.omnistream.local/albums/11.jpg'),
(12, 12, 'Orbiting Light',      '2024-11-22', 'https://cdn.omnistream.local/albums/12.jpg');

-- ------------------------------------------------------------
-- 6. Master_Tracks (50 tracks)
-- ------------------------------------------------------------
INSERT INTO Master_Tracks (master_track_id, album_id, genre_id, title, duration_seconds, isrc_code, status) VALUES
(1,  1,  1, 'Neon Boulevard',        214, 'USOMN2400001', 'Active'),
(2,  1,  1, 'Laser Rain',            198, 'USOMN2400002', 'Active'),
(3,  1,  1, 'Turbo Nostalgia',       232, 'USOMN2400003', 'Active'),
(4,  1,  1, 'Midnight Overpass',     205, 'USOMN2400004', 'Active'),
(5,  2,  2, 'Velvet Skyline',        241, 'USOMN2300005', 'Active'),
(6,  2,  2, 'Faded Polaroid',        189, 'USOMN2300006', 'Active'),
(7,  2,  2, 'Echoes in the Hall',    256, 'USOMN2300007', 'Active'),
(8,  2,  2, 'Static Youth',          210, 'USOMN2300008', 'Active'),
(9,  3,  3, 'Coffee & Vinyl',        142, 'USOMN2500009', 'Active'),
(10, 3,  3, 'Windowpane Drizzle',    158, 'USOMN2500010', 'Active'),
(11, 3,  3, 'Library at 2AM',        164, 'USOMN2500011', 'Active'),
(12, 3,  3, 'Warm Cassette',         151, 'USOMN2500012', 'Active'),
(13, 3,  3, 'Paper Crane',           137, 'USOMN2500013', 'Active'),
(14, 4,  4, 'Circuit Breaker',       224, 'USOMN2400014', 'Active'),
(15, 4,  4, 'Subharmonic Pulse',     248, 'USOMN2400015', 'Active'),
(16, 4,  4, 'Kinetic Grid',          219, 'USOMN2400016', 'Active'),
(17, 4,  4, 'Oscillator Dreams',     265, 'USOMN2400017', 'Active'),
(18, 5,  5, 'City Lights Cipher',    195, 'USOMN2400018', 'Active'),
(19, 5,  5, 'Rooftop Verses',        212, 'USOMN2400019', 'Active'),
(20, 5,  5, 'Ink on Pavement',       184, 'USOMN2400020', 'Active'),
(21, 5,  5, 'Golden Hour Bars',      203, 'USOMN2400021', 'Active'),
(22, 6,  6, 'Monsoon Improv',        312, 'USOMN2300022', 'Active'),
(23, 6,  6, 'Brass & Indigo',        287, 'USOMN2300023', 'Active'),
(24, 6,  6, 'Seventh Street Groove', 264, 'USOMN2300024', 'Active'),
(25, 6,  6, 'Midnight Saxophone',    298, 'USOMN2300025', 'Active'),
(26, 7,  7, 'Starlight Stereo',      192, 'USOMN2500026', 'Active'),
(27, 7,  7, 'Crystal Mirrors',       178, 'USOMN2500027', 'Active'),
(28, 7,  7, 'Electric Heartbeat',    206, 'USOMN2500028', 'Active'),
(29, 7,  7, 'Daydream Frequency',    185, 'USOMN2500029', 'Active'),
(30, 8,  8, 'Glacier Drift',         340, 'USOMN2200030', 'Active'),
(31, 8,  8, 'Pinecone Wind',         315, 'USOMN2200031', 'Active'),
(32, 8,  8, 'Horizon Fog',           290, 'USOMN2200032', 'Active'),
(33, 8,  8, 'DeepFjord Echo',        360, 'USOMN2200033', 'Active'),
(34, 9,  1, 'Outrun Odyssey',        228, 'USOMN2400034', 'Active'),
(35, 9,  1, 'Cybernetic Dawn',       244, 'USOMN2400035', 'Active'),
(36, 9,  1, 'Arcade Ghost',          196, 'USOMN2400036', 'Active'),
(37, 9,  1, 'VHS Skyline',           211, 'USOMN2400037', 'Active'),
(38, 10, 2, 'Cedar & Rust',          222, 'USOMN2300038', 'Active'),
(39, 10, 2, 'Porchlight Waltz',      204, 'USOMN2300039', 'Active'),
(40, 10, 2, 'Train to Murree',       239, 'USOMN2300040', 'Active'),
(41, 10, 2, 'October Leaves',        197, 'USOMN2300041', 'Active'),
(42, 11, 3, 'Snowy Lo-Fi',           149, 'USOMN2500042', 'Active'),
(43, 11, 3, 'Subway Sketch',         162, 'USOMN2500043', 'Active'),
(44, 11, 3, 'Dusty Rhodes',          155, 'USOMN2500044', 'Active'),
(45, 11, 3, 'Night Bus Window',      171, 'USOMN2500045', 'Active'),
(46, 12, 4, 'Deep Orbit',            276, 'USOMN2400046', 'Active'),
(47, 12, 4, 'Solar Flare Mix',       254, 'USOMN2400047', 'Active'),
(48, 12, 4, 'Zero Gravity',          288, 'USOMN2400048', 'Active'),
(49, 12, 4, 'Tidal Resonance',       263, 'USOMN2400049', 'Active'),
(50, 12, 4, 'Suspended Signal',      240, 'USOMN2400050', 'Suspended');

-- ------------------------------------------------------------
-- 7. Track_Artists (Primary & Featured collaborations)
-- ------------------------------------------------------------
INSERT INTO Track_Artists (master_track_id, artist_id, role) VALUES
(1, 1, 'Primary'), (2, 1, 'Primary'), (3, 1, 'Primary'), (4, 1, 'Primary'), (4, 9, 'Featured'),
(5, 2, 'Primary'), (6, 2, 'Primary'), (7, 2, 'Primary'), (8, 2, 'Primary'), (8, 7, 'Featured'),
(9, 3, 'Primary'), (10, 3, 'Primary'), (11, 3, 'Primary'), (12, 3, 'Primary'), (13, 3, 'Primary'),
(14, 4, 'Primary'), (15, 4, 'Primary'), (16, 4, 'Primary'), (17, 4, 'Primary'), (17, 12, 'Remixer'),
(18, 5, 'Primary'), (19, 5, 'Primary'), (20, 5, 'Primary'), (21, 5, 'Primary'), (21, 11, 'Featured'),
(22, 6, 'Primary'), (23, 6, 'Primary'), (24, 6, 'Primary'), (25, 6, 'Primary'),
(26, 7, 'Primary'), (27, 7, 'Primary'), (28, 7, 'Primary'), (29, 7, 'Primary'),
(30, 8, 'Primary'), (31, 8, 'Primary'), (32, 8, 'Primary'), (33, 8, 'Primary'),
(34, 9, 'Primary'), (35, 9, 'Primary'), (36, 9, 'Primary'), (37, 9, 'Primary'),
(38, 10, 'Primary'), (39, 10, 'Primary'), (40, 10, 'Primary'), (41, 10, 'Primary'),
(42, 11, 'Primary'), (43, 11, 'Primary'), (44, 11, 'Primary'), (45, 11, 'Primary'),
(46, 12, 'Primary'), (47, 12, 'Primary'), (48, 12, 'Primary'), (49, 12, 'Primary'), (50, 12, 'Primary');

-- ------------------------------------------------------------
-- 8. Platform_Sources (100+ sources across Spotify, YouTube, SoundCloud, Local_Upload)
--    Includes simulated dead links (is_available = FALSE) on tracks 1, 2, 5, 9, 14, 18, 22, 26, 34, 46
-- ------------------------------------------------------------
INSERT INTO Platform_Sources (source_id, master_track_id, platform, external_track_id, stream_uri, is_available) VALUES
-- Tracks 1-10 (with simulated dead Spotify/YouTube links on 1, 2, 5, 9)
(1,  1,  'Spotify',      'sp_001', 'spotify:track:sp_001', FALSE),
(2,  1,  'YouTube',      'yt_001', 'https://www.youtube.com/watch?v=yt_001', TRUE),
(3,  1,  'SoundCloud',   'sc_001', 'https://soundcloud.com/omnistream/track-001', TRUE),
(4,  2,  'Spotify',      'sp_002', 'spotify:track:sp_002', FALSE),
(5,  2,  'YouTube',      'yt_002', 'https://www.youtube.com/watch?v=yt_002', FALSE),
(6,  2,  'SoundCloud',   'sc_002', 'https://soundcloud.com/omnistream/track-002', TRUE),
(7,  3,  'Spotify',      'sp_003', 'spotify:track:sp_003', TRUE),
(8,  3,  'YouTube',      'yt_003', 'https://www.youtube.com/watch?v=yt_003', TRUE),
(9,  4,  'Spotify',      'sp_004', 'spotify:track:sp_004', TRUE),
(10, 4,  'SoundCloud',   'sc_004', 'https://soundcloud.com/omnistream/track-004', TRUE),
(11, 5,  'Spotify',      'sp_005', 'spotify:track:sp_005', FALSE),
(12, 5,  'YouTube',      'yt_005', 'https://www.youtube.com/watch?v=yt_005', TRUE),
(13, 6,  'Spotify',      'sp_006', 'spotify:track:sp_006', TRUE),
(14, 6,  'YouTube',      'yt_006', 'https://www.youtube.com/watch?v=yt_006', TRUE),
(15, 7,  'Spotify',      'sp_007', 'spotify:track:sp_007', TRUE),
(16, 8,  'Spotify',      'sp_008', 'spotify:track:sp_008', TRUE),
(17, 8,  'SoundCloud',   'sc_008', 'https://soundcloud.com/omnistream/track-008', TRUE),
(18, 9,  'Spotify',      'sp_009', 'spotify:track:sp_009', FALSE),
(19, 9,  'Local_Upload', 'loc_009', '/media/uploads/coffee_vinyl.mp3', TRUE),
(20, 10, 'Spotify',      'sp_010', 'spotify:track:sp_010', TRUE),
(21, 10, 'YouTube',      'yt_010', 'https://www.youtube.com/watch?v=yt_010', TRUE),

-- Tracks 11-30
(22, 11, 'Spotify',      'sp_011', 'spotify:track:sp_011', TRUE),
(23, 11, 'SoundCloud',   'sc_011', 'https://soundcloud.com/omnistream/track-011', TRUE),
(24, 12, 'YouTube',      'yt_012', 'https://www.youtube.com/watch?v=yt_012', TRUE),
(25, 13, 'Spotify',      'sp_013', 'spotify:track:sp_013', TRUE),
(26, 14, 'Spotify',      'sp_014', 'spotify:track:sp_014', FALSE),
(27, 14, 'YouTube',      'yt_014', 'https://www.youtube.com/watch?v=yt_014', TRUE),
(28, 15, 'Spotify',      'sp_015', 'spotify:track:sp_015', TRUE),
(29, 16, 'SoundCloud',   'sc_016', 'https://soundcloud.com/omnistream/track-016', TRUE),
(30, 17, 'Spotify',      'sp_017', 'spotify:track:sp_017', TRUE),
(31, 18, 'YouTube',      'yt_018', 'https://www.youtube.com/watch?v=yt_018', FALSE),
(32, 18, 'SoundCloud',   'sc_018', 'https://soundcloud.com/omnistream/track-018', TRUE),
(33, 19, 'Spotify',      'sp_019', 'spotify:track:sp_019', TRUE),
(34, 20, 'Spotify',      'sp_020', 'spotify:track:sp_020', TRUE),
(35, 21, 'Spotify',      'sp_021', 'spotify:track:sp_021', TRUE),
(36, 21, 'YouTube',      'yt_021', 'https://www.youtube.com/watch?v=yt_021', TRUE),
(37, 22, 'Spotify',      'sp_022', 'spotify:track:sp_022', FALSE),
(38, 22, 'YouTube',      'yt_022', 'https://www.youtube.com/watch?v=yt_022', TRUE),
(39, 23, 'Spotify',      'sp_023', 'spotify:track:sp_023', TRUE),
(40, 24, 'SoundCloud',   'sc_024', 'https://soundcloud.com/omnistream/track-024', TRUE),
(41, 25, 'Spotify',      'sp_025', 'spotify:track:sp_025', TRUE),
(42, 26, 'Spotify',      'sp_026', 'spotify:track:sp_026', FALSE),
(43, 26, 'YouTube',      'yt_026', 'https://www.youtube.com/watch?v=yt_026', TRUE),
(44, 27, 'Spotify',      'sp_027', 'spotify:track:sp_027', TRUE),
(45, 28, 'Spotify',      'sp_028', 'spotify:track:sp_028', TRUE),
(46, 29, 'YouTube',      'yt_029', 'https://www.youtube.com/watch?v=yt_029', TRUE),
(47, 30, 'Spotify',      'sp_030', 'spotify:track:sp_030', TRUE),

-- Tracks 31-50
(48, 31, 'SoundCloud',   'sc_031', 'https://soundcloud.com/omnistream/track-031', TRUE),
(49, 32, 'Spotify',      'sp_032', 'spotify:track:sp_032', TRUE),
(50, 33, 'Local_Upload', 'loc_033', '/media/uploads/deepfjord_echo.flac', TRUE),
(51, 34, 'Spotify',      'sp_034', 'spotify:track:sp_034', FALSE),
(52, 34, 'SoundCloud',   'sc_034', 'https://soundcloud.com/omnistream/track-034', TRUE),
(53, 35, 'Spotify',      'sp_035', 'spotify:track:sp_035', TRUE),
(54, 36, 'YouTube',      'yt_036', 'https://www.youtube.com/watch?v=yt_036', TRUE),
(55, 37, 'Spotify',      'sp_037', 'spotify:track:sp_037', TRUE),
(56, 38, 'Spotify',      'sp_038', 'spotify:track:sp_038', TRUE),
(57, 39, 'YouTube',      'yt_039', 'https://www.youtube.com/watch?v=yt_039', TRUE),
(58, 40, 'SoundCloud',   'sc_040', 'https://soundcloud.com/omnistream/track-040', TRUE),
(59, 41, 'Spotify',      'sp_041', 'spotify:track:sp_041', TRUE),
(60, 42, 'Spotify',      'sp_042', 'spotify:track:sp_042', TRUE),
(61, 43, 'YouTube',      'yt_043', 'https://www.youtube.com/watch?v=yt_043', TRUE),
(62, 44, 'Spotify',      'sp_044', 'spotify:track:sp_044', TRUE),
(63, 45, 'SoundCloud',   'sc_045', 'https://soundcloud.com/omnistream/track-045', TRUE),
(64, 46, 'Spotify',      'sp_046', 'spotify:track:sp_046', FALSE),
(65, 46, 'YouTube',      'yt_046', 'https://www.youtube.com/watch?v=yt_046', TRUE),
(66, 47, 'Spotify',      'sp_047', 'spotify:track:sp_047', TRUE),
(67, 48, 'Spotify',      'sp_048', 'spotify:track:sp_048', TRUE),
(68, 49, 'YouTube',      'yt_049', 'https://www.youtube.com/watch?v=yt_049', TRUE),
(69, 50, 'Spotify',      'sp_050', 'spotify:track:sp_050', FALSE);

-- ------------------------------------------------------------
-- 9. Track_Fallbacks (Explicit priority fallback chains)
-- ------------------------------------------------------------
INSERT INTO Track_Fallbacks (primary_source_id, backup_source_id, priority_rank, match_confidence) VALUES
(1,  2,  1, 98.50), -- Track 1: Spotify (dead) -> YouTube (rank 1)
(1,  3,  2, 95.00), -- Track 1: Spotify (dead) -> SoundCloud (rank 2)
(4,  5,  1, 97.00), -- Track 2: Spotify (dead) -> YouTube (also dead, so proc skips to rank 2!)
(4,  6,  2, 94.00), -- Track 2: Spotify (dead) -> SoundCloud (rank 2, alive)
(11, 12, 1, 99.00), -- Track 5: Spotify (dead) -> YouTube (alive)
(18, 19, 1, 100.00),-- Track 9: Spotify (dead) -> Local_Upload (alive)
(26, 27, 1, 96.50), -- Track 14: Spotify (dead) -> YouTube (alive)
(31, 32, 1, 93.00), -- Track 18: YouTube (dead) -> SoundCloud (alive)
(37, 38, 1, 95.50), -- Track 22: Spotify (dead) -> YouTube (alive)
(42, 43, 1, 98.00), -- Track 26: Spotify (dead) -> YouTube (alive)
(51, 52, 1, 94.50), -- Track 34: Spotify (dead) -> SoundCloud (alive)
(64, 65, 1, 97.50); -- Track 46: Spotify (dead) -> YouTube (alive)

-- ------------------------------------------------------------
-- 10. Playlists (track_count & total_duration_seconds updated automatically by triggers)
-- ------------------------------------------------------------
INSERT INTO Playlists (playlist_id, owner_id, title, description, playlist_type, is_public) VALUES
(1, 1, 'Late Night Coding',   'Synthwave & Lo-Fi focus mix.',               'Standard', TRUE),
(2, 2, 'Indie & Chill',       'Cross-platform favorites imported from Spotify.', 'Imported', TRUE),
(3, 1, 'Ali x Sara Blend',    'Algorithmic blend of shared tastes.',        'Blend',    FALSE);

INSERT INTO Playlist_Tracks (playlist_id, master_track_id, added_by_user_id, order_index) VALUES
(1, 1,  1, 1),
(1, 2,  1, 2),
(1, 9,  1, 3),
(1, 10, 1, 4),
(1, 34, 1, 5),
(2, 5,  2, 1),
(2, 6,  2, 2),
(2, 18, 2, 3),
(2, 26, 2, 4),
(3, 1,  1, 1),
(3, 5,  2, 2),
(3, 10, 1, 3),
(3, 26, 2, 4);

INSERT INTO Playlist_Collaborators (playlist_id, user_id, permission_level) VALUES
(1, 2, 'Editor'),
(3, 2, 'Editor'),
(2, 1, 'Viewer');

-- ------------------------------------------------------------
-- 11. Social & Saved Tracks
-- ------------------------------------------------------------
INSERT INTO User_Followers (follower_id, followee_id) VALUES
(1, 2), (2, 1), (1, 3), (3, 1), (2, 4), (4, 2);

INSERT INTO User_Saved_Tracks (user_id, master_track_id) VALUES
(1, 1), (1, 3), (1, 9), (1, 14), (1, 34),
(2, 1), (2, 5), (2, 9), (2, 26), (2, 38),
(3, 18), (3, 22), (3, 46);

-- ------------------------------------------------------------
-- 12. Listening_History (triggers Master_Tracks.total_plays)
-- ------------------------------------------------------------
INSERT INTO Listening_History (user_id, master_track_id, source_used, duration_listened_seconds) VALUES
(1, 1,  'YouTube',      214),
(1, 1,  'YouTube',      210),
(1, 2,  'SoundCloud',   198),
(1, 9,  'Local_Upload', 142),
(1, 14, 'YouTube',      220),
(1, 34, 'SoundCloud',   228),
(2, 1,  'YouTube',      200),
(2, 5,  'YouTube',      241),
(2, 6,  'Spotify',      189),
(2, 9,  'Local_Upload', 142),
(2, 26, 'YouTube',      192),
(3, 18, 'SoundCloud',   180),
(3, 22, 'YouTube',      300);

-- ------------------------------------------------------------
-- 13. User_Taste_Profiles (computed via stored procedure)
-- ------------------------------------------------------------
CALL sp_recalculate_taste_profile(1);
CALL sp_recalculate_taste_profile(2);
CALL sp_recalculate_taste_profile(3);

-- ------------------------------------------------------------
-- 14. Sync_Logs
-- ------------------------------------------------------------
INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message) VALUES
(1, 'Spotify',    'Import', 25, 'Success',         NULL),
(2, 'Spotify',    'Import', 18, 'Partial_Failure', '2 tracks skipped due to missing ISRC metadata.'),
(3, 'YouTube',    'Export', 0,  'Rolled_Back',     'OAuth token expired during batch export.');
