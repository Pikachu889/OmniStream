# MySQL Database Skill
- MySQL 8.0+; InnoDB, utf8mb4; snake_case columns; PascalCase table names exactly as listed.
- Tables/columns:
  - Users(user_id PK, username, email, password_hash, role, account_status, avatar_url, created_at)
  - Connected_Accounts(connection_id PK, user_id FK, platform_name, external_user_id, access_token, refresh_token, token_expires_at, last_synced_at)
  - Artists(artist_id PK, name, bio, image_url, is_verified); Albums(album_id PK, artist_id FK, title, release_date, cover_art_url); Genres(genre_id PK, genre_name)
  - Master_Tracks(master_track_id PK, album_id FK, genre_id FK, title, duration_seconds, isrc_code UNIQUE, total_plays, status, created_at)
  - Track_Artists(master_track_id PK/FK, artist_id PK/FK, role)
  - Platform_Sources(source_id PK, master_track_id FK, platform, external_track_id, stream_uri, is_available, last_verified_at)
  - Track_Fallbacks(fallback_id PK, primary_source_id FK, backup_source_id FK, priority_rank, match_confidence)
  - Playlists(playlist_id PK, owner_id FK, title, description, playlist_type, is_public, track_count, total_duration_seconds, last_exported_at)
  - Playlist_Tracks(playlist_id PK/FK, master_track_id PK/FK, added_by_user_id FK, order_index, added_at)
  - Playlist_Collaborators(playlist_id PK/FK, user_id PK/FK, permission_level, joined_at)
  - User_Followers(follower_id PK/FK, followee_id PK/FK, followed_at); User_Saved_Tracks(user_id PK/FK, master_track_id PK/FK, saved_at)
  - Listening_History(history_id PK, user_id FK, master_track_id FK, source_used, played_at, duration_listened_seconds)
  - User_Taste_Profiles(profile_id PK, user_id UNIQUE FK, top_genre_id FK, top_artist_id FK, total_listening_minutes, last_calculated_at)
  - Sync_Logs(sync_id PK, user_id FK, platform, sync_direction, tracks_processed, status, error_message, executed_at)
- ENUMs: Users.role Listener|Creator|Admin; account_status Active|Restricted|Suspended; Master_Tracks.status Active|Suspended; Track_Artists.role Primary|Featured|Remixer; platform fields Spotify|YouTube|SoundCloud, Platform_Sources.platform additionally Local_Upload; playlist_type Standard|Imported|Blend; permission Editor|Viewer; sync_direction Import|Export; Sync_Logs.status Success|Partial_Failure|Rolled_Back.
- Preserve FKs, composite keys, uniqueness, and 3NF. Use InnoDB FK constraints and indexes for FK/join/search columns. Define explicit delete/update behavior.
- Triggers maintain playlist count/duration after Playlist_Tracks insert/delete/update; keep updates transaction-safe and avoid recursive trigger dependencies. Fallback procedure selects available backups ordered by priority_rank (then stable source_id); never return unavailable sources.
- Use raw parameterized SQL only; never interpolate user input. Name columns explicitly; qualify joins; use transactions for multi-step writes.

OUTPUT PROTOCOL: Return ONLY production-ready code for the requested file. Do NOT output conversational filler, introductory summaries, or trailing explanations. Use concise inline comments only for complex SQL joins or Big-O algorithmic steps. If a file exceeds 150 lines, split it cleanly or ask before continuing.
