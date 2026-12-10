# Frontend UI Skill
- React + Vite + Tailwind; minimalist responsive single-page music library. Follow current project conventions and reuse existing components.
- Component tree: `App` → `Header/SearchBar`, `Library/TrackList`, `PlaylistView`, `AudioPlayer`, `ImportExportModal`, `BlendDialog`; add components only when needed.
- Search: `GET /api/search?q=<encoded>`; debounce requests, cancel stale requests, render bounded suggestions with keyboard access and loading/empty/error states.
- Playback: `GET /api/tracks/:id/stream`; render platform-appropriate standard embeds/player from returned URI. Show a clear “Fallback Triggered” badge only when response indicates fallback. Never imply playback support beyond available URI/platform.
- Import/export modal: call `POST /api/sync/import` or `/api/sync/export`; show progress, processed count, success/partial/failure, and retry guidance. Never display tokens.
- Blend dialog selects a friend/user and calls `POST /api/playlists/blend` with `{ userIds: [currentUserId, otherUserId] }`; render returned playlist and tracks. Follow API contract if backend specifies another shape.
- Keep payloads explicit: track `{ master_track_id, title, duration_seconds, source/platform, stream_uri }`; playlist `{ playlist_id, title, tracks }`; sync `{ tracks_processed, status, error_message }`. Adapt to actual response contract without fabricating data.
- Tailwind utilities, semantic HTML, labels/focus states, responsive layout; avoid unnecessary dependencies. Handle loading, empty, and error states. Do not hardcode secrets or user-specific data.

OUTPUT PROTOCOL: Return ONLY production-ready code for the requested file. Do NOT output conversational filler, introductory summaries, or trailing explanations. Use concise inline comments only for complex SQL joins or Big-O algorithmic steps. If a file exceeds 150 lines, split it cleanly or ask before continuing.
