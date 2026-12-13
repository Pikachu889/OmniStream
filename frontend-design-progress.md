# OmniStream Frontend Design Progress

## Direction
- **Product:** OmniStream is a cross-platform listening workspace for finding, organizing, and playing tracks across providers and local uploads.
- **Character:** editorial, exact, nocturnal, radio-like.
- **World:** a late-night Signal Room built from ink, charcoal, warm paper, waveform traces, and small source relays.
- **Moments:** active track row, grouped search results, provider-aware player stage, upload/import/sync status.
- **Signature:** a cyan relay line that marks the selected listening state and connects track/source information without decorative glow.
- **Composition:** a compact station bar, an editorial masthead with real library statistics, a dense library index, and a sticky side column for playlists and source notes.

## Scope
- Work is frontend-only under `client/`.
- API URLs, payloads, auth headers, callbacks, provider restrictions, provider embed behavior, upload stream-ticket flow, and playback limitations are unchanged.
- No backend, database, migration, provider, authorization, storage, secret, or deployment edits were made.
- `db/04_provenance_and_matching.sql` was not touched.

## Design research applied
- **Refero Styles:** studied editorial hierarchy, asymmetric grids, strong display type against quiet UI type, restrained accent use, and dense information layouts. Applied as principles only, with no copied layout, palette, brand, or composition.
- **Watermelon UI:** studied careful state design, purposeful density, and calm transitions. Applied as principles only, with no copied components or assets.
- No 21st.dev, React Bits, Motion, or Anime.js dependency was added. The visual system is CSS-only so the bundle stays small and motion can respect `prefers-reduced-motion`.

## Current state
- **Shell:** `h-dvh` flex column with a fixed-height station header, internal scroll region, editorial masthead, library/side-column workspace, footer, and a player dock in normal flow, so the player never overlays content.
- **Design tokens:** Tailwind 4 `@theme` tokens now define the ink/surface/line/paper/signal palette, display/sans/mono families, and semantic success/warning states. Earlier undefined `bg-ink`, `text-paper`, and `border-line` classes are gone.
- **Library:** dense ledger rows with source-chain dots, demo labels, active-track rail, keyboard-focusable title and play controls, skeleton/error/empty states, and mobile metadata.
- **Search:** grouped library/service results, provider availability notes, keyboard combobox navigation, clear/unavailable states, and truthful "library vs provider" labels.
- **Playlists:** list/detail flow, compact smart-shuffle copy, hidden shuffle weights, merge of shuffle results with known track metadata, create-blend and import actions, and retry/empty states.
- **Player:** persistent dock with provider mark, status line, source selector, external-open action, and an expandable stage. YouTube uses 16:9 at every size; Spotify and SoundCloud use responsive player heights; local uploads use the existing ticket flow. Unavailable/demo sources show a reason and external link instead of a broken iframe. A very narrow-screen fallback swaps the inline video for a clear "open stage" note.
- **Dialogs:** shared `Dialog` provides focus trap, Escape, focus restore, backdrop close, and body scroll lock. Auth, blend, upload, and import/export dialogs were rebuilt on it with preserved API calls and resume-cursor behavior. Auth close labels are mode-neutral.
- **Copy:** implementation details such as cache hits, heap weights, fallback internals, raw cursors, and fixture jargon were removed. Counts are labelled as linked sources rather than claiming verification.
- **Accessibility:** semantic sections and headings, visible focus, native buttons/selects/inputs, non-color-only badges, `aria-live` player status, labeled icon buttons, and reduced-motion CSS.
- **Responsive behavior:** verified at 320, 390, 768, 912, 1440, and 1920 px widths. No horizontal document overflow; dialogs fit the viewport and scroll internally when needed; the player stays below the scroll region.
- **Dependencies:** no new runtime dependencies. React, Vite, and Tailwind 4 remain the only client dependencies.

## Files changed
- `client/index.html`
- `client/src/index.css`
- `client/src/App.jsx`
- `client/src/components/AudioPlayer.jsx`
- `client/src/components/AuthModal.jsx`
- `client/src/components/BlendDialog.jsx`
- `client/src/components/ImportExportModal.jsx`
- `client/src/components/PlaylistView.jsx`
- `client/src/components/SearchBar.jsx`
- `client/src/components/TrackList.jsx`
- `client/src/components/UploadModal.jsx`
- `client/src/components/ui/Dialog.jsx` (new)
- `client/src/components/ui/Icons.jsx` (new)
- `client/src/components/ui/ProviderMark.jsx` (new)
- `client/src/lib/format.js` (new)

## Verification
- `cd client && npm run build` passes: 42 modules transformed; CSS 39.24 kB (gzip 8.50 kB); JS 289.64 kB (gzip 86.31 kB); built in ~1.1 s.
- Browser checks against the live API and Vite dev server confirmed:
  - library, playlists, users, and catalog search requests return successfully;
  - search results render inside the viewport at 390 and 768 px;
  - YouTube iframe loads at 16:9 (549×308 in the expanded stage at 912 px; 958×538 at 1440 px) and has a working external link;
  - Spotify and SoundCloud embeds load at usable dock sizes and larger stage sizes;
  - demo tracks show the unavailable state instead of an empty iframe;
  - source-selection failure shows an honest message and a "Use Auto source" recovery action;
  - dialogs trap focus, close on Escape, lock body scroll, and fit at 390/768 px;
  - no document-level horizontal overflow at tested widths;
  - the player dock remains in flow and does not overlap content.
- The Express API was run locally for verification; no API or database code was changed.

## Remaining limitations
- Provider OAuth, authenticated upload, live export, and provider playback were not completed end-to-end because provider credentials/accounts and CORS-approved local origins are not available. The existing API contracts and auth/ticket flow were preserved.
- Dev-server POST requests are currently rejected by the server's CORS allowlist (`ALLOWED_ORIGINS` is set to the deployed origin). GET/search verification works through the Vite proxy; production same-origin/cross-origin behavior depends on deployment configuration.
- Expanding or collapsing the stage re-mounts provider iframes because the compact and expanded players are separate embeds; provider playback position is not preserved across that transition. This is a known UI limitation, not a simulated playback feature.
- Colors, spacing, and hierarchy were verified structurally and through layout metrics; the attached screenshots could not be viewed directly by this model.
