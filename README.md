# OmniStream — Unified Cross-Platform Audio Aggregator

OmniStream is a relational cross-platform audio aggregator built for **Database Systems (MySQL)** and **Data Structures & Algorithms (DSA)**. It models each conceptual recording once (`Master_Tracks`) and maps it to multiple playable endpoints (`Platform_Sources` across Spotify, YouTube, SoundCloud, and Local Uploads) with automatic fallback routing (`Track_Fallbacks`).

---

## Tech Stack
- **Database:** MySQL 8.0+ (17-table 3NF schema, raw parameterized SQL via `mysql2`, triggers, stored procedures, `COMMIT`/`ROLLBACK` transactions)
- **DSA Engine:** Pure from-scratch JavaScript modules in `src/dsa/` (`TrieSearch`, `LRUCache`, `BlendGraph`, `SmartShuffleHeap`)
- **Backend:** Node.js 20+ + Express (`src/backend/`)
- **Frontend:** React + Vite + Tailwind CSS (`client/`)

---

## Quick Start

### 1. Database Setup (MySQL 8.0+)
Run the SQL scripts in order via MySQL Workbench or CLI:
```sql
SOURCE db/01_schema.sql;
SOURCE db/02_triggers_procedures.sql;
SOURCE db/03_seed.sql;
```

### 2. Environment Configuration
Copy `.env.example` to `.env` and fill in your local MySQL credentials and secrets:
```bash
cp .env.example .env
```
Key variables:
- `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME=omnistream`
- `DB_SSL=true` — enable TLS for managed MySQL; `DB_SSL_CA=/path/to/ca.pem` verifies against the provider's CA bundle (recommended for AWS RDS, Aiven, etc.). `DB_SSL_REJECT_UNAUTHORIZED=false` exists only for local/self-signed development.
- `AUTH_SECRET` — HMAC-SHA256 signing secret for user/OAuth state tokens
- `TOKEN_ENCRYPTION_KEY` — Secret used to derive the AES-256-GCM key for encrypting OAuth tokens in `Connected_Accounts`
- `VITE_TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, and `TURNSTILE_ALLOWED_HOSTNAMES` — Cloudflare Turnstile site/secret pair and exact comma-separated frontend hostnames
- `STORAGE_BACKEND=local|s3` — `s3` requires `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, plus `S3_REGION` (default `us-east-1`) and optional `S3_ENDPOINT` for S3-compatible services (Cloudflare R2, MinIO, Backblaze B2, etc.)

### 3. Provider OAuth Credentials (Optional — Phase 5)
Leave `SPOTIFY_*`, `YOUTUBE_*`, or `SOUNDCLOUD_*` empty to keep those providers explicitly disabled (`503 NOT_CONFIGURED`). To enable a provider:
1. **Spotify:** Create an app in the Spotify Developer Dashboard, set redirect URI to `http://localhost:3001/api/auth/Spotify/callback`, and set `SPOTIFY_CLIENT_ID` & `SPOTIFY_CLIENT_SECRET`.
2. **YouTube (Google):** Enable YouTube Data API v3 in Google Cloud Console, create OAuth 2.0 Web credentials with redirect URI `http://localhost:3001/api/auth/YouTube/callback`, and set `YOUTUBE_CLIENT_ID` & `YOUTUBE_CLIENT_SECRET`.
3. **SoundCloud:** Register an app in SoundCloud Developer Portal with redirect URI `http://localhost:3001/api/auth/SoundCloud/callback`, and set `SOUNDCLOUD_CLIENT_ID` & `SOUNDCLOUD_CLIENT_SECRET`. Without credentials, SoundCloud catalog search falls back to scraping public SoundCloud pages (no auth needed); results are tagged `metadata_source: "scrape"` in the API and labeled "·scraped" in the UI. Scraping is unofficial and can break when SoundCloud changes its markup — set `SOUNDCLOUD_SCRAPE_ENABLED=false` to disable it.

### 4. Run Backend, Frontend & Tests
```bash
# Install dependencies
npm install
cd client && npm install && cd ..

# Run all DSA + Backend + Provider tests (23 tests)
npm test

# Apply forward-only production migrations
npm run db:migrate

# Reset and reseed local MySQL database (runs db/01..05 SQL scripts)
npm run db:reseed

# Start Backend API (port 3001)
npm start

# Start Frontend Dev Server (port 5173, in a second terminal)
cd client && npm run dev
```

---

## DSA Complexity Reference (`src/dsa/`)

| Module | Data Structure / Algorithm | Time Complexity | Space Complexity |
| :--- | :--- | :--- | :--- |
| `TrieSearch` | Trie + branch-pruned Levenshtein DP | `insert`: $O(L)$, `searchPrefix`: $O(L + K \log K)$, `fuzzySearch`: pruned $O(M \cdot Q)$ | $O(\text{total chars})$ |
| `LRUCache` | Doubly Linked List + Hash Map | `get`: $O(1)$ avg, `put`: $O(1)$ avg, `delete`: $O(1)$ avg | $O(\text{capacity})$ |
| `BlendGraph` | Bipartite Adjacency List + 2-hop BFS | `build`: $O(V + E)$, `findBlend`: $O(V + E + K \log K)$ | $O(V + E)$ |
| `SmartShuffleHeap` | Binary Min-Heap + FIFO tie-breaker | `push`: $O(\log N)$, `pop`: $O(\log N)$, `peek`: $O(1)$ | $O(N)$ |

---

## Current Project Progress
- **Phase 1 (Complete):** 17-table 3NF MySQL schema, triggers, stored procedures, and 50-track seed dataset.
- **Phase 2 (Complete):** Pure DSA modules (`TrieSearch`, `LRUCache`, `BlendGraph`, `SmartShuffleHeap`) + unit tests.
- **Phase 3 (Complete):** Express REST API (`/api/tracks`, `/api/search`, `/api/playlists`, `/api/sync`, `/api/auth`) + mocked-pool API tests.
- **Phase 4 (Complete):** React + Vite + Tailwind UI (`SearchBar`, `TrackList`, `PlaylistView`, `AudioPlayer` with Fallback badge, `ImportExportModal`, `BlendDialog`).
- **Phase 5 (Complete):** Provider readiness & integration contract — real OAuth code exchange/refresh/disconnect adapters (`Spotify`, `YouTube`, `SoundCloud`), `503 NOT_CONFIGURED` when credentials are absent, AES-256-GCM token encryption (`tokenCrypto.js`), common `normalizeProviderTrack` shape, and rate-limit/timeout handling.
- **Phase 6 (Complete):** Live provider search (`GET /api/catalog/search`) — parallel Spotify, YouTube (`search.list` + `videos.list`), and SoundCloud (`access=playable`) adapters with 60s ephemeral `LRUCache`, partial-outage resilience, and debounced UI labels (`Local` vs live provider).
- **Phase 7 (Complete):** Correct embeds, playback & availability — official SoundCloud widget, YouTube/Spotify ID validation (`embed_valid`), `POST /api/tracks/:id/verify` live availability updates, and 85% minimum fallback confidence enforcement.
- **Phase 8 (Complete):** Real OAuth & library import — PKCE (`S256`) scoped OAuth, server-side playlist listing, matched/unmatched preview, resumable paginated import (`next_cursor`/`resume_cursor` on `429`), and approval-gated export.
- **Phase 9 (Complete):** Catalog population, matching & seed replacement — `Master_Tracks.is_demo` flag + UI `"Demo"` badge, `Source_Provenance` & `Match_Review_Queue` tables, `trackMatcher` (ISRC + normalized title/artist/duration), curated CC0 seed (`db/05_curated_cc_seed.sql`), and `npm run db:reseed`.
- **Phase 10 (Complete):** Local upload & owned audio — `Local_Uploads` table (`db/06_local_uploads.sql`), UUID storage outside public tree (`MEDIA_STORAGE_DIR`), rights confirmation & quota enforcement, owner-only HTTP `Range` streaming (`/api/uploads/:id/stream`), and `UploadModal`.
- **Phase 11 (Complete):** Identity, data integrity & operational safety — `Import_Jobs` & `Audit_Logs` (`db/07_jobs_idempotency_audit.sql`), `withTokenRefreshLock`, `withRetryBackoff`, `Idempotency-Key` replay protection, private playlist & source ownership enforcement, and real `AuthModal` session login.
- **Phase 12 (Complete):** Production deployment preparation — `ALLOWED_ORIGINS` CORS allow-list, security headers, API rate limiter (`429`), `/api/health` & `/api/health/live`, `DB_SSL`, `client/vercel.json` + `VITE_API_BASE_URL`, `Dockerfile`, `npm run db:migrate`, and [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

See [status.md](status.md) for full phase-by-phase verification details.
