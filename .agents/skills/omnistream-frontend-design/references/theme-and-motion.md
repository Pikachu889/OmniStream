# OmniStream Theme and Motion Reference

## Theme: Signal Room after dark

OmniStream should feel like a well-designed listening room that maps music across services. It combines editorial clarity (Signal Room), useful source relationships (Waveform Atlas), and restrained late-night energy (Broadcast After Dark).

### Visual foundations

- Use near-black ink, charcoal, and blue-black as the main canvas. Separate panels with subtle tonal shifts and thin borders rather than stacking many cards.
- Use warm white for primary text and cool muted gray-blue for secondary information.
- Reserve vivid cyan and coral for primary interactive accents and playback energy. Use amber/green only where they communicate a status or provider identity.
- Establish one display typeface for prominent headings and a highly legible interface face for controls, metadata, and dense lists. Keep numeric playback details easy to scan.
- Use waveform lines, signal paths, and source dots as a small, consistent visual vocabulary. Avoid ornamental equalizers in every section.
- Keep spacing and alignment consistent. Make the library and playlists feel like a listening workspace, not a row of unrelated dashboard cards.

### Product hierarchy

1. Search and current listening context should be immediately findable.
2. Track title and artist take precedence over source count, genre, and technical metadata.
3. Availability, provider, demo status, and playback limitations should be visible but compact and truthful.
4. The persistent player should anchor the page without covering important controls on small screens.
5. Upload, import, blend, and account flows should use consistent dialogs and clear progress/error/success states.

### Source and playback visuals

- Use provider marks/colors as compact identifiers, not as the entire color system.
- A track's source count or source list should communicate cross-provider availability. If useful, show a thin connector or grouped source dots.
- Distinguish a verified playable source from a catalog result, a preview, a demo fixture, and an external-open link.
- Never visually imply that Spotify, YouTube, or SoundCloud audio is hosted or streamed by OmniStream when playback is controlled by the provider.
- The waveform motif can show active playback or loading, but it must not imply a real waveform analysis when none exists.

## Motion principles

- Motion should communicate state changes: opening a dialog, selecting a track, buffering, changing source, uploading, or confirming an action.
- Prefer short, low-amplitude transitions. Keep list rows stable and avoid movement that makes scanning difficult.
- Respect `prefers-reduced-motion`; provide a calm, non-animated equivalent.
- Never autoplay decorative audio or animate a full-page background continuously.
- Avoid simultaneous competing animations. Use either Motion or Anime.js for a given interaction, not both.
- Keep animation performant: animate opacity and transforms where appropriate; avoid repeated layout measurements and large blur/filter effects.
- Ensure progress indicators have accessible labels and do not communicate status by color alone.

## Responsive and accessible behavior

- At narrow widths, collapse layout intentionally: search stays usable, track titles remain readable, and player controls do not overlap content.
- Maintain visible keyboard focus, semantic buttons and headings, descriptive labels, and usable hit targets.
- Keep contrast sufficient for secondary text and status labels in the dark palette.
- Do not encode provider, availability, or errors only with color or animation.

## Quality check before finishing

- Does the result look specific to a cross-platform music product rather than a generic AI-generated dashboard?
- Are real content and the primary listening action visually dominant?
- Are source and preview limitations represented honestly?
- Does the layout work at desktop and mobile widths?
- Can the UI be used by keyboard and with reduced motion?
- Did the change preserve API routes, authentication, uploads, and playback behavior?
