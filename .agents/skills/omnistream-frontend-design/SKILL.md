---
name: omnistream-frontend-design
description: Design and implement OmniStream's React frontend with a distinctive Signal Room, Waveform Atlas, and Broadcast After Dark visual identity. Use for frontend redesigns, visual polish, interaction design, and UI component work in this repository.
---

# OmniStream Frontend Design Skill

Use this skill when changing OmniStream's frontend. Before substantial work, read `references/theme-and-motion.md`, `references/component-playbook.md`, and `references/agent-setup.md`. The component playbook defines how to research, select, integrate, and verify the named external resources and every major OmniStream UI component.

## Product context

OmniStream is a cross-platform music discovery and listening workspace. It brings together a unified library, search across providers, playlists and blends, provider connections and imports, user audio uploads, and a persistent player. The UI should make provider availability and playback behavior understandable without pretending OmniStream owns provider audio streams.

The current frontend is a React 19 + Vite app in `client/`, styled with Tailwind CSS 4. Existing screen and component files are under `client/src/`. Keep the present API routes, auth behavior, provider constraints, upload rules, and player semantics intact unless the user explicitly asks to change them.

## Design direction

Blend three ideas:

- **Signal Room:** editorial, composed, deliberate layout; crisp typography; strong hierarchy; generous breathing room around key content.
- **Waveform Atlas:** subtle visual language for tracks, sources, availability, and cross-provider relationships; use source markers and waveform motifs to explain information.
- **Broadcast After Dark:** deep nighttime palette, luminous accents, restrained glow, and a little radio-energy in playback feedback.

The result should feel like a crafted music product, not a generic admin dashboard, a template landing page, or a neon visual-effects demo. Use motion and decoration sparingly and always in service of orientation or feedback.

## Repository workflow

1. Inspect the target page, relevant components, current styles, package dependencies, and existing behavior before editing.
2. Identify the specific user task and propose a small, reviewable scope. Preserve the app's existing product semantics and API calls.
3. Reuse and improve existing components where practical. Avoid adding dependencies unless they provide a clear, durable benefit; first check whether the repository already has the tool.
4. Make the page responsive, keyboard accessible, and usable with reduced motion. Keep focus states visible and controls labeled.
5. Avoid generic AI-site patterns: gradient blobs, excessive glass panels, random cards, oversized hero slogans, gratuitous animated backgrounds, and identical pill controls everywhere.
6. Keep provider identity recognizable but secondary to the track and action. Show honest states for preview-only, unavailable, demo, embed, and external playback.
7. Summarize files changed, behavior preserved, and any manual browser check the user should perform.

## Tool guidance

- **usehallmark.com:** use as a reference-finding and visual-inspiration step. Extract reusable principles—type hierarchy, layout, palette, density, interaction—not copied page layouts or branded assets.
- **21st.dev MCP:** discover candidate React patterns or components for a defined UI need. Check its current API and output; adapt to this project's React/Tailwind setup, accessibility, and design tokens. Do not add generated code blindly.
- **React Bits:** use as a catalog for isolated visual techniques. Prefer static or low-motion treatments; avoid effects that reduce text contrast, increase bundle size unnecessarily, or distract from listening tasks.
- **Motion (motion.dev):** consider for React-aware layout and state transitions. Before using it, verify the current package and API against official docs and check whether a dependency is already installed.
- **Anime.js:** consider for a small, imperative animation such as an audio meter or waveform accent. Use one animation system per interaction; do not layer it with Motion for the same element.
- **OpenCode, Cursor, Devin, and other agents:** ask the agent to read this skill and the theme reference first, inspect the existing page, present a short implementation plan, and work on one screen or component at a time. Agent-specific discovery/install steps vary; use each tool's current official docs rather than assuming `.agents/skills` is auto-loaded.

## Frontend-only boundary

This skill authorizes visual and frontend implementation only. Do not change Express routes, database schema or migrations, provider adapters, authorization rules, storage behavior, secrets, or deployment settings to make a component easier to integrate. Preserve frontend request URLs, payloads, auth headers, and callbacks. If the existing API cannot support a visual request, explain the limitation and ask before proposing backend work.

## Suggested first task

Start with the application shell: header, search, library/playlist layout, and persistent-player frame. Preserve data loading and callbacks. After visual review, refine track rows and source states, then dialogs and smaller responsive details.

## Ready-to-use prompt

> Read every file in `.agents/skills/omnistream-frontend-design/` before editing. Inspect the existing OmniStream frontend. Redesign only [name the screen/component] in the Signal Room + Waveform Atlas + Broadcast After Dark direction. Work frontend-only: preserve every API call, auth flow, upload behavior, provider constraint, playback behavior, and database/backend contract. First outline current structure and a concise plan. Research and inspect any Hallmark/21st.dev/React Bits/Motion/Anime.js candidate using current official docs; do not install blindly or expose credentials. Implement the smallest cohesive change. Verify production build, browser console/network, responsive widths, keyboard/focus, reduced motion, and the affected interaction. Report files, commands/results, behavior preserved, and limitations.
