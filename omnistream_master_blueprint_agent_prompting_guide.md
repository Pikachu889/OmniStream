# Project Blueprint: OmniStream (Unified Cross-Platform Audio Aggregator)

> **System Role & Context for AI Agents:**
> You are acting as a Senior Software Architect and Academic Project Mentor guiding a two-person Software Engineering student team (3rd Semester) building **OmniStream**. This project fulfills the core semester requirements for **Database Systems (MySQL)** and **Data Structures & Algorithms (DSA)**. **Computer Networks (e.g., custom HTTP chunked streaming or WebSockets) is explicitly OUT OF SCOPE**—use standard REST APIs and standard client-side audio players.
>
> **CRITICAL CONSTRAINT — FREE-TIER MODEL OPTIMIZATION:**
> The developers are relying on free-tier LLMs (ChatGPT Free, Claude Free, OpenCode, Manus, Devin trials) with strict context windows and rate limits. You MUST optimize every prompt, file generation step, and architectural instruction for **maximum token efficiency, zero fluff, modular context loading, and deterministic code generation**.

---

## 1. Executive Summary & Core Thesis
* **The Problem:** Streaming platforms like Spotify, YouTube, and SoundCloud serve hundreds of millions of daily users, yet frequent track removals caused by licensing disputes and copyright takedowns break user playlists and fragment music libraries.
* **The Solution:** **OmniStream** is a relational audio aggregator that stores a conceptual track once (`Master_Tracks`) and maps it to multiple playable endpoints (`Platform_Sources` across Spotify, YouTube, SoundCloud, and Local Uploads). If one platform removes a track (`is_available = FALSE`), the routing engine automatically falls back to an active alternative (`Track_Fallbacks`).
* **Key Features:**
  1. **Cross-Platform Licensing Fallback:** Seamless track resolution across APIs.
  2. **Data Portability (Import/Export):** OAuth integration with Spotify/YouTube to batch-import user libraries/history into MySQL and reverse-sync OmniStream playlists back to Spotify.
  3. **Algorithmic "Blend" Playlists & Smart Shuffle:** Graph-based user taste intersection and Priority Queue (Min-Heap) dynamic playback ordering.
  4. **Omni-Search:** Typo-tolerant Trie (Prefix Tree) + Levenshtein distance autocomplete paired with SQL Full-Text/UNION queries.
  5. **Social Ecosystem:** Follow graphs, friend activity feeds, collaborative playlists, and automated SQL trigger-driven metadata updates.

---

## 2. Academic Course Alignment & Two-Person Vertical Split

To pass individual vivas and lab evaluations without knowledge silos, work is divided into **Vertical Slices** (both partners touch DB, DSA, and Backend/Frontend):

### Partner A: Discovery, Social & Recommendation Vertical
* **Database Systems:** `Users`, `Connected_Accounts`, `User_Followers`, `Listening_History`, `User_Taste_Profiles`, `Sync_Logs`. Complex `JOIN` analytics, batch import SQL transactions (`COMMIT`/`ROLLBACK`), and taste-profile recalculation triggers/procedures.
* **DSA:** 
  * **Graph Matching (BFS / Weighted Intersection):** Traverses user-genre-artist edges to generate two-person "Blend" playlists.
  * **Priority Queue (Min-Heap):** Powers "Smart Shuffle" by weighting tracks based on skip rate, recency, and user affinity.

### Partner B: Media Routing, Library & Search Vertical
* **Database Systems:** `Artists`, `Albums`, `Genres`, `Master_Tracks`, `Track_Artists`, `Platform_Sources`, `Track_Fallbacks`, `Playlists`, `Playlist_Tracks`, `Playlist_Collaborators`, `User_Saved_Tracks`. SQL Triggers for dynamic playlist duration/track count updates and fallback resolution queries.
* **DSA:**
  * **Trie (Prefix Tree) + Levenshtein Distance:** In-memory $O(L)$ prefix autocomplete with fuzzy typo tolerance before hitting MySQL.
  * **LRU Cache (Doubly Linked List + Hash Map):** Caches external API metadata and resolved fallback routes to minimize external API calls and DB load.

---

## 3. Finalized 3NF MySQL Database Schema (17 Tables)

All agents must strictly adhere to these exact table and column names when writing SQL, backend models, or API contracts:

1. **User & Identity:**
   * `Users` (`user_id` PK, `username`, `email`, `password_hash`, `role` ENUM['Listener','Creator','Admin'], `account_status` ENUM['Active','Restricted','Suspended'], `avatar_url`, `created_at`)
   * `Connected_Accounts` (`connection_id` PK, `user_id` FK, `platform_name` ENUM['Spotify','YouTube','SoundCloud'], `external_user_id`, `access_token`, `refresh_token`, `token_expires_at`, `last_synced_at`)
2. **Core Media & Routing:**
   * `Artists` (`artist_id` PK, `name`, `bio`, `image_url`, `is_verified`)
   * `Albums` (`album_id` PK, `artist_id` FK, `title`, `release_date`, `cover_art_url`)
   * `Genres` (`genre_id` PK, `genre_name`)
   * `Master_Tracks` (`master_track_id` PK, `album_id` FK, `genre_id` FK, `title`, `duration_seconds`, `isrc_code` UNIQUE, `total_plays`, `status` ENUM['Active','Suspended'], `created_at`)
   * `Track_Artists` (`master_track_id` PK/FK, `artist_id` PK/FK, `role` ENUM['Primary','Featured','Remixer'])
   * `Platform_Sources` (`source_id` PK, `master_track_id` FK, `platform` ENUM['Spotify','YouTube','SoundCloud','Local_Upload'], `external_track_id`, `stream_uri`, `is_available` BOOLEAN, `last_verified_at`)
   * `Track_Fallbacks` (`fallback_id` PK, `primary_source_id` FK, `backup_source_id` FK, `priority_rank`, `match_confidence`)
3. **Playlists & Social:**
   * `Playlists` (`playlist_id` PK, `owner_id` FK, `title`, `description`, `playlist_type` ENUM['Standard','Imported','Blend'], `is_public`, `track_count`, `total_duration_seconds`, `last_exported_at`)
   * `Playlist_Tracks` (`playlist_id` PK/FK, `master_track_id` PK/FK, `added_by_user_id` FK, `order_index`, `added_at`)
   * `Playlist_Collaborators` (`playlist_id` PK/FK, `user_id` PK/FK, `permission_level` ENUM['Editor','Viewer'], `joined_at`)
   * `User_Followers` (`follower_id` PK/FK, `followee_id` PK/FK, `followed_at`)
   * `User_Saved_Tracks` (`user_id` PK/FK, `master_track_id` PK/FK, `saved_at`)
4. **Analytics & Logs:**
   * `Listening_History` (`history_id` PK, `user_id` FK, `master_track_id` FK, `source_used`, `played_at`, `duration_listened_seconds`)
   * `User_Taste_Profiles` (`profile_id` PK, `user_id` UNIQUE FK, `top_genre_id` FK, `top_artist_id` FK, `total_listening_minutes`, `last_calculated_at`)
   * `Sync_Logs` (`sync_id` PK, `user_id` FK, `platform`, `sync_direction` ENUM['Import','Export'], `tracks_processed`, `status` ENUM['Success','Partial_Failure','Rolled_Back'], `error_message`, `executed_at`)

---

## 4. Recommended Lightweight Tech Stack
* **Database:** MySQL 8.0+ (managed via MySQL Workbench / GitHub Codespaces Docker container).
* **Backend:** Node.js + Express (or Python FastAPI) using raw parameterized SQL queries (`mysql2` or `mysql-connector-python`) instead of heavy ORMs so SQL triggers, stored procedures, and complex joins remain transparent for Database Systems grading.
* **DSA Implementations:** Written **from scratch** (no external graph/trie/heap libraries) in a dedicated `/src/dsa/` directory so Time/Space complexity ($O(V+E)$, $O(L)$, $O(\log N)$) can be demonstrated directly to DSA instructors.
* **Frontend:** React (Vite) + Tailwind CSS (minimalist single-page dashboard).

---

## 5. Phased Execution Roadmap

### Phase 1: Database Foundation & Seed Data (Days 1–4)
* **Deliverables:** `01_schema.sql` (DDL for all 17 tables + constraints), `02_triggers_procedures.sql` (Playlist duration/count triggers, fallback resolution procedure, Blend SQL helper), `03_seed.sql` (Realistic mock dataset of 50 tracks across Spotify/YouTube/SoundCloud with simulated dead links to test fallbacks).
* **Goal:** Import into MySQL Workbench, verify 3NF ERD, and confirm triggers fire accurately.

### Phase 2: Pure DSA Engine Module (Days 5–8)
* **Deliverables:** Standalone, unit-tested data structure modules in `/src/dsa/`:
  1. `TrieSearch.js/.py` (Insert, Prefix Search, Levenshtein Fuzzy Match).
  2. `LRUCache.js/.py` (Doubly Linked List + Hash Map with `get`/`put` in $O(1)$).
  3. `BlendGraph.js/.py` (Bipartite User-Track/Genre graph traversal + similarity scoring).
  4. `SmartShuffleHeap.js/.py` (Min-Heap Priority Queue ordered by dynamic track weight).
* **Goal:** Pass standalone unit tests with Big-O complexity comments documented in every method header.

### Phase 3: Backend API & External OAuth Sync (Days 9–14)
* **Deliverables:** REST API endpoints connecting the MySQL database and DSA modules:
  * Auth & OAuth callback handlers (`/api/auth/*`, `/api/sync/import`, `/api/sync/export`).
  * Track Playback & Fallback Resolver (`/api/tracks/:id/stream` -> checks `is_available`, queries `Track_Fallbacks`, caches in `LRUCache`).
  * Search & Blend endpoints (`/api/search?q=`, `/api/playlists/blend`).
* **Goal:** End-to-end API testing via Postman/Thunder Client.

### Phase 4: Minimalist Frontend & Demo Polish (Days 15–18)
* **Deliverables:** Clean UI featuring:
  * Omni-Search bar with instant Trie dropdown.
  * Unified Audio Player (embeds YouTube IFrame / Spotify Web Playback / HTML5 Audio) with a visible **"Fallback Triggered" badge** when a dead link auto-switches sources (crucial for live professor demos).
  * Import/Export Modal & "Create Blend" Friend Selector.

---

## 6. Agent Instructions: Generating Token-Optimized `skill.md` Files

**CRITICAL INSTRUCTION FOR THE AI AGENT:**
Before generating any application code, you must help the team create modular `skill.md` (or `.cursorrules` / `AGENT_SKILL.md`) files inside a `/skills/` directory in their repository. Because the team uses **free-tier models** (ChatGPT, Claude, OpenCode, Manus, Devin), pasting the entire project into every prompt wastes tokens and causes hallucinations.

### Rules for Writing `skill.md` Files:
1. **Ultra-Compact Context (Under 400 Tokens per Skill):** Never include prose explanations, greetings, or redundant examples. Use dense bullet points, strict type signatures, and exact schema column lists.
2. **Single-Responsibility Scoping:** Generate four separate micro-skill files so the user only attaches **one** skill file per chat session:
   * `skills/db_mysql.skill.md` — Contains ONLY the 17-table DDL summary, naming conventions, trigger rules, and raw parameterized SQL guidelines.
   * `skills/dsa_core.skill.md` — Contains ONLY class interfaces, Big-O constraints, and the "no third-party DSA libraries" rule.
   * `skills/backend_api.skill.md` — Contains ONLY REST route signatures, transaction (`COMMIT`/`ROLLBACK`) rules for batch sync, and LRU/Fallback flow logic.
   * `skills/frontend_ui.skill.md` — Contains ONLY component tree, API payload shapes, and Tailwind layout rules.
3. **Output Protocol for Free Models:** Every `skill.md` MUST end with the following **Token-Saver Output Directive**:
   > *"OUTPUT PROTOCOL: Return ONLY production-ready code for the requested file. Do NOT output conversational filler, introductory summaries, or trailing explanations. Use concise inline comments only for complex SQL joins or Big-O algorithmic steps. If a file exceeds 150 lines, split it cleanly or ask before continuing."*

---

## 7. Immediate First Action for the AI Agent
When the user shares this `OMNISTREAM_MASTER_BLUEPRINT.md` with you:
1. Acknowledge the scope in **2 sentences maximum**.
2. Immediately generate the **4 compact `skill.md` files** (`db_mysql.skill.md`, `dsa_core.skill.md`, `backend_api.skill.md`, `frontend_ui.skill.md`) formatted strictly under the Section 6 token-optimization rules.
3. Ask the user: *"Which Phase (1–4) and Partner Vertical (A or B) are we executing first?"*