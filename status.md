# OmniStream Project Status

**Last Updated:** 2026-12-15
**Current Phase:** Phase 14: Account library, import recovery, history, match review, and account controls — implementation complete; database/live-provider validation pending

---

## Completed Phases

### Phase 1: Database Foundation & Seed Data (Verified in MySQL)
- `db/01_schema.sql` — 17-table 3NF MySQL 8.0+ schema (`InnoDB`, `utf8mb4`, FKs, constraints, `FULLTEXT` & lookup indexes).
- `db/02_triggers_procedures.sql` — Playlist count/duration triggers, play counter trigger, `sp_resolve_track_stream`, `sp_get_blend_candidates`, `sp_recalculate_taste_profile`.
- `db/03_seed.sql` — 5 users, 8 genres, 12 artists, 12 albums, 50 tracks, 69 `Platform_Sources` (with dead links for fallback testing), 12 `Track_Fallbacks`, 3 playlists, listening history, taste profiles, and sync logs.
- **Verification:** Imported into MySQL; triggers and stored procedures verified.

### Phase 2: Pure DSA Engine Module (Tested)
- `src/dsa/TrieSearch.js` — Prefix search (`searchPrefix`) and branch-pruned Levenshtein fuzzy search (`fuzzySearch`).
- `src/dsa/LRUCache.js` — Doubly linked list + `Map` with $O(1)$ `get`, `put`, `delete`, and bounded capacity eviction.
- `src/dsa/BlendGraph.js` — Bipartite User-Track-Genre graph with BFS 2-hop expansion and weighted intersection (`findBlend`).
- `src/dsa/SmartShuffleHeap.js` — Binary min-heap (`push`, `pop`, `peek`, `size`) with `computeWeight` and FIFO tie-breaking.
- `src/dsa/index.js` — Unified module exports.
- **Verification:** `npm run test:dsa` — 4/4 passing.

### Phase 3: Backend API & External OAuth Sync (Tested with Mocked Pool)
- `src/backend/config/db.js`, `src/backend/middleware/auth.js`, `src/backend/services/dsaRegistry.js`
- `src/backend/routes/auth.js`, `tracks.js`, `search.js`, `playlists.js`, `sync.js`
- `src/backend/app.js`, `src/backend/server.js`, `.env.example`
- **Verification:** `npm test` — 10/10 passing (API tests use an in-memory mocked `mysql2` pool).

### Phase 4: Minimalist Frontend & Demo Polish (Built)
- `client/package.json`, `client/vite.config.js` (proxies `/api` to `http://localhost:3001`), `client/index.html`, `client/src/index.css`, `client/src/api.js`
- `client/src/components/SearchBar.jsx` — Debounced Omni-Search with `AbortController`, keyboard navigation, and Trie fuzzy distance badges.
- `client/src/components/TrackList.jsx` — Unified track library view.
- `client/src/components/PlaylistView.jsx` — Playlist browser + **Smart Shuffle** (`SmartShuffleHeap` endpoint).
- `client/src/components/AudioPlayer.jsx` — Unified player with preferred source selector, platform embeds/HTML5 audio, **Fallback Triggered** badge, and **LRU Cache Hit** badge.
- `client/src/components/ImportExportModal.jsx` — Transactional batch import & playlist export UI.
- `client/src/components/BlendDialog.jsx` — Friend selector + `BlendGraph` playlist generator.
- `client/src/App.jsx` & `client/src/main.jsx`
- **Verification:** `cd client && npm run build` — production Vite bundle built cleanly (`dist/`).

> Phases 1–4 describe the academic/demo foundation. Phases 5–12 below now document the provider, import, upload, safety, and deployment code added afterward. Their mocked test results do not by themselves verify live provider credentials, real provider accounts, persistent object storage, or a deployed production environment; use the post-phase readiness list below for those checks.

---

## How to Run Full Stack Locally
1. Copy `.env.example` to `.env` and fill in your MySQL credentials (`DB_HOST`, `DB_USER`, `DB_PASSWORD`, `DB_NAME=omnistream`).
2. Start Backend API:
   ```bash
   npm start
   ```
3. Start Frontend Dev Server (in a second terminal):
   ```bash
   cd client && npm run dev
   ```
4. Open `http://localhost:5173` in your browser.

---

## Next Technical Phases: Real Provider Data and Playback

### Phase 5: Provider Readiness and Integration Contract (Complete & Tested)
- `src/backend/services/tokenCrypto.js` — AES-256-GCM authenticated encryption/decryption for `Connected_Accounts` tokens.
- `src/backend/providers/baseAdapter.js` — `ProviderError`, `normalizeProviderTrack` common shape, and `requestProviderJson` (8s timeout, `429 Retry-After` rate-limit handling, `401` token-expiry detection).
- `src/backend/providers/spotifyAdapter.js`, `youtubeAdapter.js`, `soundcloudAdapter.js`, `index.js` — Real OAuth authorization URL, code exchange, token refresh, profile lookup, and disconnect/revoke adapters.
- `src/backend/routes/auth.js` & `src/backend/app.js` — Removed fake OAuth token generation; added `GET /api/auth/providers/status`, `GET /api/auth/connections/me`, `POST /api/auth/:platform/refresh`, `DELETE /api/auth/:platform`, and explicit `503 NOT_CONFIGURED` responses when credentials are missing.
- `.env.example` & `README.md` — Added `TOKEN_ENCRYPTION_KEY` and manual provider credential setup guide.
- **Verification:** `npm test` — 13/13 passing (`tests/dsa/dsa.test.js`, `tests/backend/api.test.js`, `tests/backend/phase5_providers.test.js` with mocked `fetch` and DB pool).

### Phase 6: Live Provider Search (Complete & Tested)
- `src/backend/providers/spotifyAdapter.js` — Added `getAppAccessToken()` (client credentials) and `searchTracks(query, limit)` returning normalized Spotify metadata, canonical URLs, and embed URLs.
- `src/backend/providers/youtubeAdapter.js` — Added `isSearchConfigured()` (`YOUTUBE_API_KEY`), `parseIso8601DurationMs`, and `searchTracks(query, limit)` calling `search.list` + `videos.list` (`contentDetails,status,snippet`).
- `src/backend/providers/soundcloudAdapter.js` — Added `getAppAccessToken()` and `searchTracks(query, limit)` with `access=playable` and official SoundCloud widget embed URLs.
- `src/backend/routes/catalog.js` & `src/backend/app.js` — Added `GET /api/catalog/search?q=&providers=&limit=` combining local Trie/SQL search with parallel `Promise.allSettled` provider calls, per-provider status/rate-limit reporting, and a 60s ephemeral `LRUCache` (no persistent provider metadata storage).
- `client/src/api.js` & `client/src/components/SearchBar.jsx` — Updated search to query `/api/catalog/search` with 400ms debounce and `Local` vs live provider labels.
- `.env.example` — Added `YOUTUBE_API_KEY`.
- **Verification:** `npm test` (14/14 passing, including `tests/backend/phase6_catalog_search.test.js`) and `cd client && npm run build` (clean production bundle).

### Phase 7: Correct Embeds, Playback, and Availability (Complete & Tested)
- `.gitignore` — Added root ignore rules for `node_modules/`, `client/dist/`, `.env`, logs, and OS files.
- `src/backend/providers/spotifyAdapter.js`, `youtubeAdapter.js`, `soundcloudAdapter.js` — Added ID/URL validators (`extractSpotifyTrackId`, `extractYouTubeVideoId`, `extractSoundCloudUrl`) and live `verifySource(...)` checks (YouTube `privacyStatus`/`embeddable`, Spotify `is_playable`, SoundCloud `access=playable`).
- `src/backend/services/playbackResolver.js` & `src/backend/routes/tracks.js` — Added `buildPlaybackMetadata` (`adapter_type`, `embed_valid`, `embed_url`, `canonical_url`), enforced `MIN_FALLBACK_CONFIDENCE` (85%) on fallback switches, and added `POST /api/tracks/:id/verify` to update `is_available` & `last_verified_at` and invalidate `LRUCache`.
- `client/src/components/AudioPlayer.jsx`, `SearchBar.jsx`, `App.jsx` — Replaced SoundCloud plain link with official SoundCloud Widget `<iframe>`, gated embeds on `embed_valid`, added clear `"Open on {platform}"` handoff links, and enabled direct playback of live search results.
- **Verification:** `npm test` (16/16 passing, including `tests/backend/phase7_playback_verify.test.js`) and `cd client && npm run build` (clean production bundle).

### Phase 8: Real OAuth and Library Import (Complete & Tested)
- `src/backend/routes/auth.js` & provider adapters (`spotifyAdapter.js`, `youtubeAdapter.js`, `soundcloudAdapter.js`) — Added PKCE (`S256` `code_challenge` / `code_verifier`), action-scoped OAuth permissions (`import` vs `export`), `listUserPlaylists`, `fetchPlaylistTracksPage`, and `exportPlaylistTracks`.
- `src/backend/services/providerSyncService.js` & `src/backend/routes/sync.js` — Added authenticated server-side sync endpoints (`GET /api/sync/:platform/playlists`, `POST /api/sync/:platform/preview`, `POST /api/sync/:platform/import-page`, `POST /api/sync/:platform/export-playlist`) with automatic token refresh, resumable `next_cursor`/`resume_cursor` on `429`, per-item match/import reporting, and explicit `approved: true` gate for external playlist exports.
- `client/src/api.js` & `client/src/components/ImportExportModal.jsx` — Replaced the JSON textarea demo with Connect Provider, playlist selector, matched/unmatched preview, resumable paginated import, and approval-gated export.
- **Verification:** `npm test` (17/17 passing, including `tests/backend/phase8_oauth_sync.test.js`) and `cd client && npm run build` (clean production bundle).

### Phase 9: Catalog Population, Matching, and Seed Replacement (Complete & Tested)
- `db/04_provenance_and_matching.sql` — Added `Master_Tracks.is_demo` flag, `Source_Provenance` audit table (`origin_type`, `rights_attribution_url`, `imported_by_user_id`), and `Match_Review_Queue` table for ambiguous matches.
- `db/05_curated_cc_seed.sql` & `scripts/reseed-db.js` (`npm run db:reseed`) — Flagged 50 fabricated seed tracks as `is_demo = TRUE`, added curated CC0/Public Domain recordings with attribution URLs, and added a local reset/reseed workflow.
- `src/backend/services/trackMatcher.js` — Normalized title/artist/duration matcher (`auto_match >= 90`, `ambiguous 60..89` queued for review, `no_match < 60`, skipping `is_demo` tracks) + optional `lookupMusicBrainzByIsrc` enrichment with descriptive `User-Agent`.
- `src/backend/services/providerSyncService.js`, `src/backend/routes/catalog.js`, `src/backend/routes/tracks.js`, `client/src/components/TrackList.jsx` — Integrated `trackMatcher` & `Source_Provenance` into imports, added `POST /api/catalog/save` and `GET /api/catalog/review-queue`, and added `"Demo"` badges on `is_demo` tracks in the UI.
- **Verification:** `npm test` (19/19 passing, including `tests/backend/phase9_matching_provenance.test.js`) and `cd client && npm run build` (clean production bundle).

### Phase 10: Local Upload and Owned Audio (Complete & Tested)
- `db/06_local_uploads.sql` & `scripts/reseed-db.js` — Added `Local_Uploads` table (`owner_id`, `master_track_id`, `source_id`, `storage_key`, `mime_type`, `file_size_bytes`, `rights_confirmed`).
- `src/backend/services/mediaStorage.js` — Safe UUID storage keys in `MEDIA_STORAGE_DIR` (outside public source tree), MIME type allowlist, max upload size & per-user quota checks, and `cleanupOrphanFiles`.
- `src/backend/routes/uploads.js` & `src/backend/app.js` — Added `POST /api/uploads` (rights confirmation + quota + transactional `Local_Upload` source + `Source_Provenance`), `GET /api/uploads/mine`, `GET /api/uploads/:id/stream` (owner-only HTTP `Range` 206 streaming), and `DELETE /api/uploads/:id`.
- `client/src/components/UploadModal.jsx`, `AudioPlayer.jsx`, `App.jsx` — Added audio upload modal with browser metadata duration probe & rights confirmation checkbox, plus authenticated `<audio>` playback.
- `.gitignore` & `.env.example` — Added `storage/` ignore rule and `MEDIA_STORAGE_DIR` / `MAX_UPLOAD_BYTES` / `USER_UPLOAD_QUOTA_BYTES`.
- **Verification:** `npm test` (20/20 passing, including `tests/backend/phase10_local_uploads.test.js`) and `cd client && npm run build` (clean production bundle).

### Phase 11: Identity, Data Integrity, and Operational Safety (Complete & Tested)
- `db/07_jobs_idempotency_audit.sql` & `scripts/reseed-db.js` — Added `Import_Jobs` (idempotency keys + pagination checkpoints) and `Audit_Logs` tables.
- `src/backend/services/operationalSafety.js` — Added `withTokenRefreshLock` (per-user/platform refresh mutex), `withRetryBackoff` (exponential backoff with jitter for transient `5xx`/`NETWORK_ERROR`/short `429`), and `recordAuditLog`.
- `src/backend/routes/playlists.js`, `tracks.js`, `sync.js`, `providerSyncService.js` — Enforced `requireAuth` & per-user ownership/collaborator authorization on private playlists, Blend creation, track source verification/availability updates, and sync endpoints; wired `Idempotency-Key` & `Import_Jobs` checkpointing.
- `client/src/components/AuthModal.jsx`, `api.js`, `App.jsx`, `BlendDialog.jsx`, `PlaylistView.jsx` — Replaced the demo user selector dropdown with real Sign In / Register session authentication (`localStorage` token + `Authorization: Bearer` headers).
- **Verification:** `npm test` (22/22 passing, including `tests/backend/phase11_safety_auth.test.js`) and `cd client && npm run build` (clean production bundle).

### Phase 12: Production Deployment Preparation (Complete & Tested)
- `src/backend/middleware/rateLimit.js`, `src/backend/app.js`, `src/backend/config/db.js`, `src/backend/services/mediaStorage.js` — Added `ALLOWED_ORIGINS` CORS allow-list, security headers, `trust proxy`, fixed-window API rate limiter (`429 Retry-After`), deep DB health check (`/api/health`) + liveness probe (`/api/health/live`), `DB_SSL=true` support, and `VERCEL` + `STORAGE_BACKEND=s3` ephemeral filesystem guard.
- `client/vercel.json`, `client/src/api.js` (`VITE_API_BASE_URL`), `Dockerfile`, `.dockerignore` — Split static Vercel SPA frontend and persistent Node.js backend container configuration.
- `scripts/migrate-db.js` (`npm run db:migrate`), `.env.example`, `docs/DEPLOYMENT.md` — Forward-only `Schema_Migrations` runner, production env template, backup/rollback plan, OAuth review checklist, and privacy/retention disclosures.
- **Verification:** `npm test` (23/23 passing, including `tests/backend/phase12_production.test.js`) and `cd client && npm run build` (clean production bundle).

### Phase 13: Deployment Hardening — Managed MySQL, S3, SoundCloud Scraping (Complete & Tested)
- `src/backend/config/db.js` — Shared `buildConnectionOptions()` with managed-MySQL TLS (`DB_SSL`, `DB_SSL_CA` CA-bundle path, `DB_SSL_REJECT_UNAUTHORIZED` dev escape hatch), connection pooling, and `diagnose()`; reused by `scripts/migrate-db.js` and `scripts/reseed-db.js`.
- `src/backend/app.js`, `server.js` — `/api/health` now reports `db_ssl` + media-storage status; startup logs print DB connectivity/version/TLS mode and storage backend without secrets.
- `src/backend/services/mediaStorage.js` — S3 backend completed: SigV4 PUT/GET/HEAD/DELETE, virtual-hosted AWS URLs vs path-style custom `S3_ENDPOINT`, `ListObjectsV2`-based orphan cleanup, `getStorageStatus()`.
- `src/backend/providers/soundcloudAdapter.js` — Credential-free SoundCloud search via public-page scraping (hydration JSON → permalink/oEmbed fallback), oEmbed-based `verifySource`, `metadata_source: "scrape"` labeling, `SOUNDCLOUD_SCRAPE_ENABLED` kill switch; failures raise `ProviderError`, never fake results.
- `client/src/components/SearchBar.jsx` — Scraped SoundCloud results labeled "·scraped".
- `tests/backend/phase13_deployment.test.js` — 7 tests: MySQL TLS config, S3 URL styles + orphan cleanup, upload stream-ticket auth negatives, `VITE_API_BASE_URL` wiring, mocked SoundCloud scraping success/failure.
- `docs/DEPLOYMENT.md`, `README.md`, `.env.example` — Managed MySQL/TLS steps, least-privilege DB grants and S3 bucket IAM, backup/restore procedures, provider limitations.
- **Verification:** `npm test` — 31/31 passing; `cd client && npm run build` — clean production bundle.

### Phase 14: Account-Private Library and First-Run Import (Code complete; live validation pending)
- `src/backend/routes/tracks.js` — `GET /api/tracks` now requires authentication and returns only active, non-demo tracks joined through that account’s `User_Saved_Tracks` rows. The account’s imported-source context is returned with each track.
- `src/backend/routes/catalog.js` — local catalog search is scoped to the signed-in user’s saved tracks; anonymous searches no longer receive another account’s library. Saving live search results verifies the provider source and records the verified URL and import origin.
- `src/backend/providers/spotifyAdapter.js` — Spotify import authorization now requests `user-read-recently-played`; import sources include recently played, saved tracks, and actual playlists. `src/backend/providers/youtubeAdapter.js` continues to use accessible playlists only (YouTube Data API watch history is not available).
- `src/backend/services/providerSyncService.js` and `src/backend/routes/sync.js` — provider imports save account ownership and provider/playlist/track URL context alongside the existing playlist and source provenance. Import page requests accept a capped page size.
- `client/src/components/AuthModal.jsx`, `ImportExportModal.jsx`, `App.jsx` — new registrations open a welcome/import step, with a skip option and a route back through Import. Provider sources can be previewed; the welcome import flow caps processing at 50 tracks. Removed fixed demo/live sample titles from the home view; library summaries now derive from the signed-in account’s library.
- `client/src/components/SearchBar.jsx`, `SearchResultsView.jsx`, `TrackList.jsx` — track actions include Save to library for live provider results and a separate Add to playlist action. Imported library tracks reuse their existing `master_track_id`; saves refresh the library.
- `db/08_user_import_sources.sql` — adds `User_Import_Entries` to retain provider, source type, playlist ID/title, provider track ID/URL, and import timestamp for each user-owned entry. `scripts/migrate-db.js` includes this migration.
- `src/backend/services/providerSyncService.js`, `src/backend/routes/sync.js`, `client/src/components/ImportExportModal.jsx` — verify imported provider items before marking sources available, report imported/matched/duplicate/skipped/review counts, list recent jobs, resume paused/failed jobs, and return the committed checkpoint rather than re-importing a stale page on idempotent retry.
- `src/backend/routes/tracks.js`, `client/src/components/TrackList.jsx`, `client/src/App.jsx` — add saved/all library scope, text/genre/playability filters, sorting, multi-select, saved-track removal, batch playlist additions, source availability display, and source switching.
- `src/backend/routes/history.js`, `client/src/components/HistoryPanel.jsx`, `client/src/App.jsx` — record authenticated OmniStream listening sessions in `Listening_History` and show recent plays and aggregate stats separately from provider history.
- `src/backend/routes/catalog.js`, `client/src/components/MatchReviewModal.jsx` — allow the importing user to merge, keep separate, or dismiss ambiguous match reviews; provider sources are verified before resolution.
- `src/backend/routes/auth.js`, `client/src/components/AccountDataModal.jsx` — add provider disconnect, imported-data removal, and confirmed account deletion with upload-file cleanup and user-scoped cleanup of reviews/jobs/history.
- `db/09_account_features.sql` — adds detailed import count columns, provider URL and match-review statuses; `scripts/migrate-db.js` includes this migration.
- `client/src/App.jsx`, `client/src/api.js`, `src/backend/routes/playlists.js` — direct track selection, queue next/previous, playlist play-all, and source changes now request/preserve playback appropriately; Spotify end detection tolerates pause/state field variants and wrapped playback positions; Spotify now uses a single controller with explicit load/start/retry sequencing, provider callbacks are keyed to the active track/source, stale pause events cannot cancel the next track, and initial player pause events are ignored until playback starts. Smart Shuffle rerolls with fresh taste-weighted randomness, updates the active playlist queue while preserving the current track, and uses only the authenticated listener’s history.
- **Database migration required:** Yes. Configure the target database in `.env`, take a backup, then run `npm run db:migrate` from the repository root. This applies pending migrations, including `db/08_user_import_sources.sql` and `db/09_account_features.sql` (as well as any earlier unrecorded migrations). These migrations have not been run against the target database in this work session.
- **Verification:** `npm test` — 33/33 passing, including mocked import-source verification and Phase 14 listening-history ownership/account-deletion checks; `cd client && npm run build` — clean production bundle; backend and updated test syntax checks pass. Live provider-account testing and applying migrations to the target database remain outstanding.

## Post-Phase Readiness: Recommended Next Work

The roadmap features are implemented, but a code-complete phase is not the same as a live-provider or production acceptance run. Status of the readiness items as of 2026-12-14:

1. ~~**Update Spotify playlist API paths.**~~ **Done.** `spotifyAdapter.js` reads playlist items via `GET /v1/playlists/{id}/items` and writes via `POST /v1/playlists/{id}/items` (the `/tracks` endpoints are no longer referenced anywhere in `src/`).
2. **Run credential-backed end-to-end checks.** Still open — `npm run verify:live` (`scripts/verify-providers-live.js`) exercises real search + `verifySource` per provider but currently reports `SKIPPED` for all three because `.env` has no `SPOTIFY_*`, `YOUTUBE_*`, or `SOUNDCLOUD_*` credentials. With credentials it covers search/embed/playability only; OAuth connect/refresh/disconnect, playlist preview/import, and export still need a manual or scripted live run against a real account and database.
3. ~~**Close remaining auth/security gaps.**~~ **Done.** `routes/auth.js` keeps the PKCE `code_verifier` server-side in a one-time in-memory store keyed by an opaque nonce carried in the signed JWT `state` (verifier never leaves the server; state is single-use via `consumePkceVerifier`). `middleware/auth.js` and `services/tokenCrypto.js` fail closed in production (`AUTH_SECRET` / `TOKEN_ENCRYPTION_KEY` required when `NODE_ENV=production`) and use random ephemeral secrets only in development. `routes/uploads.js` no longer accepts session tokens in the query string: `GET /api/uploads/:id/stream` requires either an `Authorization: Bearer` header or a short-lived (60s) scoped `media_stream` ticket from `POST /api/uploads/:id/stream-ticket`, and session tokens are rejected as tickets.
4. ~~**Finish deployment storage and frontend API wiring.**~~ **Done.** `mediaStorage.js` implements `STORAGE_BACKEND=s3` with SigV4-signed PUT/GET/HEAD/DELETE (virtual-hosted style for AWS, path-style for custom `S3_ENDPOINT`), and `client/src/components/UploadModal.jsx` uploads through `uploadAudioFile()` in `client/src/api.js`, which honors `VITE_API_BASE_URL`.
5. ~~**Remove or harden legacy sync endpoints.**~~ **Done.** `POST /api/sync/import` and `POST /api/sync/export` return `410 Gone` unless `ENABLE_LEGACY_SYNC=true` (documented in `.env.example`); callers use the provider-backed `:platform/playlists|preview|import-page|export-playlist` routes.
6. **Make provider saves authoritative and idempotent.** `routes/catalog.js` trusts posted provider IDs/metadata when saving a live search result. Re-fetch or verify the provider item server-side, handle duplicate-key races, and use the review queue for ambiguous catalog matches.
7. **Complete real-data rollout and operations.** Treat `db/03_seed.sql` as demo-only, exercise curated recordings and authorized imports on a clean database, document provider-specific retention/deletion behavior, then deploy a staging stack and confirm backups, migrations, OAuth redirects, monitoring, and rollback.
