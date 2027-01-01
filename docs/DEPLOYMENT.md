# OmniStream Production Deployment Guide (Pre-Vercel Checklist)

## 1. Split Architecture
- **Frontend (`client/`):** Deploy as a static Vite SPA on **Vercel** (`client/vercel.json`). Set `VITE_API_BASE_URL=https://api.yourdomain.com` at build time so every API call — including raw audio uploads — targets the deployed backend.
- **Backend (`src/backend/`):** Deploy as a persistent Node.js container (`Dockerfile`) on Railway, Render, Fly.io, or Cloud Run. Do **not** run local file uploads on ephemeral serverless functions (`VERCEL=1` with `STORAGE_BACKEND=local` is explicitly blocked at runtime).
- **Database:** Managed MySQL 8.0+ (e.g., AWS RDS, Aiven, Railway MySQL, TiDB Cloud).
- **Media Storage:** S3-compatible object storage (`STORAGE_BACKEND=s3`) for `Local_Uploads` — AWS S3 or any S3-compatible service (Cloudflare R2, Backblaze B2, MinIO, etc.).

---

## 2. Managed MySQL Setup & TLS

1. Create a managed MySQL 8.0+ instance and a **least-privilege** application user — grant only what the schema needs, e.g.:
   ```sql
   CREATE USER 'omnistream_app'@'%' IDENTIFIED BY '<strong-password>';
   GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, INDEX, REFERENCES
     ON omnistream.* TO 'omnistream_app'@'%';
   -- Avoid GRANT ALL / SUPERUSER; the app never needs FILE, SHUTDOWN, or GRANT OPTION.
   ```
2. Point the backend at the provider endpoint:
   ```
   DB_HOST=your-db-host.example.com
   DB_PORT=3306            # use the provider's TLS port if different
   DB_USER=omnistream_app
   DB_PASSWORD=<from-your-secret-manager>
   DB_NAME=omnistream
   DB_SSL=true
   ```
3. **TLS verification (required for managed endpoints):**
   - `DB_SSL=true` enables TLS with full certificate verification (`rejectUnauthorized: true`).
   - For providers that present a private CA (AWS RDS, Aiven, some managed hosts), download the provider's CA bundle and set `DB_SSL_CA=/etc/ssl/certs/<provider>-ca.pem` in the container (mount it via your platform's secret/volume mechanism). The app reads the file at connection time.
   - `DB_SSL_REJECT_UNAUTHORIZED=false` disables verification — **development/self-signed only, never production**.
4. The same config builder (`buildConnectionOptions` in `src/backend/config/db.js`) is shared by the API pool, `npm run db:migrate`, and `npm run db:reseed`, so TLS settings apply everywhere.
5. Diagnostics: `GET /api/health` reports `db: connected` + `db_ssl` and fails with `503` when the DB is unreachable; startup logs print host/port/database/MySQL version/TLS mode — never credentials. Verify connectivity after deploy:
   ```bash
   curl https://api.yourdomain.com/api/health
   ```

## 3. S3-Compatible Media Storage

1. Create a private bucket (block all public access) dedicated to uploads.
2. Create an IAM user / API token scoped to **that bucket only** with least privilege:
   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:ListBucket"],
         "Resource": [
           "arn:aws:s3:::YOUR_BUCKET",
           "arn:aws:s3:::YOUR_BUCKET/*"
         ]
       }
     ]
   }
   ```
   `ListBucket` is required for orphan cleanup (`cleanupOrphanFiles`); object-level actions cover upload/stat/range-stream/delete. No `s3:*` wildcards, no other buckets.
3. Configure the backend:
   ```
   STORAGE_BACKEND=s3
   S3_BUCKET=your-bucket
   S3_REGION=us-east-1            # or 'auto' for Cloudflare R2
   S3_ENDPOINT=                  # leave empty for AWS S3 (virtual-hosted style);
                                 # set e.g. https://<account>.r2.cloudflarestorage.com for R2/MinIO/B2
   S3_ACCESS_KEY_ID=<from-secret-manager>
   S3_SECRET_ACCESS_KEY=<from-secret-manager>
   ```
   Requests are SigV4-signed server-side; credentials never reach the browser. Audio stays private — playback uses `POST /api/uploads/:id/stream-ticket` (60s, upload-scoped) or an `Authorization` header; session tokens are never accepted in URLs.
4. Orphan cleanup runs via `cleanupOrphanFiles(knownKeys)` — on S3 it lists bucket objects (`ListObjectsV2`) and deletes keys not referenced by `Local_Uploads`.

## 4. Environment Secrets & CORS
1. Rotate `AUTH_SECRET` and `TOKEN_ENCRYPTION_KEY` (32+ random bytes each). Never reuse development secrets or commit `.env`.
2. Set `ALLOWED_ORIGINS` to your exact HTTPS frontend domain(s), e.g. `https://omnistream.vercel.app`.
3. Configure `RATE_LIMIT_MAX=120` (per-IP requests/minute) and monitor `/api/health` (DB connectivity) + `/api/health/live` (container liveness). The built-in limiter is process-local; use shared gateway/ingress limits as well when running multiple backend instances.
4. Configure Cloudflare Turnstile with the site key from the same widget as the backend secret:
   - Set `VITE_TURNSTILE_SITE_KEY` in the frontend build environment and `TURNSTILE_SECRET_KEY` on the backend.
   - Set `TURNSTILE_ALLOWED_HOSTNAMES` to the exact hostnames returned by Turnstile Siteverify, comma-separated without schemes, ports, or paths (for example `omni-stream.live,www.omni-stream.live`).
   - Add every hostname serving the app to the Turnstile widget's allowed hostnames. A successful widget challenge can still be rejected if Siteverify returns a hostname that is missing from the backend allowlist.
5. Set `MUSICBRAINZ_CONTACT` on the backend to a contact email or URL. Without it, MusicBrainz genre lookup is intentionally disabled.
6. Configure OTP email delivery on the **backend service**. On Render Free, use Resend's HTTPS API: [Render blocks outbound SMTP on ports 465/587 for free web services](https://render.com/docs/outbound-connections), while HTTPS works. Set these Render environment variables:
   ```
   RESEND_API_KEY=<Resend API key>
   RESEND_FROM=OmniStream <no-reply@your-verified-domain.example>
   ```
   The sending domain must be verified in Resend, and `RESEND_FROM` must use that domain. See Resend's [send email API](https://resend.com/docs/api-reference/emails/send-email). Keep the API key only in Render's environment settings; do not put it in Vercel, source control, or frontend `VITE_` variables. In Render, open the backend Web Service's **Environment** settings, add/update these variables, save, then redeploy/restart the service so the running process receives them. When either `RESEND_API_KEY` or `RESEND_FROM` is set, the app uses Resend's HTTPS API.
   - Existing Resend SMTP settings are also recognized: if `SMTP_HOST=smtp.resend.com` and `SMTP_USER=resend`, the app uses `SMTP_PASS` as the Resend API key and `SMTP_FROM` as the sender for the HTTPS request. This lets a Render Free deployment keep its current variable names while avoiding blocked SMTP ports; redeploy the backend code containing this behavior.
   - On a paid Render service, SMTP is also supported as a fallback if no Resend API variables are set:
     ```
     SMTP_HOST=smtp.resend.com
     SMTP_PORT=465
     SMTP_SECURE=true
     SMTP_USER=resend
     SMTP_PASS=<Resend API key>
     SMTP_FROM=OmniStream <no-reply@your-verified-domain.example>
     ```
     Port 465 uses implicit TLS (`SMTP_SECURE=true`); port 587 uses STARTTLS (`SMTP_SECURE=false`). Port 25 is blocked on Render.
   - If registration shows **“Verification email could not be sent”**, Turnstile has already passed in this request; inspect the Render backend logs for `[mail-delivery-error]`. The log reports a safe provider error/response code or names of missing variables, but never the API key, email address, or message.
   - Password-reset delivery is awaited before the generic confirmation is returned. If Resend rejects delivery, inspect Render backend logs for `[mail-delivery-error]` and `[password-reset-email-failed]`; both log only safe error codes, never recipient addresses, reset links, or tokens.
   - For Resend API authentication or sender rejections, verify the API key is active, the domain is verified, and the `RESEND_FROM` address is authorized. For SMTP connection/timeout codes, check the plan, host, port, and TLS setting. Then inspect Resend's email logs/events to see whether it accepted, rejected, or delivered the message. If Resend accepted it but it is not in the inbox, check spam and recipient filters.
   - Do not change Turnstile settings for this email-send error. Recheck Cloudflare only if the API instead reports a Turnstile validation/hostname error.
   - Password recovery reuses the same Resend/SMTP settings and chooses its frontend URL from `ALLOWED_ORIGINS`; in production, include the HTTPS frontend origin. Reset requests return the same confirmation for unknown accounts. If email configuration is missing, the reset form reports that delivery is temporarily unavailable.

---

## 5. OAuth Redirect URIs & Provider Review
Update each provider developer console with your deployed **backend** callback URL. Each configured `*_REDIRECT_URI` must match the provider dashboard character-for-character (scheme, host, port, path, trailing slash). `ALLOWED_ORIGINS` must include the exact Vercel frontend origin so OAuth completion messages are delivered back to the app.
- **Spotify:** `https://api.yourdomain.com/api/auth/Spotify/callback`. Loopback development redirects must use `http://127.0.0.1:3001/...` (`localhost` is not accepted by Spotify). Personal tier is limited to the app owner plus up to five users added under **User Management** in the Developer Dashboard, and the owner needs Spotify Premium; unallowlisted API calls return a plain-text HTTP 403 ("Check settings on ... the user may not be registered"). Public multi-user deployment requires Business tier approval. Playlist reads/writes use the current `/v1/playlists/{id}/items` endpoints and playlist creation uses `POST /v1/me/playlists`.
  - **Optional Spotify Play Counts (Unofficial / Opt-In):** Spotify's official Web API does not expose track play counts (and OmniStream never infers play counts from Spotify popularity). If you choose to display Spotify play counts alongside official YouTube/SoundCloud counts and OmniStream local listens, set `SPOTIFY_SCRAPER_ENABLED=true`. This spawns `scripts/spotify_play_counts.py` with a sanitized environment (no app/DB/OAuth secrets) using the core-only, hash-locked `spotifyscraper==3.9.2` helper (`requirements-spotify-counts.txt`, no browser/media/CLI/keyring/MCP extras). Because scraping public Spotify pages is unofficial, it can break or rate-limit when Spotify changes markup; leave `SPOTIFY_SCRAPER_ENABLED=false` (the default) to disable it completely.
  - **Docker (Alpine):** `Dockerfile` builds `/opt/spotify-counts-venv` on `node:22-alpine` using `pip install --no-cache-dir --require-hashes --no-deps -r requirements-spotify-counts.txt` and sets `SPOTIFY_SCRAPER_PYTHON=/opt/spotify-counts-venv/bin/python` with `SPOTIFY_SCRAPER_ENABLED=false` by default.
  - **Local Windows / POSIX venv setup:**
    ```powershell
    python -m venv .venv-spotify-counts
    .\.venv-spotify-counts\Scripts\python.exe -m pip install --no-cache-dir --require-hashes --no-deps -r requirements-spotify-counts.txt
    ```
    Then set `SPOTIFY_SCRAPER_ENABLED=true` (and optionally `SPOTIFY_SCRAPER_PYTHON=./.venv-spotify-counts/Scripts/python.exe`; the adapter also auto-detects `.venv-spotify-counts` when `SPOTIFY_SCRAPER_PYTHON` is unset). Keep `.venv-spotify-counts/` out of git and Docker build contexts (already listed in `.gitignore` and `.dockerignore`).
- **YouTube:** `https://api.yourdomain.com/api/auth/YouTube/callback` (default `search.list` quota is 100 calls/day; request a quota increase for production search volume). Search uses separate operation budgets for `search.list` and `videos.list`; the catalog route has an overall per-provider deadline of 12 seconds (override with `PROVIDER_SEARCH_TIMEOUT_MS`).
- **SoundCloud:** `https://api.yourdomain.com/api/auth/SoundCloud/callback` (requires registered app credentials). **Without credentials**, SoundCloud catalog search falls back to scraping public pages — unofficial, can break on markup changes, results are tagged `metadata_source: "scrape"`. Set `SOUNDCLOUD_SCRAPE_ENABLED=false` to disable. Scraped playback is verified via SoundCloud's official oEmbed endpoint.

---

## 6. Database Migrations, Backups & Rollback Plan
- **Initial schema:** Run `db/01_schema.sql` and `db/02_triggers_procedures.sql` on the managed MySQL instance (via `mysql` client or `npm run db:reseed` for a full demo reset — do **not** reseed production).
- **Forward migrations:** Run `npm run db:migrate` (`scripts/migrate-db.js`), which tracks applied files in `Schema_Migrations` and uses the same TLS config as the API.
- **Listening history lookup indexes (`db/18_listening_history_lookup.sql`):** Adds idempotent covering indexes `(master_track_id, occurrence_id)` and `(source_used, external_id, master_track_id, occurrence_id)` on `Listening_History` for fast canonical play-count aggregation across linked provider aliases. Apply with `npm run db:migrate`.
- **Profile and password recovery (`db/15_profile_password_recovery.sql`):** Adds a session-version counter, private avatar metadata, hashed single-use reset tokens, and persistent reset-request rate-limit buckets. Run `npm run db:migrate` before deploying this backend. Profile photos use the existing private S3/local media store; no additional storage or email environment variables are required.
- **Email sign-in codes (`db/13_login_otp.sql`):** Creates expiring, one-time sign-in challenges. Apply this migration before deploying the backend that requires an email code after password sign-in.
- **Genre correction (`db/14_track_genre_backfill.sql` & `db/21_track_genre_provider.sql`):** Resets legacy non-demo provider tracks that used the generic `Electronic` genre to `Unclassified`, preserving demo/album tracks. `db/21_track_genre_provider.sql` idempotently extends `Master_Tracks.genre_source` with `'provider'` for verified provider/Discogs genre classifications. `npm run db:backfill-genres` defaults to a safe **dry-run** (no DB writes or external calls); pass `--apply` (with optional `--after-id=<N>`, `--limit=<N>`, `--batch-size=<N>`) to enrich existing `unknown` tracks. New saved/imported provider tracks are enriched automatically. Tracks without a confident match remain `Unclassified`, not falsely labeled. MusicBrainz lookups are rate-limited to one request per second across app instances, so a large catalog backfill can take time.
  - **Optional Discogs Fallback Genre Lookup:** Configure `DISCOGS_ACCESS_TOKEN` exclusively in Render backend environment settings (never `VITE_*`). Discogs is consulted strictly as a server-side fallback after official provider metadata and MusicBrainz (and never for private uploads), respects Discogs rate limits (`X-Discogs-Ratelimit-Remaining` / `Retry-After`), stores `Track_Metadata_Provenance` (`source_name='Discogs'`), and exposes required attribution linking back to the original Discogs release (`https://www.discogs.com/release/<id>`). Review the [Discogs API Documentation](https://www.discogs.com/developers) and [Discogs API Terms of Use](https://support.discogs.com/hc/en-us/articles/360009334593-API-Terms-of-Use) before enabling.
- **Provider artwork migration (`db/10_track_artwork.sql`):** Adds `Master_Tracks.artwork_url` and `Match_Review_Queue.artwork_url` so provider artwork metadata from Spotify/YouTube/SoundCloud imports is persisted and used by playlists, search, history, and artist discographies. Existing imported playlists created before this migration have no stored artwork URLs; re-import/re-sync those provider playlists after applying the migration to backfill their artwork. New imports and live-search saves populate it automatically.
- **OAuth PKCE migration (`db/11_oauth_pkce_states.sql`):** Adds `OAuth_PKCE_States` for encrypted, expiring, one-time PKCE verifiers keyed by the signed OAuth state nonce. This replaces process-local memory so callbacks survive Render restarts, cold starts, and multiple backend instances. Run `npm run db:migrate` before deploying this backend and keep `TOKEN_ENCRYPTION_KEY` stable across instances.
- **Automated Backups:** Enable daily snapshots/PITR in your managed MySQL provider and take a pre-deploy dump:
  ```bash
  mysqldump -h "$DB_HOST" -u "$DB_USER" -p --single-transaction --routines --triggers "$DB_NAME" > backup_pre_deploy.sql
  ```
- **Restore procedure:**
  ```bash
  mysql -h "$DB_HOST" -u "$DB_USER" -p "$DB_NAME" < backup_pre_deploy.sql
  ```
  For point-in-time recovery, use your provider's snapshot/PITR console instead of manual dumps.
- **Rollback Plan:**
  1. Revert the backend container image to the previous release tag.
  2. Roll back the Vercel frontend deployment to the previous production alias.
  3. Restore `backup_pre_deploy.sql` (or provider PITR) if a schema change caused incompatibility.

---

## 7. Privacy & Data Retention Disclosures
- **OAuth Tokens:** Encrypted at rest using AES-256-GCM (`tokenCrypto.js`) and never returned in API responses; deleted immediately on `DELETE /api/auth/:platform`.
- **Live Provider Metadata:** Cached ephemerally in memory (60s TTL) and not persisted unless a user explicitly imports or saves a track (`Source_Provenance` records origin and attribution). SoundCloud results obtained by scraping are marked `metadata_source: "scrape"`.
- **User Uploads:** Objects live in a private S3 bucket; audio is served only to the authenticated owner via short-lived stream tickets (`GET /api/uploads/:id/stream`) and deleted from DB and storage on `DELETE /api/uploads/:id`.

---

## 8. Render Production Deployment & New Feature Configuration

### Backend Environment Variables (Names Only — Never Commit Real Values)
Configure all provider and API credentials exclusively in the Render backend Web Service **Environment** panel (never in `VITE_*` frontend variables, Vercel build envs, or git):

| Variable Name | Requirement | Purpose |
| --- | --- | --- |
| `MUSICBRAINZ_CONTACT` | Required for MusicBrainz features | Identifying contact email/URL required for MusicBrainz genre enrichment and track credits (`/api/track-information/:kind/:id/credits`). |
| `DISCOGS_ACCESS_TOKEN` | Optional (backend-only) | Personal Discogs API token for server-side release and credits metadata enrichment in track credits, plus fallback genre classification when official provider and MusicBrainz genres are unavailable. Sent strictly via `Authorization: Discogs token=...` to `https://api.discogs.com` (never in `VITE_*` or URLs). |
| `LRCLIB_APP_ID` | Optional | Identifying LRCLIB application ID header (`Lrclib-App-Id`) for text-only synced/plain lyrics lookups. Anonymous documented requests still work when unset. |
| `LRCLIB_API_KEY` | Conditional (server-type registered LRCLIB app only) | Sent only when configured for a server-type registered LRCLIB app; leave blank for anonymous documented access. |
| `GENIUS_CLIENT_ACCESS_TOKEN` | Required only for Genius lyrics features | Enables official Genius API `link_only` search fallback and (when `GENIUS_LYRICS_ENABLED=true`) the pinned `genius-lyrics` text fallback. |
| `GENIUS_CLIENT_SECRET` | Optional (OAuth-reserved) | Unused by the read-only lyrics path; no Genius OAuth token exchange is performed. |
| `GENIUS_LYRICS_ENABLED` | Optional (default `false`) | Opt-in gate (`true` to enable) for unofficial HTML plain-text lyrics via pinned `genius-lyrics`. Leave `false` to restrict Genius to official API `link_only` results. |
| `YOUTUBE_API_KEY` | Required for YouTube search & charts | Powers YouTube catalog search, view counts, and per-region current YouTube Music Most Popular charts (`/api/charts`). |
| `SPOTIFY_CHARTS_ENABLED` | Optional (default `false`) | Opt-in gate (`true` to enable) for Spotify editorial charts via `scripts/spotify_charts.py`. Independent of `SPOTIFY_SCRAPER_ENABLED`. |
| `SPOTIFY_CHARTS_TIMEOUT_MS` | Optional (default `12000`) | Per-subprocess deadline for Spotify charts (clamped `2000`–`25000` ms). |
| `SPOTIFY_SCRAPER_PYTHON` | Optional (auto-set in Docker) | Path to the isolated venv Python interpreter (`/opt/spotify-counts-venv/bin/python` in Docker) reused by both Spotify play counts and Spotify editorial charts. |

> **Security Reminder:** Rotate both Genius credentials (`GENIUS_CLIENT_ACCESS_TOKEN` and `GENIUS_CLIENT_SECRET`) in the Genius API Clients dashboard after deployment if they were previously shared privately, then update Render environment settings and redeploy. Never expose any provider credential in `VITE_*` variables.

### Playback Feedback Migration & Data Retention (`db/19_playback_feedback.sql`)
- `db/19_playback_feedback.sql` is registered in `scripts/migrate-db.js` and adds the additive, idempotent `Playback_Feedback` table (`skipped` / `completed` terminal playback outcomes keyed uniquely by `(user_id, occurrence_id)`).
- Recommendation scoring (`GET /api/recommendations`) bounds both `Listening_History` and `Playback_Feedback` reads to the most recent **90 days** (`INTERVAL 90 DAY`) with explicit row limits and recency decay.
- **Retention & Pruning Guidance:** Periodically prune or archive rows older than 90–180 days from `Playback_Feedback` (indexed by `(user_id, created_at)` and `(master_track_id, created_at)`) during off-peak maintenance windows to keep storage bounded on managed MySQL plans. Full lyrics text is never persisted to MySQL, disk, or application logs.

### Listening History, Atlas, and Milestones

Apply `db/20_listening_atlas_milestones.sql` through `npm run db:migrate` before serving these APIs. The migration adds private canonical listens and observations, Spotify polling state, and milestone history. Atlas uses account saves and qualified listens. Demo tracks, suspended tracks, other users' private uploads, and history rows without an occurrence UUID do not count.

- **Spotify Recently Played** is off by default (`SPOTIFY_HISTORY_POLLING_ENABLED=false`). Obtain operator approval after reviewing Spotify's Developer Policy and any applicable Spotify approvals before enabling it. Each user must opt in and grant `user-read-recently-played` on their connected Spotify account. The API reports timestamps and a limited recent window. It does not report measured listening duration. See https://developer.spotify.com/personal/documentation/web-api/reference/get-recently-played and https://developer.spotify.com/policy.
- **Spotify Extended Streaming History** is a separate, explicit JSON upload. Extract individual JSON files from Spotify's archive before uploading. Each file may contain up to 50,000 rows and be up to 10 MiB. Tracks qualify at 30,000 measured milliseconds. Episodes, audiobooks, and local files are excluded. See https://support.spotify.com/sm-en/article/understanding-your-data/.
- **YouTube listens** come from verified OmniStream playback occurrences. The YouTube Data API v3 playlist-items endpoint does not expose watch history. See https://developers.google.com/youtube/data/reference/rest/v3/playlistItems/list.
- **Scheduling** uses a private Render Cron job with `node scripts/poll-spotify-history.js` about every 30 minutes. The web service and job both need the feature flag. Sharing the same database lets workers coordinate leases and rate limits. Render Free web services spin down when idle. For an always-on service, `SPOTIFY_HISTORY_IN_PROCESS_ENABLED=true` enables the optional in-process worker. The default per-account interval is approximately 30 minutes with staggered due times and up to 25 accounts per run. See https://render.com/docs/free and https://render.com/docs/cronjobs.
- **Owner deletion** is available through `DELETE /api/history/imported` with `confirm: true` and scope `all`, `spotify_extended`, or `spotify_recent`. Removing recent Spotify observations also disables polling. Turning off Spotify sync or disconnecting Spotify purges only Spotify API observations and rebuilds listens from remaining app occurrences and explicit file imports.

Milestone unlocks preserve their award snapshots and sequence. The milestones page evaluates existing qualifying activity. Successful saves, review resolutions, uploads, playlist track additions and blends, and provider import actions can return newly earned awards.

| Milestone | Qualifying activity |
| --- | --- |
| First steps | Save one active, non-demo track accessible to the account. |
| Artist discovery | Save eligible tracks linked to five distinct catalog artist IDs. |
| Genre exploration | Save eligible tracks in three real genres. Unknown and Unclassified genres are excluded. |
| Playlist craft | Add three distinct eligible tracks to the same owned Standard playlist. |
| Across the dial | Save one eligible track with available, verified sources from at least two of Spotify, YouTube, and SoundCloud. |
| Library in transit | Complete an actual provider playlist import with at least one imported or matched track. Pseudo playlists, reviews-only jobs, and partial imports are excluded. |
| Shared signal | Add an eligible track as an Editor to another active user's playlist or add an eligible track to an owned playlist with another active authorized collaborator. |
| Local signal | Commit one rights-confirmed local upload linked to an active, non-demo track. |

### Running Migrations on Render
- **Paid Render Web Services:** Set the **Pre-Deploy Command** to `npm run db:migrate` so new migrations (including `db/19_playback_feedback.sql` and `db/20_listening_atlas_milestones.sql`) apply automatically before traffic cuts over to the new container.
- **Render Free / Plans Without Pre-Deploy Commands:** Run `npm run db:migrate` from a secure, authorized runner (for example an authenticated CI job or operator workstation with `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, and `DB_SSL=true`) before or immediately alongside deploying the backend release. Do not run `npm run db:reseed` against production.

### Render Health Checks, Port & CORS Wiring
- **Port:** Render injects `PORT`; the backend binds `process.env.PORT` automatically.
- **Health Checks:** Point Render's HTTP health check path to `GET /api/health/live` (process liveness) or `GET /api/health` (full MySQL connectivity + storage diagnostics; returns `503` if DB is unreachable).
- **CORS:** Set `ALLOWED_ORIGINS` to the exact HTTPS frontend origin(s) (comma-separated, no trailing slashes), e.g., `https://omni-stream.live,https://www.omni-stream.live`.

### Repository Scripts & Compatibility Note
- **Root `package.json` scripts:** `start`, `db:migrate`, `db:reseed`, `db:backfill-genres`, `verify:live`, `test`, `test:api`, `test:client`, `test:dsa`.
- **Client (`client/package.json`) scripts:** `dev`, `build`, `preview`.
- Note: There are currently **no** `lint` or `typecheck` scripts configured in either root `package.json` or `client/package.json`.
