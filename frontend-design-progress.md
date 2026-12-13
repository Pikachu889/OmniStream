# OmniStream Frontend Design Progress

## Direction
- **Product:** OmniStream is a cross-platform listening workspace for finding, organizing, and playing tracks across providers and local uploads.
- **Character:** editorial, exact, nocturnal, radio-like.
- **World:** a late-night Signal Room built from ink, charcoal, warm paper, waveform traces, and small source relays.
- **Moments:** active track row, search results, provider-aware persistent player, upload/sync status.
- **Signature:** cyan relay line that marks the selected listening state and connects track/source information without decorative glow.

## Scope
- Work is frontend-only under `client/`.
- Preserve API URLs, payloads, auth headers, callbacks, provider embed behavior, upload stream tickets, and all current UI semantics.
- No backend, database, migration, provider, authorization, storage, secret, or deployment edits.

## Current state
- Signal Room shell and dialog pass have been partially applied.
- Custom CSS exists in `client/src/index.css`.
- Main modified frontend files:
  - `client/src/App.jsx`
  - `client/src/components/SearchBar.jsx`
  - `client/src/components/TrackList.jsx`
  - `client/src/components/PlaylistView.jsx`
  - `client/src/components/AudioPlayer.jsx`
  - `client/src/components/AuthModal.jsx`
  - `client/src/components/BlendDialog.jsx`
  - `client/src/components/UploadModal.jsx`
  - `client/src/components/ImportExportModal.jsx`
- CSS-only waveform motion remains; no external animation dependency was added.

## Verification
- Production build passed in the previous pass.
- Browser automation was unavailable in earlier runs.
- Express API on port 3001 was not running during earlier network checks.

## Unslop pass applied
- Removed implementation-facing search and stream copy.
- Removed uppercase tracked header and section labels.
- Shortened the brand tagline and player instructions.
- Replaced the glowing active marker and primary glow with a quiet cyan rail and paper-white primary button.
- Removed the looping search pulse.
- Replaced catch-all `transition: all` rules with named color/background/border transitions.
- Kept provider, demo, external playback, embed, unavailable, and upload distinctions unchanged.

## Remaining verification
- Run production build.
- Verify diff scope.
- Re-run browser console/network and desktop/mobile checks when browser attachment is available.
- Keep the unrelated `db/04_provenance_and_matching.sql` working-tree change untouched.
