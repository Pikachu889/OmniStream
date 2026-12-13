# OmniStream Component Playbook (A–Z)

This is the implementation map for the Signal Room + Waveform Atlas + Broadcast After Dark direction. Use it as a design system, not a demand to add every component or animation. Prefer a cohesive, fast interface over a showcase of effects.

## Design tokens

Define tokens in the existing CSS/Tailwind setup before styling many components. Inspect existing styles first; avoid creating a second competing token system.

- Canvas: ink / blue-black; primary surface: slightly lighter navy-charcoal; raised surface: one step lighter; separators: low-contrast slate.
- Text: warm-white primary, cool-gray secondary, muted metadata; verify contrast in browser.
- Accent: electric cyan as signal/focus color; coral as a rare energy/action counterpoint; amber for demo/caution; green only for success/connected states.
- Shape: mostly square/softly rounded surfaces; choose a small radius scale and apply consistently. Avoid pillifying every item.
- Type: editorial display face for page/section titles, compact highly legible UI face for data. Keep track titles and buttons readable at 320px width.
- Motion: brief, purposeful state transitions; no perpetual decorative motion by default.

## Component-by-component guidance

### 1. App shell and navigation

Purpose: establish OmniStream as a listening workspace and keep primary actions findable.

- Build a restrained wordmark area, global search, account actions, and secondary actions for Blend, Upload, and Import/Export.
- Desktop: use a stable header and a clear content grid. Mobile: collapse gracefully without hiding search or account access; use a compact menu only if keyboard-operable.
- Keep current callbacks, auth state, routing, and API call sequence unchanged.
- Avoid giant marketing hero text. This is an app, not a public landing page.

### 2. Global search

- Make search the strongest header control without overwhelming the logo or library.
- Include loading, empty, provider error/rate-limit, and result states. Debounce only if it does not alter existing request cancellation semantics.
- Each result should prioritize title and artist, then provider, duration, and availability. Show live/provider results distinctly from local/demo library rows.
- Keyboard: label input, preserve arrow/enter/escape behavior if present, visible focus and selected option.
- If using a component from 21st.dev or React Bits, strip unrelated demo content and map results into existing `SearchBar` callbacks.

### 3. Library / track list

- The library is dense content: favor aligned rows with clear hover/active/focus states over cards for every track.
- Title and artist first; genre, album, duration, source count, and demo status are secondary.
- Active/playing row may use a slim signal marker and subtle meter. Do not infer real waveform data; mark purely decorative visualizations as playback indicators, not audio analysis.
- Preserve empty, loading, and error states; never silently replace a real error with fixture content.
- Keep click/keyboard behavior connected to the existing `onPlayTrack` callback.

### 4. Track row and provider/source badges

- Make the whole row interaction unambiguous; keep nested actions as real buttons with accessible names.
- Provider badge uses platform identity plus text, not color alone. Demo and preview/unavailable states must be explicit.
- Cross-provider source markers may form a compact chain/constellation beside source count. Use only data already returned by the API; do not invent match confidence or source availability.
- Ensure badges wrap or collapse at mobile widths without clipping title text.

### 5. Persistent player

- Treat it as a global anchor: selected track, source, playback state, and provider-specific embed/link belong here.
- Preserve the existing provider embed, external link, stream ticket, and local audio behavior. Do not proxy provider audio or imply Spotify API keys unlock full tracks.
- If using an iframe, preserve required provider permissions such as encrypted media. Use correct accessible title and responsive dimensions.
- Make loading, resolution errors, demo ID/embed unavailable, preview limitation, and external-open action easy to distinguish.
- Mobile: prevent player overlap with page actions; use safe bottom spacing and compact layout.
- Avoid a fake OmniStream play/pause/progress control unless it is connected to a real supported playback interface.

### 6. Playlist panel and playlist view

- Distinguish owned, imported, public, and blend playlists with concise labels.
- Keep playlist title and track count prominent; actions like Open, edit, remove, or export should be contextual and permission-aware.
- Preserve collaboration permissions and owner checks. Do not expose edit controls where API currently forbids them.
- Playlist detail track rows should reuse library row hierarchy.

### 7. Blend flow

- Explain the selection task in plain language. Present users as selectable people, show selected state clearly, and provide empty/loading/error states.
- Preserve current user IDs, request payload, and access-control rules.
- Avoid adding social charts or compatibility scores unless the API returns them.
- Confirmation and generated playlist states should be explicit and recoverable.

### 8. Upload flow

- Show accepted types, per-file limit, quota if available, rights confirmation, progress/success/error, and uploaded list states.
- Preserve authenticated upload, raw binary request, MIME validation, size/quota rules, S3 storage, owner authorization, range playback, and delete behavior.
- Never put auth/session tokens in media URLs. Keep stream-ticket behavior intact.
- Do not add client-side claims that replace server-side validation.

### 9. Import/export flow

- Make provider selection, connected/disconnected state, playlist choice, preview, confirmation, progress, partial failure, and completion clear.
- Preserve provider-specific limits, OAuth requirements, and backend calls. Do not simulate provider success or show controls for unconfigured providers as functional.
- Explain restrictions near the relevant action rather than in hidden implementation copy.

### 10. Authentication and provider connection dialogs

- Clear distinction between sign-in and account creation; labels, errors, password visibility controls, and keyboard behavior must be accessible.
- Preserve existing auth payload and session storage behavior. Never print tokens or credentials in UI/logs.
- OAuth screens must communicate that the browser will visit the provider and return to the app.

### 11. Toasts, banners, tooltips, menus, and empty states

- Use banners for persistent page-level errors, toasts for brief completion, and inline errors for field/request recovery.
- Tooltips are supplemental; essential controls need visible labels or accessible names.
- Empty states should offer the next real action (search, create playlist, upload) without false promises.
- Menus support Escape, focus management, keyboard navigation, outside-click behavior, and correct ARIA semantics.

### 12. Loading and progress indicators

- Use skeletons for known content geometry, spinners for short indeterminate work, progress bars only when actual progress is known.
- Avoid shimmer overload and layout shifts. Respect reduced motion.
- Keep loading announcements available to assistive technology where meaningful.

## Using the named design/component resources

### Hallmark (`usehallmark.com`)

1. Use the Hallmark skill as a design process/reference tool, not a production dependency. It can gather context, choose a theme, compose page structure, and lint visual conventions.
2. Install only if the user wants it in the current agent environment and after checking the official repository/docs: official site currently shows `npx skills add nutlope/hallmark -g`; agent-specific install can be selected with `--agent <name>`.
3. For an existing app, use its redesign flow against the frontend path (e.g. `client/`) only after asking it to preserve behavior and inspect app structure. Avoid letting it replace the product with a standalone marketing page.
4. Feed it the exact OmniStream product context and selected theme. Treat generated imagery as optional; prefer existing app content and properly credited assets.
5. Run its visual lint if available, then also use the repo's actual build and browser checks. Hallmark lint is supplemental and does not validate API behavior or responsive correctness.
6. Do not commit generated global agent files or external agent settings without reviewing changes.

### 21st.dev MCP

1. Connect the MCP in the user's agent using the current 21st.dev setup page for that agent. The service endpoint is `https://21st.dev/api/mcp` and typically uses an `x-api-key` header; some supported clients use a login/OAuth setup instead.
2. The user's key belongs only in that agent's private config/secrets store. Never paste it into a prompt, skill, `.env` committed to git, frontend code, screenshots, or logs. Rotate it if exposed in chat/repository history.
3. Ask MCP to search for a narrowly named pattern: e.g. `audio player`, `music library track list`, `search command menu`, `upload dialog`. Review preview, source, props, dependencies, license/usage terms, responsiveness, and accessibility before installing.
4. Integrate one component at a time. Adapt typography, colors, class strategy, events, and state to OmniStream; remove demo business logic and placeholder records.
5. Do not blindly accept dependency installation or overwrite existing components. Inspect diffs and package changes. Avoid adding shadcn config solely to satisfy a component if a small manual adaptation is cleaner.
6. If MCP is unavailable, use the 21st.dev CLI/docs workflow that is current at task time; do not invent tool names or assume an old MCP schema.

### React Bits

1. Browse `reactbits.dev` by component/effect category, preview the exact variant, and choose JS/TS plus CSS/Tailwind variant compatible with this Vite JavaScript app.
2. Copy/install one focused component from its official page; inspect source, props, license, dependencies, event lifecycle, and reduced-motion behavior.
3. Prefer micro-interactions, subtle text/loader treatments, or restrained backgrounds. Avoid large shaders/canvas backgrounds behind dense track data.
4. Integrate into existing components and tokens; do not paste a whole demo app. Remove unrelated packages/assets and sample content.
5. Free/open-source copy and any Pro registry are distinct. Do not include private license keys or authenticated registry configuration in the repo. If a paid tier is required, stop and explain the requirement.

### Motion (`motion.dev`)

1. Motion for React currently installs from the `motion` package and React imports are under `motion/react`; verify the official quick start/docs before adding it.
2. Since OmniStream currently has no animation dependency, first ask whether CSS transitions suffice. If Motion is justified, add the smallest appropriate dependency and document the reason.
3. Good uses: dialog entrance/exit, layout changes when a track becomes active, short feedback transitions, and controlled list reordering. Avoid animating every list item on every render.
4. Use React lifecycle-safe components/hooks; avoid direct DOM mutation. Ensure keying is stable and preserve focus.
5. Support reduced motion (e.g. Motion's reduced-motion features or app-level media preference); verify the fallback visually and in browser.

### Anime.js

1. Anime.js currently installs as `animejs`; import from its ESM package using the exact official version's docs. In React, use the documented `useEffect` plus scoped animation lifecycle pattern.
2. Choose it for a bounded imperative/SVG detail such as a short signal sweep or meter transition—not for general React layout that Motion or CSS already handles.
3. Store/clean up animation scopes and instances on unmount; never leave timers or animation loops alive after a component closes.
4. Honor reduced-motion preferences; stop or simplify continuous loops. Avoid animating a fake audio waveform as if it represents measured audio.
5. Do not combine Anime.js and Motion on the same element. Keep bundle impact and maintenance cost justified.

## Source discovery and web research rules

- Prefer official tool documentation and the exact component's source/preview. Verify current API/version before installation; web tutorials may describe outdated names.
- Search by component purpose and inspect at least one candidate before choosing. Evaluate fit, accessibility, mobile behavior, dependency weight, license, framework version, and customization cost.
- Do not copy protected designs/assets or scrape private registries. Credit externally sourced photos/assets where required.
- Never claim a component is installed, tested, accessible, or responsive unless it was actually checked.

## Verification from start to finish

1. **Before:** record current branch/status; inspect package files, Vite config, all touched components, API calls, and baseline behavior. Do not print `.env` or secrets.
2. **Plan:** list the intended components, visual changes, dependencies (if any), preserved interactions, and verification steps.
3. **Implementation:** make a small cohesive change; keep data/API/auth/provider behavior unchanged; inspect diff for accidental backend, schema, config, or secret changes.
4. **Build:** run the frontend production build (`cd client && npm run build`) and address introduced errors. Do not alter API/database framework to satisfy a UI component.
5. **Runtime:** run the app with the documented local frontend workflow, check browser console/network, and exercise the changed interactions against the existing backend or fixtures where available.
6. **Visual:** inspect desktop and narrow mobile layouts; check focus, hover, active, loading, empty, error, and success states; check reduced motion; ensure iframe/audio controls are not clipped.
7. **Regression:** confirm library fetch, search, playlist navigation, track selection, source selection, provider embed/open link, auth, upload, import/export, and dialogs still call existing handlers/routes as relevant.
8. **Report:** list files changed, dependencies added/avoided, commands and results, manual checks completed, known limitations, and any item needing human provider credentials or account access.

Never run destructive database scripts, modify backend routes/schema, or change cloud/provider settings as part of a frontend-only redesign.
