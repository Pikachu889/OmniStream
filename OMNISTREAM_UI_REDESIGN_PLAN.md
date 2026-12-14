# OmniStream — Stage 1: Deep Codebase Inspection & UI Redesign Blueprint (Revised Scope)

- **Stage:** 2 Complete (Awaiting live full-stack & browser verification)
- **Repository:** `d:\Database project 2026` (branch `omnistream-ui-redesign`, based on `main` commit `6e31554`)
- **Blueprint approval:** Approved.
- **Implementation status:** Stage 2 frontend redesign implemented and production build verified (`npm --prefix client run build`, `client/tests/queue.test.mjs`, `client/tests/artists.test.mjs`, `npm run test:dsa`). See `STAGE2_IMPLEMENTATION_REPORT.md` for full details and pending live/browser checks.

---

## 1. Executive Summary & Approved Redesign Philosophy

**OmniStream** is a cross-platform music aggregation workspace built as a Node.js/Express + MySQL 8.0+ backend paired with a React 19 + Vite 6 + Tailwind CSS 4 frontend (`client/`), powered by four from-scratch Data Structures & Algorithms modules (`src/dsa/`).

Its core thesis is **track-level abstraction and resilient playback routing**:
1. Conceptual recordings live once in `Master_Tracks` and link to playable endpoints in `Platform_Sources` across **Spotify**, **YouTube**, **SoundCloud**, and authenticated **Local Uploads**.
2. Explicit fallback chains (`Track_Fallbacks`) and stored procedure `sp_resolve_track_stream` automatically switch playback to an active backup source (`MIN_FALLBACK_CONFIDENCE = 85.0`) when a preferred source is unavailable, caching routes in an `LRUCache`.
3. Users can search both the local library (`TrieSearch` + MySQL `LIKE`) and live provider catalogs (`GET /api/catalog/search`), browse playlists, run `SmartShuffleHeap` reordering, generate two-user `BlendGraph` playlists, import/export provider playlists over PKCE OAuth (`ImportExportModal`), and upload owned audio files (`UploadModal`) streamed via short-lived `media_stream` tickets and HTTP `Range` (`206`) requests.

### Stage 2 Guiding Principle
> **PRESERVE every existing working feature, FIX existing frontend bugs, and IMPLEMENT valuable new frontend improvements—without modifying backend APIs or database schemas.**

Specifically, Stage 2 will:
1. **Transform the UX into a mature, Spotify-inspired 3-zone listening workspace** (collapsible Left *Your Library* sidebar, dynamic Center Canvas for Home / Library / Search / Playlist Detail, toggleable Right *Now Playing & Queue* panel, and a slim persistent Bottom Dock) in OmniStream's **dark-only Signal Room after dark** identity.
2. **Add a real frontend-only Client-Side Playback Queue** (`Add to Queue`, `Play Next`, `Remove`, `Clear Queue`, `Previous`/`Next`, `Play All`, and `Up Next` panel) supporting both library tracks and live provider results via `resolveAndPlay()`, with honest manual controls for third-party embeds.
3. **Solve the player architecture cleanly:** One **single persistent player instance** (`<iframe>` or `<audio>`) in the DOM that never unmounts or resets playback when changing views, toggling the Now Playing panel, expanding/collapsing stage mode, or resizing across Desktop, Tablet, and Mobile layouts.
4. **Fix 5 verified frontend bugs** discovered during inspection (`Scraped` SoundCloud badge, `BlendDialog` async user selection, `ImportExportModal` state reset, iframe remounting, and `AuthModal` password visibility toggle).
5. **Keep unwired backend endpoints out of Stage 2 scope** as a separate Future-Enhancements Backlog.

---

## 2. Verified Architecture Overview

### 2.1 Repository & Git State
- **Branch:** `main` (`origin/main` at `https://github.com/Pikachu889/OmniStream`, commit `6e31554 Deslop v1`).
- **Working tree:** Phase 1 foundation changes are present in `client/`; the modular stylesheet now includes a compatibility partial for legacy classes still used by the existing JSX. No backend, database, authentication, OAuth, provider, playback, queue, or DSA implementation was changed during the compatibility correction.
- **Remote sync check:** `git fetch origin` could not reach GitHub inside the offline sandbox (`getaddrinfo() thread failed to start`); local `main` matched `origin/main` at clone time.
- **Local dependency state:** `client/node_modules/` is present and the production build passes. Root `node_modules/` is **not** installed in this clone; the DSA tests pass 4/4 via `node:test`. The full backend test suite was not run because backend changes are out of scope.
- **Visual verification:** Current and pre-refactor production builds were compared in Chrome at 1440x1000 and 390x844. The existing layout, panels, player dock, and responsive arrangement are preserved. Right-edge clipping at 390px is present in both versions and is not introduced by Phase 1.
- **Phase 2:** Not started.

### 2.2 Stack & Module Architecture

| Layer | Verified Implementation | Key Files |
|---|---|---|
| **Frontend Shell & UI** | React `^19.0.0`, Vite `^6.0.0`, Tailwind CSS `^4.0.0` (`@tailwindcss/vite`), JavaScript (`.jsx`), no router library, no external state library, no external icon/animation library | `client/package.json`, `client/vite.config.js`, `client/src/App.jsx`, `client/src/index.css`, `client/src/api.js` |
| **Backend API** | Node.js + Express `^5.2.1`, raw `mysql2` `^3.22.0` parameterized SQL, `cors` `^2.8.6`, `dotenv` `^18.0.10`, HMAC-SHA256 JWT-like tokens, AES-256-GCM provider token encryption | `src/backend/app.js`, `src/backend/server.js`, `src/backend/config/db.js`, `src/backend/middleware/auth.js`, `src/backend/middleware/rateLimit.js` |
| **DSA Engine** | Pure from-scratch JS: `TrieSearch`, `LRUCache`, `BlendGraph`, `SmartShuffleHeap` | `src/dsa/TrieSearch.js`, `src/dsa/LRUCache.js`, `src/dsa/BlendGraph.js`, `src/dsa/SmartShuffleHeap.js`, `src/dsa/index.js` |
| **Database** | MySQL 8.0+ (17 base 3NF tables in `db/01_schema.sql`, triggers & stored procedures in `db/02_triggers_procedures.sql`, plus migrations `db/04`–`db/07`) | `db/01_schema.sql` through `db/07_jobs_idempotency_audit.sql`, `scripts/migrate-db.js`, `scripts/reseed-db.js` |
| **Provider Adapters** | Real OAuth (PKCE S256), search, verify, playlist listing, paginated import, and export adapters for Spotify, YouTube, SoundCloud (with public-page scrape + oEmbed fallback when SC creds missing) | `src/backend/providers/baseAdapter.js`, `spotifyAdapter.js`, `youtubeAdapter.js`, `soundcloudAdapter.js`, `index.js` |
| **Media & Sync Services** | Playback metadata builder, ISRC/fuzzy matcher (`trackMatcher.js`), resumable sync (`providerSyncService.js`), local + SigV4 S3 upload storage (`mediaStorage.js`), refresh lock/retry/audit (`operationalSafety.js`) | `src/backend/services/*.js` |

### 2.3 How Core Parts Connect
1. **Authentication:** `AuthModal` posts to `POST /api/auth/login` or `/api/auth/register`, persists `{ user, token }` in `localStorage` (`omnistream_auth`), and attaches `Authorization: Bearer` headers via `client/src/api.js`.
2. **Library & Playlists:** `App.jsx` fetches `GET /api/tracks?limit=50`, `GET /api/playlists` (with optional Bearer token for private/collaborator playlists), and `GET /api/playlists/users` (for `BlendDialog`).
3. **Omni-Search:** `SearchBar.jsx` debounces (400 ms) with `AbortController` to `GET /api/catalog/search?q=&limit=5`, returning `local_results` (`TrieSearch` + MySQL `LIKE`), `provider_results` (Spotify/YouTube/SoundCloud in parallel + 60s `LRUCache`), and `provider_status`.
4. **Playback Resolution (`resolveAndPlay`):** Library/playlist tracks (`master_track_id`) resolve via `GET /api/tracks/:id/stream?platform=...` (`sp_resolve_track_stream` + `Track_Fallbacks` ≥85% confidence + `LRUCache`). Live search results and starter tracks (`_kind: 'live'`) build the stream object client-side from `provider`, `external_id`, `canonical_url`, `embed_url`, and `playable`.
5. **Local Upload Playback:** For `Local_Upload` matching `/api/uploads/(\d+)/stream`, `AudioPlayer.jsx` requests a 60s `media_stream` ticket via `POST /api/uploads/:id/stream-ticket` and plays `<audio controls src="/api/uploads/:id/stream?ticket=...">` with HTTP `206` Range seeking.
6. **Provider OAuth & Sync:** `ImportExportModal.jsx` checks `GET /api/auth/providers/status` and `GET /api/auth/connections/me`, launches PKCE OAuth popup via `GET /api/auth/:platform?action=...&frontend_origin=...`, listens for `window.postMessage({ type: 'omnistream:provider-connected', platform })`, and runs `/api/sync/:platform/{playlists,preview,import-page,export-playlist}`.

### 2.4 Verified Discrepancies Between Documentation & Actual Code

| Doc Source | Claim in Docs | Verified Reality in Code |
|---|---|---|
| `status.md` (line 124) & `README.md` (line 41) | *"Scraped SoundCloud results labeled '·scraped' in the UI"* (`SearchBar.jsx`) | `client/src/components/SearchBar.jsx` does **not** render `metadata_source` or `"·scraped"`; `soundcloudAdapter.js` returns `metadata_source: 'scrape'`, which `SearchBar.jsx` currently drops. **Approved Stage 2 fix.** |
| `frontend-design-progress.md` (line 68) | *"Dev-server POST requests are currently rejected by the server's CORS allowlist"* | `src/backend/app.js` defaults `ALLOWED_ORIGINS` to `'http://localhost:5173,http://127.0.0.1:5173'`, and `client/vite.config.js` proxies `/api` to `http://localhost:3001`. |
| `skills/frontend_ui.skill.md` & `skills/backend_api.skill.md` | Reference `POST /api/sync/import` and `/export` | Legacy endpoints return `410 Gone` unless `ENABLE_LEGACY_SYNC=true` (`routes/sync.js`). `ImportExportModal.jsx` uses `/api/sync/:platform/*`. (`api.js` still exports unused `syncImport`, `syncExport`, `searchTracks`.) |
| `status.md` (line 35) & `README.md` (line 82) | Mention an **"LRU Cache Hit" badge** in `AudioPlayer.jsx` | Removed in `0e18638`/`6e31554`; only `"Alternate source"` (`fallback_triggered`) is displayed. |
| `README.md` (line 49) vs `status.md` (line 127) | `README.md` says `23 tests`; `status.md` says `31/31` | `tests/` has 11 test files (`dsa.test.js` + 10 backend files); root `node_modules/` is missing in this clone. |
| `db/03_seed.sql` vs `client/` | `Albums.cover_art_url` stores `https://cdn.omnistream.local/...`; `GET /api/tracks` returns `cover_art_url` | `cdn.omnistream.local` does not resolve, and neither `TrackList.jsx` nor `AudioPlayer.jsx` renders artwork yet. |
| Backend routes vs `client/` | `POST /api/catalog/save`, `GET /api/catalog/review-queue`, `GET /api/uploads/mine`, `DELETE /api/uploads/:id`, `POST /api/tracks/:id/verify`, `POST /api/auth/:platform/refresh`, `DELETE /api/auth/:platform` exist on server | Not wired into `client/src/api.js` or UI. **Explicitly placed in Future-Enhancements Backlog (Section 3.4).** |

---

## 3. Feature Inventory, Bug Fixes, Approved New Scope & Backlog

### 3.1 Preserved Existing Features (26 Verified Features)

| # | Feature | Existing behaviour | Relevant components/files | Dependencies | Must preserve | Acceptance test |
|---|---|---|---|---|---|---|
| 1 | **Unified Library Listing** | Fetches up to 50 active tracks (`GET /api/tracks?limit=50`), shows index, title, artists, album, source-chain dots/count, genre, duration, `is_demo` badge, active row highlight. | `App.jsx`, `TrackList.jsx`, `api.js` (`fetchTracks`), `format.js` | `GET /api/tracks`, `Master_Tracks`, `Platform_Sources` | Clicking track plays via `resolveAndPlay(track)`; `is_demo` and active markers visible without color-only cues. | Library loads all tracks; clicking row triggers `/api/tracks/:id/stream`; active row highlights. |
| 2 | **Library Loading, Error, Empty & Fixture States** | 6-row skeleton + `aria-live` status; error alert + `Try again` + `Search services`; empty CTAs; fixture banner when all tracks have `is_demo`. | `TrackList.jsx` | `onRetry`, `onUpload`, `onImport`, `onSearchFocus` | Honest states; never replace API errors with mock tracks. | Test API 500, `[]`, and all-demo response; verify skeleton, retry, CTAs, and fixture note. |
| 3 | **Library Summary Metrics** | Computes tracks count, total `available_sources`, playlist count, and total runtime (`formatLongDuration`). | `App.jsx` (`summary`), `format.js` | `tracks`, `playlists` state | Accurate tabular figures labeled `"Linked sources"`. | Verify counts match API responses. |
| 4 | **Starter Live Examples** | Renders 2 live provider examples (`Need 2` by Pinegrove, `Get Lucky` by Daft Punk et al.) with direct `Play on Spotify` / `Play on YouTube` buttons (`_kind: 'live'`). | `App.jsx` (`STARTER_TRACKS`), `ProviderMark.jsx` | `resolveAndPlay` | Direct provider playback and external link work without DB track IDs. | Click Spotify & YouTube buttons on starter cards; verify embed & external link. |
| 5 | **Global Cross-Platform Search** | Debounced (400 ms) combobox (`role="combobox"`, `listbox`) calling `GET /api/catalog/search?q=&limit=5` with `AbortController`; groups `In your library` and `Across services`; keyboard Arrow/Home/End/Enter/Escape + clear button. | `SearchBar.jsx`, `api.js` (`searchCatalog`), `ProviderMark.jsx` | `GET /api/catalog/search`, `TrieSearch`, provider adapters | Debounce, abort cancellation, keyboard combobox ARIA, `Unavailable` badge when `playable === false`. | Rapid typing aborts prior requests; Arrow/Enter selects item; Escape closes popover. |
| 6 | **Search Provider Status & Error Handling** | Reads `provider_status` (`ok`, `disabled`, `rate_limited`, `error`) and renders truthful note + error/empty states. | `SearchBar.jsx` | `data.provider_status` | Accurate status messaging for disabled vs rate-limited/errored services. | Mock partial outage; verify footer note reflects disabled vs errored providers. |
| 7 | **Track Playback Resolution & Fallback Routing** | Calls `GET /api/tracks/:id/stream` (or `_kind: 'live'`), honors `preferredPlatform`, shows `"Alternate source"` when `fallback_triggered` is true. | `App.jsx` (`resolveAndPlay`), `AudioPlayer.jsx`, `api.js` | `sp_resolve_track_stream`, `Track_Fallbacks`, `LRUCache` | `?platform=` query param, `fallback_triggered` badge, 5xx recovery guidance. | Play track with dead primary source; verify fallback triggers and `"Alternate source"` shows. |
| 8 | **Source Override Selector & Recovery** | `<select id="preferred-platform">` switches `Auto`/Spotify/YouTube/SoundCloud/Local upload and re-resolves active track; shows `Use Auto source` on forced-source 5xx errors. | `AudioPlayer.jsx`, `App.jsx` (`handleChangePlatform`) | `activeTrack`, `preferredPlatform` | Immediate re-resolution on change; disabled when idle; `Use Auto source` resets to `''`. | Force unavailable source; verify error + `Use Auto source` restores playback. |
| 9 | **Provider Embeds (Spotify, YouTube, SoundCloud)** | Renders official `<iframe>` when `embed_url` exists and `embed_valid !== false`, with required `allow` permissions, accessible `title`, 16:9 YouTube ratio, and YouTube inline hide/show option. | `AudioPlayer.jsx` (`ProviderEmbed`) | `stream.embed_url`, `stream.embed_valid`, `stream.platform` | Required `encrypted-media`/`autoplay` attrs, `embed_valid` gate, 16:9 YouTube aspect. | Play Spotify, YouTube, and SoundCloud tracks; confirm embeds render cleanly. |
| 10 | **Unavailable / Demo Embed Fallback & External Handoff** | Renders `UnavailableEmbed` + `"Open on {platform}"` external link when `embed_valid === false` or no embed URL exists. | `AudioPlayer.jsx` (`UnavailableEmbed`), `ProviderMark.jsx` | `track.is_demo`, `stream.canonical_url` | Never render broken iframes; external `<a target="_blank" rel="noreferrer">` accessible. | Play `is_demo` track; confirm `UnavailableEmbed` shows instead of iframe. |
| 11 | **Expandable Listening Stage** | Toggle (`aria-expanded`, `Escape` closes) enlarges active stage with full track details, provider note, and larger embed view. | `AudioPlayer.jsx` | Active track state | Escape closes expanded/theater stage; preserves active embed instance (see Bug Fix #4). | Expand stage, verify larger view, press Escape to collapse without resetting embed. |
| 12 | **Authenticated Local Upload Audio Playback** | Checks `authToken` for `/api/uploads/:id/stream`, calls `POST /api/uploads/:id/stream-ticket`, mounts `<audio controls preload="metadata" src="...?ticket=...">`. | `AudioPlayer.jsx` (`LocalAudio`), `api.js` (`createStreamTicket`) | `authToken`, `POST /api/uploads/:id/stream-ticket`, `GET /api/uploads/:id/stream` | Never pass `authToken` in `<audio src>`; handle signed-out notice cleanly. | Play upload signed out (notice) and signed in (ticket fetched, `<audio>` plays/seeks). |
| 13 | **Playlist Browser & Detail View** | Lists public/owned/collaborator playlists (`GET /api/playlists` + optional Bearer token) and loads `GET /api/playlists/:id` tracks, type, owner, description. | `PlaylistView.jsx`, `api.js`, `format.js` | `Playlists`, `Playlist_Tracks`, `Playlist_Collaborators` | Refresh action, loading/error/empty states, private-playlist auth forwarding. | Open public, imported, and blend playlists; verify tracks, counts, and play triggers. |
| 14 | **Smart Shuffle (`SmartShuffleHeap`)** | Calls `GET /api/playlists/:id/shuffle?userId=...` and merges ordered results with `known` track metadata (`artists`, `genre_name`). | `PlaylistView.jsx`, `api.js` (`fetchSmartShuffle`) | `SmartShuffleHeap`, `Listening_History` | Metadata merge preserved; no raw `shuffle_weight` jargon; loading/error handling. | Click Smart Shuffle / Reshuffle; confirm order updates and artists/genres remain. |
| 15 | **Playlist Blend Generator (`BlendGraph`)** | `BlendDialog` selects another active user (`GET /api/playlists/users`) + optional title, calls `POST /api/playlists/blend` (`userIds: [userId, targetId], limit: 15`), refreshes playlists. | `BlendDialog.jsx`, `App.jsx`, `api.js` | `authToken`, `currentUserId`, `BlendGraph` | Signed-out gate, empty-friends state, validation (`targetId !== userId`), reload on create. | Sign in, create Blend, verify returned tracks and updated playlist list. |
| 16 | **Account Authentication (Sign In / Register / Sign Out)** | `AuthModal` posts `/api/auth/login` or `/api/auth/register`, stores `{ user, token }` in `localStorage` (`omnistream_auth`), updates header avatar + Sign out. | `AuthModal.jsx`, `App.jsx`, `api.js` | `Users`, HMAC JWT token | Password validation, autocomplete attrs, error alerts, sign-out clears token & refreshes playlists. | Register, sign in, reload (persists), sign out (clears session & private playlists). |
| 17 | **Provider Readiness & PKCE OAuth Connection** | `ImportExportModal` checks `providers/status` & `connections/me`, launches OAuth popup (`window.open`), listens for `omnistream:provider-connected` `postMessage`, supports manual refresh. | `ImportExportModal.jsx`, `api.js` | `Connected_Accounts`, `pkceStore`, `ALLOWED_ORIGINS` | Popup blocker notice, `event.origin === window.location.origin` check, `Not configured` disabled state. | Inspect provider cards logged out/in; verify popup launch & status refresh. |
| 18 | **Resumable Paginated Playlist Import** | Loads provider playlists, previews page (`matched_count`/`unmatched_count`), imports page-by-page (`next_cursor` / `429` `resume_cursor`), reports item outcomes, refreshes library/playlists. | `ImportExportModal.jsx`, `api.js` | `providerSyncService.js`, `trackMatcher.js`, `Import_Jobs` | Preview + `Continue import` pagination, `429` `resume_cursor` handling, `onSynced()`. | Preview playlist, import page, verify `Continue import` on cursor and library reload. |
| 19 | **Approval-Gated Playlist Export** | Selects OmniStream playlist, requires approval checkbox, calls `POST /api/sync/:platform/export-playlist`, displays processed count & unmatched tracks. | `ImportExportModal.jsx`, `api.js` | `authToken`, `playlists`, connected provider | Submit disabled until `exportApproved && authToken && exportPlaylistId`. | Confirm export blocked without checkbox, enabled when checked, shows results. |
| 20 | **Local Audio File Upload** | `UploadModal` validates 25 MB limit, probes `<audio>` `loadedmetadata` duration, requires rights checkbox, uploads raw binary via `POST /api/uploads` with custom headers, refreshes library. | `UploadModal.jsx`, `api.js` (`uploadAudioFile`) | `authToken`, `Local_Uploads`, `mediaStorage.js` | Signed-out gate, 25 MB limit, `URL.revokeObjectURL`, rights checkbox, raw binary headers. | Upload audio file while signed in; verify track appears in library & plays. |
| 21 | **Shared Accessible Modal Dialogs** | `Dialog.jsx` manages Tab/Shift+Tab focus trap, focus restore, Escape, backdrop click, body scroll lock, ARIA roles. | `Dialog.jsx`, `format.js` | `FOCUSABLE` selector | Focus trap/restore, Escape, viewport-fit internal scrolling. | Keyboard Tab loop inside every dialog; Escape closes and restores focus. |
| 22 | **Playback Notes / Provider Honesty** | Explains provider embed boundaries, lists supported sources (`ProviderMark`), and notes external-open fallback. | `App.jsx`, `ProviderMark.jsx` | Static copy | Honest attribution & boundaries visible inside workspace (e.g., Now Playing / Info section). | Verify playback notes remain accessible without cluttering center browse view. |
| 23 | **Keyboard Navigation & Focus Management** | `:focus-visible` outlines, landmark navigation, `focusSearch()`, labeled icon buttons, `aria-live` announcements. | `App.jsx`, `SearchBar.jsx`, `TrackList.jsx`, `AudioPlayer.jsx`, `index.css` | DOM focus APIs | Every interactive control keyboard-operable with clear visible focus. | Full keyboard-only navigation pass across shell, menus, and modals. |
| 24 | **Reduced Motion Support** | `@media (prefers-reduced-motion: reduce)` and `matchMedia` scroll guard disable animations/smooth scroll. | `client/src/index.css`, `App.jsx` | CSS media query | Zero continuous/decorative motion when reduced motion is enabled. | Toggle `prefers-reduced-motion: reduce`; verify calm static transitions. |
| 25 | **Responsive Behavior (`320px–1920px`)** | Adapts columns, controls, dialogs, and narrow player fallback without document overflow. | `client/src/index.css` | CSS Grid / Media Queries | Zero horizontal overflow (`scrollWidth <= innerWidth`), zero player overlap. | Test at 320, 390, 768, 1024, 1440, 1920 px. |
| 26 | **`VITE_API_BASE_URL` API Base Resolution** | Routes all API/stream URLs through `resolveApiUrl` for both local proxy and split Vercel production deployments. | `client/src/api.js`, `vercel.json`, `vite.config.js` | `import.meta.env.VITE_API_BASE_URL` | All fetches and `<audio>` stream URLs use `api.js` / `resolveApiUrl`. | Verify `npm run build` and `resolveApiUrl` behavior. |

---

### 3.2 Approved Frontend Bug Fixes (5 Items)

| # | Bug | Root Cause in Current Code | Stage 2 Fix | Acceptance Test |
|---|---|---|---|---|
| **B1** | **Missing SoundCloud `"Scraped"` Indicator** | `soundcloudAdapter.js` tags unauthenticated scrape results with `metadata_source: 'scrape'`, but `SearchBar.jsx` ignores it. | Render a compact honest `"Scraped"` badge (and tooltip/note) in both `SearchBar.jsx` popover and `SearchResultsView.jsx` whenever `item.metadata_source === 'scrape'`. | Search SoundCloud without SC OAuth creds (or mock `metadata_source: 'scrape'`); confirm `"Scraped"` badge renders clearly. |
| **B2** | **Async `BlendDialog` User Selection** | `BlendDialog.jsx` initializes `useState(friends[0]?.user_id || '')` on mount before `users` finishes fetching, leaving `otherUserId` as `''` until manual change. | Sync `otherUserId` via `useEffect` whenever `friends` or `open` updates so the active selection state always matches the displayed listener card/option. | Open `BlendDialog` when `users` resolves asynchronously; confirm a valid default listener is visibly selected and submits cleanly. |
| **B3** | **`ImportExportModal` Stale State Reset** | `changePlatform()` clears playlists/preview/cursor/result/error, but forgets to clear `importedItems`; closing & reopening retains stale items. | Clear `importedItems` inside `changePlatform()` and `changeMode()`, and reset transient preview/result/error state cleanly when the modal closes. | Import items on Spotify, switch to YouTube (or close/reopen); confirm previous `importedItems` list is cleared. |
| **B4** | **Player Iframe Remounting on Expand/View Changes** | `AudioPlayer.jsx` renders two separate `<ProviderEmbed>` / `<LocalAudio>` trees (`.player-stage` vs `.player-stage-shell`), unmounting and restarting embeds when toggling expand. | Refactor into **one single persistent player host** (`PersistentPlayerHost`) at a fixed React tree level, using CSS layout/positioning rather than conditional React remounting (Section 7.1). | Start a YouTube/Spotify/SoundCloud or `<audio>` track, switch views, toggle Now Playing panel, expand/collapse stage, and resize viewport; confirm playback **never restarts or unmounts**. |
| **B5** | **Unwired Password Visibility Toggle** | `Icons.jsx` defines `EyeIcon({ hidden })`, but `AuthModal.jsx` renders a static `type="password"` input without a toggle button. | Add an accessible show/hide password button using `EyeIcon` (`aria-pressed`, `aria-label="Show password"` / `"Hide password"`) inside `AuthModal.jsx`. | Click/Tab to password toggle in Sign In & Register modes; confirm input switches between `password` and `text` with updated `aria-label`. |

---

### 3.3 Approved New Frontend Features & Redesign Capabilities

| # | Approved New Feature | Target Behaviour & UX | Constraints & Honesty Rules | Files / Components | Acceptance Test |
|---|---|---|---|---|---|
| **N1** | **Spotify-Inspired 3-Zone App Shell** | Persistent `ShellHeader`, collapsible Left `LibrarySidebar`, dynamic Center Stage (`Home`, `Library`, `Search`, `Playlist Detail`), toggleable Right `NowPlayingPanel`, and slim `~80px` Bottom Dock—strictly **dark-only** Signal Room palette. | Preserve `h-dvh` non-overlapping layout; zero backend changes; zero fake chrome. | `App.jsx`, `ShellHeader.jsx`, `LibrarySidebar.jsx`, `NowPlayingPanel.jsx`, `styles/*.css` | Navigate across all views; toggle sidebar & right panel; verify zero document overflow. |
| **N2** | **New `HomeView`** | Dedicated Home screen featuring compact library overview metrics, the Live Provider Starter Examples (*Need 2*, *Get Lucky*), quick playlist cards, and recent library tracks. | Replaces oversized serif masthead; starter cards use identical `_kind: 'live'` `resolveAndPlay` payloads. | `HomeView.jsx`, `App.jsx` | Load app → Home renders immediately; click starter track → plays; click playlist card → opens Playlist Detail. |
| **N3** | **Full `SearchResultsView`** | Pressing `Enter` (without active combobox item) or clicking `"Show all results"` opens a full Center Search screen with provider filter tabs (`All`, `Library`, `Spotify`, `YouTube`, `SoundCloud`), artwork, availability, and `Scraped` badges, while keeping the instant `SearchBar` dropdown. | Uses the exact same `searchCatalog` response (`local_results`, `provider_results`, `provider_status`); no extra API calls needed when opening from current query. | `SearchBar.jsx`, `SearchResultsView.jsx`, `App.jsx` | Search query → view quick popover AND open full Search view; filter by provider tab; play local & live tracks. |
| **N4** | **Upgraded Track Table, Artwork, Filters & Context Menu** | Track rows gain 40×40 `<TrackArtwork>` (safe image load + deterministic monogram/waveform SVG fallback for broken/missing URLs like `cdn.omnistream.local`), hover play button over `#`, client-side filter chips (`All`, `Playable`, `Local Uploads`, `Demo`) + text filter, and accessible `...` `<ContextMenu>` (`Play`, `Play Next`, `Add to Queue`, `Choose source`). | Filters operate purely on loaded `tracks`; `is_demo` badge and `SourceChain` remain clear; `<ContextMenu>` supports Escape, Arrow keys, outside-click. | `TrackList.jsx`, `TrackArtwork.jsx`, `ContextMenu.jsx` | Filter tracks by Demo/Playable; verify fallback artwork renders with zero broken `<img>`; open `...` menu via keyboard and mouse. |
| **N5** | **Full Playlist Detail Page & `Play All`** | Clicking a playlist in `LibrarySidebar` or `HomeView` opens a full Center Playlist Detail view with mosaic cover tile, metadata, `Play All` (loads playlist into Queue & plays track 1), `Smart Shuffle` / `Reshuffle`, and `Export` shortcut (opens `ImportExportModal` pre-selected to that playlist). | Preserves `fetchPlaylistDetail`, `fetchSmartShuffle` + `known` metadata merge, and private-playlist error handling. | `PlaylistView.jsx`, `ImportExportModal.jsx`, `App.jsx` | Open playlist → click `Play All` → track 1 plays & remaining tracks populate `Up Next`; click `Smart Shuffle` → order updates cleanly. |
| **N6** | **Client-Side Playback Queue (`Up Next`)** | Frontend-only queue state (`queue`, `queueIndex`) supporting: **Add to Queue**, **Play Next**, **Remove individual item**, **Clear Queue**, **Previous / Next** navigation in bottom dock, **Play All** from playlists, and an **Up Next** panel in `NowPlayingPanel`. Supports both library tracks (`master_track_id`) and live provider results (`_kind: 'live'`), dispatching every track change through existing `resolveAndPlay()`. | **Zero DB/API changes.** **Honest provider limitation:** Third-party embeds (Spotify, YouTube, SoundCloud) do **not** have fake play/pause/seek bars or fabricated track-end auto-advance; queue navigation is explicitly manual (`Prev`, `Next`, click queued track), communicated clearly in UI copy. | `App.jsx` (or `lib/queue.js`), `NowPlayingPanel.jsx`, `AudioPlayer.jsx`, `ContextMenu.jsx`, `PlaylistView.jsx` | Add library + live tracks to queue; test `Play Next`, `Add to Queue`, `Prev`/`Next`, remove item, `Clear Queue`, and playlist `Play All`. |
| **N7** | **Upgraded Icons & Provider Marks** | Extend `Icons.jsx` (`Home`, `Library`, `Queue`, `SkipBack`, `SkipForward`, `Filter`, `MoreHorizontal`, `PanelRight`, `Expand`, `Trash`, `Plus`, `Sidebar`) and upgrade `ProviderMark.jsx` with clean geometric vector glyphs alongside platform names. | Zero new icon dependencies; consistent `strokeWidth={1.6}` and accessible `aria-hidden` / `visually-hidden` semantics. | `Icons.jsx`, `ProviderMark.jsx` | Verify crisp vector alignment across sidebar, track rows, dock, and search results. |
| **N8** | **Modular CSS Architecture** | Split monolithic 2,321-line `client/src/index.css` into clean, maintainable CSS partials (`styles/tokens.css`, `styles/shell.css`, `styles/components.css`, `styles/player.css`, `styles/dialogs.css`) imported from `index.css`, removing the late global override patch (lines 2203–2321). | Preserve Tailwind v4 `@import "tailwindcss" source(".");`, `@theme` tokens, `:focus-visible`, and `prefers-reduced-motion`. | `client/src/index.css`, `client/src/styles/*.css` | `cd client && npm run build` passes cleanly; zero cascade regressions. |

---

### 3.4 Deferred Future-Enhancements Backlog (Explicitly Out of Stage 2 Scope)

These existing backend capabilities (or optional ideas) are **intentionally excluded** from Stage 2 so the redesign stays focused, predictable, and 1:1 with existing frontend scope:

| Deferred Item | Existing Backend Endpoint / Notes | Future Value |
|---|---|---|
| **My Uploads Manager & Delete** | `GET /api/uploads/mine`, `DELETE /api/uploads/:id` | Allow users to view storage quota usage (`used_bytes / quota_bytes`) and delete uploaded files from the UI. |
| **Save Live Search Results to Library** | `POST /api/catalog/save` | One-click `"Save to Library"` button on Spotify/YouTube/SoundCloud search results. |
| **Ambiguous Match Review Queue UI** | `GET /api/catalog/review-queue` | Review and resolve fuzzy `60–89` score matches queued during playlist imports. |
| **Provider Disconnect & Manual Token Refresh** | `DELETE /api/auth/:platform`, `POST /api/auth/:platform/refresh` | Let users unlink connected OAuth accounts or manually refresh expired tokens inside Sync/Account settings. |
| **Live Source Availability Verification Trigger** | `POST /api/tracks/:id/verify` | Allow track owners/admins to re-verify broken provider links from track row menus. |
| **Optional Light Theme** | N/A (currently `color-scheme: dark` only) | Add a light theme palette toggle if ever needed later (Stage 2 stays dark-only). |

---

## 4. Existing Frontend Inventory & Assessment

- **`client/src/App.jsx` (537 lines):** Currently renders a single scrollable document with an oversized serif masthead (`Library`), 4-stat grid, 2 starter cards, 2-column TrackList + right sticky Playlist/Notes column, footer, and bottom `AudioPlayer` + 4 modals. Needs decomposition into the 3-zone workspace + view state + client-side queue state.
- **`client/src/components/AudioPlayer.jsx` (407 lines):** Solid ticket resolution (`createStreamTicket`), `UnavailableEmbed`, and `aria-live` status, but embeds tall iframes directly in the bottom bar and duplicates `<ProviderEmbed>` / `<LocalAudio>` across compact vs expanded stages (causing iframe remounting).
- **`client/src/components/TrackList.jsx` (237 lines):** Good column alignment and skeleton/empty/error states, but lacks artwork, filters, hover play controls, and contextual queue/source actions.
- **`client/src/components/PlaylistView.jsx` (308 lines):** Cramped inside the narrow 30% sticky right column as an inline accordion; moving playlists to `LibrarySidebar` + full Center detail unlocks proper playlist browsing and `Play All`.
- **`client/src/components/SearchBar.jsx` (256 lines):** Strong keyboard combobox and `provider_status` honesty, but limited to a 10-item transient dropdown and missing `metadata_source === 'scrape'` badge.
- **`client/src/components/AuthModal.jsx`, `BlendDialog.jsx`, `ImportExportModal.jsx`, `UploadModal.jsx`:** Solid `Dialog.jsx` foundation; need the targeted bug fixes (`B2`, `B3`, `B5`) and consistent layout polish without altering API contracts.
- **`client/src/index.css` (2,321 lines):** Well-defined dark tokens (`--color-ink` `#080a0d`, `--color-surface` `#0c1015`, `--color-signal` `#83c4cb`), but monolithic with a 120-line global override block at the end.

---

## 5. Proposed Visual Direction & Design System (Dark-Only Signal Room)

> **Visual Research Note:** Spotify desktop/web 3-column ergonomics were verified via `search_web` (collapsible left *Your Library* sidebar with filters, center content hub, toggleable right *Now Playing / Queue* panel, slim bottom playback dock). Live browser screenshots of `open.spotify.com` and `localhost:5173` could not be captured during Stage 1 because both `browser` subagents hit server-side `503 UNAVAILABLE` for `gemini-4-hydrogen-tiered-high`.

### 5.1 Spatial Layout
```
┌──────────────────────────────────────────────────────────────────────────────┐
│ SHELL HEADER: [SignalMark OmniStream] [Home][Library] [SearchBar]            │
│               [Blend] [Upload] [Import/Export] [Avatar / Sign in]            │
├──────────────────┬───────────────────────────────────┬───────────────────────┤
│ LIBRARY SIDEBAR  │ CENTER CANVAS (overflow-y: auto)  │ RIGHT PANEL (Toggle)  │
│ (260px / 68px)   │                                   │ (340–380px)           │
│ [All|Std|Imp|Bld]│ • HomeView (stats, starters, pls) │ Tab: [Now Playing]    │
│ + Blend / Import │ • TrackList (art, filters, menu)  │  └─ PersistentPlayer  │
│ • Playlist 1     │ • PlaylistView (Play All, Shuffle)│     Host (1 instance!)│
│ • Playlist 2     │ • SearchResultsView (tabs+scrape) │ Tab: [Queue (Up Next)]│
│ • Blend 3        │                                   │  └─ Remove / Clear    │
│                  │                                   │ Collapsible Notes     │
├──────────────────┴───────────────────────────────────┴───────────────────────┤
│ SLIM PERSISTENT BOTTOM DOCK (~80px):                                         │
│ [Art + Title/Artist + Alternate source] │ [Prev | Source <select> | Next]    │
│                                         │ [Open on provider] [Panel/Queue]   │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 5.2 Dark-Only Signal Room Palette (`@theme`)
- **Surfaces:** `--color-ink` `#080a0d` (outer shell), `--color-ink-deep` `#05070a` (inputs, embed frame, dock well), `--color-surface` `#0e1217` (panels), `--color-raised` `#151b22` (cards, hover rows), `--color-hover` `#1c242e`.
- **Borders:** `--color-line` `#222932`, `--color-line-strong` `#343e4a`.
- **Typography:** `--color-paper` `#f0eee8` (primary), `--color-secondary` `#bac2ca`, `--color-muted` `#8b95a1`. `--font-display` (`Iowan Old Style` / serif) reserved for major view/playlist/dialog titles; `--font-sans` for dense lists, controls, and nav; `--font-mono` (`tabular-nums`) for track numbers, durations, and counts.
- **Semantic Accents:** `--color-signal` `#83c4cb` (active rail, focus ring, primary relay), `--color-coral` `#c77a6c` (subtle highlight), `--color-demo` `#c59b61` (Demo pill, Alternate source, warnings), `--color-ok` `#7bb58f` (Connected/Success), `--color-danger` `#d27e87` (Errors).
- **Spacing & Radii:** `4px` base scale; `4px` (badges/thumbs), `6px` (rows/small buttons), `8px` (panels/inputs/dialogs), `999px` (play buttons/chips/avatars). Zero neon glows, gradient blobs, glassmorphism, or emoji icons.

---

## 6. Component-Level Redesign Mapping & Single Persistent Player Architecture

### 6.1 Critical Requirement: Single Persistent Player Architecture
To guarantee that **only one active provider `<iframe>` or `<audio>` element exists in the DOM** and **never unmounts or reloads** across view switches, panel open/close, expand/collapse theater mode, or desktop/tablet/mobile transitions:

1. **Single React Mount Point (`PersistentPlayerHost`):**
   - Rendered **once** inside `App.jsx` (or inside a stable top-level shell container) with a stable React key based **only on playback identity** (e.g., `${trackKey}:${stream?.platform}:${stream?.embed_url || stream?.stream_uri}`), **never** keyed by `activeView`, `rightPanelOpen`, `expanded`, or viewport breakpoint.
   - Inside `PersistentPlayerHost` lives the single `<ProviderEmbed>` (`<iframe>`) or `<LocalAudio>` (`<audio>`), plus `<UnavailableEmbed>` when `embed_valid === false`.
2. **CSS Slot / Surface Positioning (Never Conditional Unmount):**
   - Do **not** render `<PersistentPlayerHost>` inside conditional `{rightPanelOpen && ...}` or `{isMobile ? <Sheet><Host/></Sheet> : <Side><Host/></Side>}` branches—changing parent branches unmounts the `<iframe>`.
   - Instead, place `PersistentPlayerHost` in **one fixed shell parent** (`.player-host-layer`) and control its presentation purely via CSS data-attributes/classes on the shell:
     - **Desktop Docked (`rightPanelOpen && !stageExpanded`):** Positioned cleanly inside the Right `NowPlayingPanel`'s media stage slot (e.g., CSS Grid / absolute-or-grid slot matching the Right Panel media header, or rendering `NowPlayingPanel`'s metadata/queue *around* the CSS-positioned host slot without reparenting the DOM node).
     - **Desktop/Mobile Theater Expanded (`stageExpanded`):** Expands via CSS overlay/modal dimensions (16:9 YouTube up to `60rem`, Spotify `352px`, SoundCloud `200px`) **on the exact same DOM node**.
     - **Collapsed / Hidden (`!rightPanelOpen && !stageExpanded`):** Keep the DOM node mounted! Use **`visibility: hidden; pointer-events: none; position: fixed; width: 1px; height: 1px; overflow: hidden; opacity: 0;`** (or `clip-path: inset(50%)`—**avoid `display: none`**, because browsers can suspend/reset media/iframes under `display: none`). *(Stage 2 will verify playback continuity in browser across YouTube, Spotify, SoundCloud, and `<audio>` when hidden/shown, expanded/collapsed, and resized.)*
3. **Slim Bottom Dock (`AudioPlayer.jsx`):**
   - Stays a consistent `~80px` bar at the bottom with: Track Artwork/Glyph + Title + Artist + `Alternate source` pill | `Prev` button + `Source` `<select>` + `Next` button + `Open on {provider}` link | `Now Playing` toggle, `Queue` toggle, and `Expand` toggle.
   - **Honest Controls:** No fake play/pause/scrub bar for third-party iframes; `Prev` / `Next` step through the client-side queue via `resolveAndPlay()`.

### 6.2 Client-Side Queue Design (`client/src/lib/queue.js` + `App.jsx`)
- **State:** `queue` (array of queue entries `{ uid, track }` where `track` is either a library track with `master_track_id` or a live track with `_kind: 'live'`), `queueIndex` (index of active track, `-1` if played standalone without queue).
- **Actions:**
  - `playTrackNow(track)`: Resolves via `resolveAndPlay(track)` (if not already in queue, plays immediately without destroying existing upcoming items, or inserts at current position).
  - `playAll(tracks)`: Replaces queue with playlist's current track array (honoring Smart Shuffle order if shuffled!) and calls `resolveAndPlay(tracks[0])` (`queueIndex = 0`).
  - `playNext(track)`: Inserts `track` immediately after `queueIndex` (or at `0` if idle).
  - `addToQueue(track)`: Appends `track` to `queue` (and optionally auto-starts if nothing is playing? Better: appends to Up Next and shows brief subtle status/badge, or plays if idle—keep predictable).
  - `removeFromQueue(uid)` & `clearQueue()`: Removes single entry (adjusting `queueIndex` cleanly without stopping active track unless desired) or clears upcoming/all queue entries.
  - `playPrevious()` / `playNextInQueue()`: Steps `queueIndex - 1` / `queueIndex + 1` and invokes `resolveAndPlay(queue[nextIndex].track)`.
- **Playback Continuity & Honesty:** Queue UI explicitly notes: *"Provider players control their own playback. Use Next / Previous or select a track in Up Next to advance."*

### 6.3 Component Mapping Summary

| File | Role in Stage 2 | Key Responsibilities |
|---|---|---|
| `client/src/App.jsx` | Shell Orchestrator | Holds `activeView`, `selectedPlaylistId`, `rightPanelMode` (`'now-playing' | 'queue' | 'closed'`), `stageExpanded`, `sidebarCollapsed`, `queue` state, `auth`, `tracks`, `playlists`, `users`, `resolveAndPlay`, and the single `<PersistentPlayerHost>`. |
| `client/src/lib/queue.js` *(new)* | Pure Queue Helpers | Immutable queue operations (`enqueueNext`, `enqueueLast`, `replaceQueue`, `removeQueueItem`, `clearUpcoming`) easily unit-testable. |
| `client/src/components/ShellHeader.jsx` *(new)* | Top Bar | Brand (`Home`), `Home`/`Library` view tabs, `SearchBar`, `Blend`/`Upload`/`Import-Export` buttons, Account pill. |
| `client/src/components/LibrarySidebar.jsx` *(new)* | Left Sidebar | Collapsible `260px`/`68px` rail, playlist type filter chips, `+ Blend` & `Import` actions, playlist selector list. |
| `client/src/components/HomeView.jsx` *(new)* | Center Home | Compact library stats, `STARTER_TRACKS` (*Need 2*, *Get Lucky*), quick playlist cards, recent library tracks. |
| `client/src/components/TrackList.jsx` | Center Library Table | `<TrackArtwork>`, hover play `#` swap, filter chips (`All`, `Playable`, `Local Uploads`, `Demo`), search-within-library input, `SourceChain`, `<ContextMenu>`. |
| `client/src/components/PlaylistView.jsx` | Center Playlist Detail | Mosaic header, `Play All`, `Smart Shuffle` / `Reshuffle` (`known` merge), `Export` shortcut, track table with queue context menu. |
| `client/src/components/SearchBar.jsx` + `SearchResultsView.jsx` *(new)* | Search Popover & Center View | Preserves 400 ms `AbortController` combobox; Enter/"Show all" opens full `SearchResultsView` with provider tabs & restored `Scraped` badge (`B1`). |
| `client/src/components/PersistentPlayerHost.jsx` *(new)* | Single Player Instance | Renders the **one** `<ProviderEmbed>` / `<LocalAudio>` / `<UnavailableEmbed>` in the DOM; CSS classes handle docked, expanded, mobile sheet, and hidden states without unmounting (`B4`). |
| `client/src/components/NowPlayingPanel.jsx` *(new)* | Right Panel & Queue | Switches between **Now Playing** (track metadata, source status, host slot, collapsible Playback Notes) and **Up Next Queue** (active track, upcoming list, remove, clear). |
| `client/src/components/AudioPlayer.jsx` | Slim Bottom Dock | `~80px` bar: art/title/artist/`Alternate source`, `Prev`/`Next`, `Source` `<select>`, `Use Auto source` recovery, `Open` external link, panel/stage toggles. |
| `client/src/components/AuthModal.jsx`, `BlendDialog.jsx`, `ImportExportModal.jsx`, `UploadModal.jsx` | Polished Modals | Keep `Dialog.jsx`; apply bug fixes `B2`, `B3`, `B5` and clean layout polish. |
| `client/src/components/ui/TrackArtwork.jsx`, `ContextMenu.jsx`, `Icons.jsx`, `ProviderMark.jsx` | Shared UI Primitives | Deterministic artwork fallback tile, accessible keyboard menu, extended stroke icons, upgraded geometric provider marks. |

---

## 7. Responsive Design Strategy (Preserving the Single Player Instance)

| Breakpoint | Shell Layout | Left Sidebar | Center Canvas | Right Panel & Single Player Host | Bottom Dock |
|---|---|---|---|---|---|
| **Desktop (`>= 1024px`)** | 3-column CSS Grid (`260px`/`68px` \| `1fr` \| `360px` when open) + slim bottom dock | Expanded `260px` (collapsible to `68px` icon rail) | Independently scrollable; full track columns | `PersistentPlayerHost` visually sits in Right Panel's top media slot; `stageExpanded` CSS enlarges host into centered theater overlay without reparenting | Slim `~80px` 3-zone dock |
| **Tablet (`768px – 1023px`)** | 2-column (`68px` rail \| `1fr`) + overlay drawers + bottom dock | `68px` rail by default; expandable overlay drawer | Hides `Genre` column (`<=1024px`) | Right Panel opens as slide-over sheet (`position: fixed`); `PersistentPlayerHost` aligns to sheet slot via CSS without unmounting | Compact `~76px` bar |
| **Mobile (`< 768px`, down to `320px`)** | Single column + bottom mobile nav (`Home` / `Search` / `Library`) + mini-player dock | Accessible via mobile `Library` tab (no cramped side drawer) | Simplified 2-line track rows + `...` menu + play | Tapping mini-player/Expand opens full-screen Now Playing & Queue sheet via CSS; `<360px` inline video note fallback inside narrow slots | Compact `~64px` mini-player above mobile nav (`safe-area-inset-bottom`) |

- **Accessibility & Touch:** Minimum `40px` touch targets on mobile, `:focus-visible` cyan ring, full keyboard navigation in `SearchBar` & `ContextMenu`, `Escape` closes sheets/menus/dialogs, `prefers-reduced-motion: reduce` disables motion.

---

## 8. Technical Risks & Preservation Guardrails

1. **Iframe Remounting Across Layout Changes (Critical):** Moving React elements between JSX parents or toggling `display: none` can reload or suspend iframes. **Mitigation:** Keep `<PersistentPlayerHost>` at a single fixed position in `App.jsx` and position/hide it with CSS Grid/fixed coordinates and `visibility: hidden` (not React unmounting or `display: none`). Test playback continuity across view switches, panel toggles, expand/collapse, and viewport resizes.
2. **Mixed Queue Item Types (`master_track_id` vs `_kind: 'live'`):** Queue must retain full track objects and dispatch through `resolveAndPlay()` so library tracks hit `/api/tracks/:id/stream` (with fallback & stream tickets) while live tracks play directly.
3. **Provider Honesty:** Never fake play/pause/progress bars or automatic end-of-track transitions for Spotify/YouTube/SoundCloud iframes. Keep `allow` permissions, `embed_valid` gating, and `"Open on {platform}"` handoff intact.
4. **Local Upload Stream Tickets:** Preserve `POST /api/uploads/:id/stream-ticket` flow in `PersistentPlayerHost` / `AudioPlayer` — never place `authToken` in `<audio src>`.
5. **Smart Shuffle Metadata Merge:** Preserve `known` track map merge in `PlaylistView.jsx` because `/api/playlists/:id/shuffle` omits `artists` and `genre_name`.
6. **OAuth `postMessage` & PKCE:** Keep `window.open` directly in click handler and origin validation (`event.origin === window.location.origin`) in `ImportExportModal.jsx`.
7. **Auth-Aware Private Playlists:** Reload `playlists` on login/logout and clear `selectedPlaylistId` if a previously open private playlist returns `403`.
8. **CSS Refactor Regressions:** Split `index.css` systematically into modular partials while preserving `@theme` tokens, `:focus-visible`, and `prefers-reduced-motion`.

---

## 9. Phased Stage 2 Implementation Plan

| Phase | Scope | Key Files | Dependencies | Verification |
|---|---|---|---|---|
| **1** | Dark-only Signal Room tokens, modular `styles/*.css`, `Icons.jsx`, `ProviderMark.jsx`, `TrackArtwork.jsx`, `ContextMenu.jsx`, `lib/queue.js` | `index.css`, `styles/*`, `ui/*`, `lib/queue.js` | None | `npm run build`; unit-test `lib/queue.js` helpers |
| **2** | 3-zone Shell (`App.jsx`, `ShellHeader.jsx`, `LibrarySidebar.jsx`) | `App.jsx`, `ShellHeader.jsx`, `LibrarySidebar.jsx` | Phase 1 | Shell navigation, sidebar collapse, zero overflow |
| **3** | `HomeView.jsx` (stats, `STARTER_TRACKS`, playlist cards, recent tracks) | `HomeView.jsx`, `App.jsx` | Phase 2 | Starter tracks play; playlist cards open detail |
| **4** | `TrackList.jsx` upgrade (artwork, hover play, client filters, queue context menu) | `TrackList.jsx` | Phase 1, 2 | Filters, fallback art, keyboard menu, play & queue actions |
| **5** | Full `PlaylistView.jsx` detail + `Play All` + `Smart Shuffle` + `Export` shortcut | `PlaylistView.jsx`, `ImportExportModal.jsx` | Phase 2, 4 | `Play All` queues playlist; `Smart Shuffle` preserves artists/genres |
| **6** | `SearchBar.jsx` + `SearchResultsView.jsx` + `B1` (`Scraped` badge) | `SearchBar.jsx`, `SearchResultsView.jsx` | Phase 2, 4 | Keyboard combobox, AbortController, provider filter tabs, `Scraped` label |
| **7** | `PersistentPlayerHost.jsx` + `NowPlayingPanel.jsx` + Slim `AudioPlayer.jsx` dock + `B4` fix + Queue UI | `PersistentPlayerHost.jsx`, `NowPlayingPanel.jsx`, `AudioPlayer.jsx`, `App.jsx` | Phase 1, 2 | **Playback continuity test** (iframe/audio never resets across views/panels/expand/resize) + all Queue actions + fallback & stream-ticket tests |
| **8** | Modal bug fixes (`B2` Blend, `B3` ImportExport, `B5` Auth password eye) & `UploadModal` polish | `AuthModal.jsx`, `BlendDialog.jsx`, `ImportExportModal.jsx`, `UploadModal.jsx` | Phase 1 | Test all 4 modals, validation, Escape, focus trap/restore |
| **9** | Responsive Tablet & Mobile sheets/bottom nav + Accessibility & Reduced Motion pass | `styles/*.css`, shell & panel components | Phases 2–8 | Test `320, 390, 768, 1024, 1440, 1920 px`; zero horizontal overflow; `>=40px` touch targets |
| **10** | Full regression, `npm run build`, console/network & live playback audit | All `client/src/**` | Phases 1–9 | Full acceptance checklist (Section 10) |

---

## 10. Separate Acceptance Criteria & Testing Strategy

### 10.1 Preserved Functionality Acceptance Criteria (All 26 Existing Features)
- Every existing feature (1–26 in Section 3.1) performs its exact backend call, error/empty/loading state, fallback routing (`Alternate source`), source selector (`Use Auto source`), stream-ticket `<audio>` playback, OAuth/sync flow, `BlendGraph`, `SmartShuffleHeap`, and `UploadModal` behavior without regression.

### 10.2 Bug Fix Acceptance Criteria (`B1`–`B5`)
- **B1:** SoundCloud results with `metadata_source === 'scrape'` display a visible `"Scraped"` badge in both `SearchBar` and `SearchResultsView`.
- **B2:** `BlendDialog` defaults to a valid selectable friend as soon as `users` resolves asynchronously.
- **B3:** `ImportExportModal` clears `importedItems` on platform/mode switch and resets transient state on close.
- **B4:** Active `<iframe>` / `<audio>` DOM element maintains playback continuity across view changes, panel toggles, stage expand/collapse, and viewport resizes (verified by inspecting DOM element identity / `iframe` reload absence + runtime behavior).
- **B5:** `AuthModal` password toggle switches `type="password"` ↔ `type="text"` with accurate `aria-label` / `aria-pressed`.

### 10.3 Approved New Feature Acceptance Criteria (`N1`–`N8`)
- **Queue (`N6`):** `Add to Queue`, `Play Next`, `Remove`, `Clear Queue`, `Prev`/`Next`, `Play All` (including Smart-Shuffled playlist order), and `Up Next` list all work for both library tracks and live search/starter tracks via `resolveAndPlay()`. No fake third-party play/pause/seek or end-detection controls exist.
- **Views & Components (`N1`–`N5`, `N7`–`N8`):** 3-zone desktop shell, Home view, Full Search view, Playlist detail page, Track filters, artwork fallbacks, and `<ContextMenu>` all work cleanly across `320px–1920px` in dark-only Signal Room styling with zero console errors and a clean `cd client && npm run build`.

### 10.4 Testing Strategy
- **Automated:** `cd client && npm run build`; `npm run test:dsa` (4/4); pure JS tests for `client/src/lib/queue.js`; `npm test` (once root `npm install` is approved/run).
- **Runtime & Visual Continuity Audit:** Run full stack (or Vite + mocked/live backend), verify DOM single-instance player identity & playback continuity across all transitions, exercise all 26 preserved features + 5 bug fixes + 8 new capabilities across `320`, `390`, `768`, `1024`, `1440`, and `1920` px, check keyboard-only navigation, `prefers-reduced-motion`, and zero browser console errors.

---

## 11. Items Requiring Human Awareness / Pre-Stage-2 Notes

1. **Stage 1 Unverified Live Items:** Live browser inspection failed (`503 UNAVAILABLE` on `gemini-4-hydrogen-tiered-high` for browser subagents); root `node_modules/` is absent, MySQL is not verified locally, and `.env` has no provider OAuth credentials.
2. **Stage 2 Dependencies:** No new npm packages are required for the redesign (`Icons.jsx` will be extended in-house, CSS stays pure CSS + Tailwind 4). Running backend tests (`npm test`) in Stage 2 verification will require `npm install` at root if you want the mocked-pool backend suite executed alongside `cd client && npm run build`.
