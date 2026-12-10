# Backend API Skill
- Node.js + Express + `mysql2` (or Python FastAPI + `mysql-connector-python`); follow the existing repository runtime. REST only; no custom streaming protocol. Raw parameterized SQL; validate inputs and return consistent JSON/errors.
- Routes: `POST /api/auth/*` (specific auth routes per request); OAuth callbacks `/api/auth/:platform/callback`; `POST /api/sync/import`; `POST /api/sync/export`; `GET /api/tracks/:id/stream`; `GET /api/search?q=`; `POST /api/playlists/blend`.
- Batch sync: begin transaction; process validated records; write Sync_Logs; commit only on defined success. On fatal error rollback and log Rolled_Back when possible; partial item errors yield Partial_Failure with counts/details. Always release connection.
- Import/export OAuth tokens are secrets: never log or expose them; store securely. Verify OAuth state and scopes; do not claim unsupported platform capabilities.
- Stream resolution: query available Platform_Sources for master_track_id; prefer requested/primary source; if unavailable, join Track_Fallbacks to available backup sources ordered by priority_rank, then source_id. Cache resolved routes in bounded LRU; invalidate on availability changes. Return source/platform/stream_uri and fallback indicator; do not proxy audio.
- Blend endpoint uses graph/intersection DSA module, checks both users' access, deduplicates tracks, persists playlist in one transaction, and returns playlist/track IDs.
- Search uses Trie for prefix/fuzzy suggestions and parameterized MySQL full-text or LIKE fallback. Bound query length and result count. Do not invent fields; follow schema in `db_mysql.skill.md`.
- Keep handlers thin; use prepared statements, least-privilege DB credentials, safe errors, and request validation.

OUTPUT PROTOCOL: Return ONLY production-ready code for the requested file. Do NOT output conversational filler, introductory summaries, or trailing explanations. Use concise inline comments only for complex SQL joins or Big-O algorithmic steps. If a file exceeds 150 lines, split it cleanly or ask before continuing.
