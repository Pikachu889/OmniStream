import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildRecentBatchScopeKey,
  classifySuggestionMix,
  createRecentBatchRing,
  createSuggestionRaceFence,
  diffAliasUniqueSuggestions,
  mergePrioritizedExcludes,
  normalizeSuggestionItem,
} from '../src/lib/suggestions.js';
import {
  computeEmbedHostBounds,
  getProviderStageDimensions,
} from '../src/lib/embedBounds.js';
import {
  registerOverlay,
  resetOverlayStackForTests,
  subscribeOverlayStack,
} from '../src/lib/overlayStack.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFile(path.join(root, file), 'utf8');

test('Phase 27: refresh errors return before Home or contextual discovery advances the page', async () => {
  const [app, shelf] = await Promise.all([
    read('client/src/App.jsx'),
    read('client/src/components/SuggestionShelf.jsx'),
  ]);
  assert.match(app, /if \(refreshMeta\?\.status === 'error'\) \{[\s\S]*?return;\s*\}\s*recommendationsRotationRef\.current = nextRotation;\s*if \(refreshMeta\?\.next_page/);
  assert.match(shelf, /if \(incomingRefresh\?\.status === 'error'\) \{[\s\S]*?return;\s*\}\s*if \(incomingRefresh\?\.next_page/);
});

// ---------------------------------------------------------------------------
// 1. Suggestions State Helpers (Ring, Priority Excludes, Alias Diff, Mix, Fence)
// ---------------------------------------------------------------------------

test('Phase 27: normalizeSuggestionItem retains origin, relation, is_familiar_fallback, and context_grant', () => {
  const item = normalizeSuggestionItem({
    track: { provider: 'Spotify', external_id: 'sp1', title: 'Echoes', artists: ['Nova', 'Koda'] },
    reasons: [{ kind: 'similar', label: 'Similar artist' }],
    is_discovery: true,
    origin: 'external_similar',
    relation: 'similar_artist',
    is_familiar_fallback: false,
    context_grant: { sig: 'abc' },
  });
  assert.equal(item.track._kind, 'live');
  assert.equal(item.track.artists, 'Nova, Koda');
  assert.equal(item.origin, 'external_similar');
  assert.equal(item.relation, 'similar_artist');
  assert.equal(item.is_discovery, true);
  assert.equal(item.is_familiar_fallback, false);
  assert.deepEqual(item.context_grant, { sig: 'abc' });

  const fallback = normalizeSuggestionItem({
    track: { master_track_id: 9, title: 'Old Fav', artists: 'Mira' },
    origin: 'familiar_fallback',
  });
  assert.equal(fallback.is_familiar_fallback, true);
  assert.equal(fallback.origin, 'familiar_fallback');
});

test('Phase 27: createRecentBatchRing isolates scopes across viewer, surface, and context with bounded LRU', () => {
  const ring = createRecentBatchRing({ maxEntriesPerScope: 3, maxScopes: 2 });
  const kAHome = buildRecentBatchScopeKey('user-1', 'home', 'for-you');
  const kAArtist = buildRecentBatchScopeKey('user-1', 'artist', 'artist|nova');
  const kBHome = buildRecentBatchScopeKey('user-2', 'home', 'for-you');

  ring.record(kAHome, [
    { master_track_id: 1, title: 'One', artists: 'A' },
    { master_track_id: 2, title: 'Two', artists: 'A' },
    { master_track_id: 3, title: 'Three', artists: 'A' },
    { master_track_id: 4, title: 'Four', artists: 'A' },
  ]);
  // Bounded to maxEntriesPerScope = 3, most recent first
  assert.deepEqual(ring.getTracks(kAHome).map((t) => t.master_track_id), [4, 3, 2]);

  // Isolated by surface & viewer
  ring.record(kAArtist, [{ master_track_id: 10, title: 'Artist Pick', artists: 'Nova' }]);
  assert.deepEqual(ring.getTracks(kAHome).map((t) => t.master_track_id), [4, 3, 2]);
  assert.deepEqual(ring.getTracks(kBHome), []);

  // Adding a 3rd scope evicts oldest untouched scope (kAHome)
  ring.record(kBHome, [{ master_track_id: 20, title: 'User B', artists: 'B' }]);
  assert.deepEqual(ring.getTracks(kAHome), []);
  assert.deepEqual(ring.getTracks(kAArtist).map((t) => t.master_track_id), [10]);
  assert.deepEqual(ring.getTracks(kBHome).map((t) => t.master_track_id), [20]);

  // clearViewer removes only that viewer's scopes
  ring.clearViewer('user-1');
  assert.deepEqual(ring.getTracks(kAArtist), []);
  assert.deepEqual(ring.getTracks(kBHome).map((t) => t.master_track_id), [20]);

  ring.clearAll();
  assert.deepEqual(ring.getTracks(kBHome), []);
});

test('Phase 27: mergePrioritizedExcludes enforces seed > queue > view > recent priority and 100 cap', () => {
  const merged = mergePrioritizedExcludes({
    seedTracks: [{ master_track_id: 1, title: 'Seed Song', artists: 'A' }],
    queueTracks: [
      { master_track_id: 1, title: 'Seed Dupe', artists: 'A' },
      { master_track_id: 2, title: 'Queue Song', artists: 'B' },
    ],
    viewTracks: [
      { master_track_id: 2, title: 'Queue Dupe', artists: 'B' },
      { provider: 'YouTube', external_id: 'yt3', title: 'View Song', artists: 'C', duration_seconds: 180 },
    ],
    recentTracks: [
      { provider: 'Spotify', external_id: 'sp3', title: 'View Song (Official Audio)', artists: 'C', duration_seconds: 182 },
      { master_track_id: 4, title: 'Recent Song', artists: 'D' },
    ],
    max: 100,
  });

  assert.deepEqual(
    merged.map((d) => d.title),
    ['Seed Song', 'Queue Song', 'View Song', 'Recent Song']
  );

  // Strict 100-item ceiling preserving highest priority items first
  const huge = Array.from({ length: 80 }, (_, idx) => ({ master_track_id: idx + 100, title: `Q${idx}` }));
  const hugeRecent = Array.from({ length: 50 }, (_, idx) => ({ master_track_id: idx + 500, title: `R${idx}` }));
  const capped = mergePrioritizedExcludes({
    seedTracks: [{ master_track_id: 1, title: 'Top Seed' }],
    queueTracks: huge,
    recentTracks: hugeRecent,
    max: 150,
  });
  assert.equal(capped.length, 100);
  assert.equal(capped[0].master_track_id, 1);
  assert.equal(capped[1].master_track_id, 100);
  assert.equal(capped[99].master_track_id, 68 + 500 - 50); // R18 (1 + 80 + 19 = 100)
});

test('Phase 27: diffAliasUniqueSuggestions deduplicates aliases while preserving distinct versions', () => {
  const previous = [
    { track: { master_track_id: 1, title: 'Skyline', artists: 'Nova', duration_seconds: 200 } },
    { track: { provider: 'Spotify', external_id: 'sp2', title: 'Orbit', artists: 'Vega', duration_seconds: 210 } },
  ];
  const next = [
    { track: { master_track_id: 1, title: 'Skyline', artists: 'Nova', duration_seconds: 200 } }, // dupe
    { track: { provider: 'YouTube', external_id: 'yt2', title: 'Orbit (Remastered 2024)', artists: 'Vega', duration_seconds: 212 } }, // alias dupe
    { track: { provider: 'YouTube', external_id: 'yt3', title: 'Orbit (Live)', artists: 'Vega', duration_seconds: 215 } }, // distinct version -> NEW
    { track: { provider: 'Spotify', external_id: 'sp4', title: 'Pulse', artists: 'Koda', duration_seconds: 190 } }, // NEW
    { track: { provider: 'YouTube', external_id: 'yt4', title: 'Pulse', artists: 'Koda', duration_seconds: 192 } }, // dupe of sp4
  ];

  const diff = diffAliasUniqueSuggestions(next, previous);
  assert.equal(diff.hasNewItems, true);
  assert.equal(diff.newCount, 2);
  assert.deepEqual(diff.newItems.map((i) => i.track.title), ['Orbit (Live)', 'Pulse']);

  const noneNew = diffAliasUniqueSuggestions(previous, previous);
  assert.equal(noneNew.hasNewItems, false);
  assert.equal(noneNew.newCount, 0);
});

test('Phase 27: classifySuggestionMix distinguishes similar, same_artist, mixed, familiar_fallback, and empty', () => {
  assert.deepEqual(classifySuggestionMix([]), {
    mode: 'empty',
    similarCount: 0,
    sameArtistCount: 0,
    familiarFallbackCount: 0,
  });

  const onlySame = classifySuggestionMix([
    { track: { title: 'Track A', artists: 'Nova' }, origin: 'external_artist_catalog', relation: 'same_artist' },
    { track: { title: 'Track B', artists: 'Nova' }, origin: 'catalog_artist', relation: 'same_artist' },
  ], 'Nova');
  assert.equal(onlySame.mode, 'same_artist');
  assert.equal(onlySame.sameArtistCount, 2);
  assert.equal(onlySame.similarCount, 0);

  const onlySimilar = classifySuggestionMix([
    { track: { title: 'Track C', artists: 'Orion' }, origin: 'external_similar', relation: 'similar_artist' },
  ], 'Nova');
  assert.equal(onlySimilar.mode, 'similar');
  assert.equal(onlySimilar.similarCount, 1);

  const mixed = classifySuggestionMix([
    { track: { title: 'Track A', artists: 'Nova' }, relation: 'same_artist' },
    { track: { title: 'Track C', artists: 'Orion' }, relation: 'similar_artist' },
  ], 'Nova');
  assert.equal(mixed.mode, 'mixed');

  const fallback = classifySuggestionMix([
    { track: { title: 'Fav', artists: 'Old Band' }, is_familiar_fallback: true, origin: 'familiar_fallback' },
  ], 'Nova');
  assert.equal(fallback.mode, 'familiar_fallback');
  assert.equal(fallback.familiarFallbackCount, 1);

  // Fallback to artist-name comparison when explicit origin/relation omitted
  const inferredSame = classifySuggestionMix([
    { track: { title: 'Side B', artists: 'Nova' } },
  ], 'Nova');
  assert.equal(inferredSame.mode, 'same_artist');
});

test('Phase 27: extended createSuggestionRaceFence stays 2-arg compatible and rejects stale scope changes', () => {
  const fence = createSuggestionRaceFence();

  // Backward-compatible 2-arg usage
  const legacy = fence.next('artist|nova', 3);
  assert.equal(fence.isCurrent(legacy, 'artist|nova', 3), true);
  assert.equal(fence.isCurrent(legacy, 'artist|nova', 4), false);

  // Extended 3-arg scope fencing
  const scoped = fence.next('track|1', 5, { seedKey: 'mt:1', mode: 'track', accountScope: 'u1' });
  assert.equal(fence.isCurrent(scoped, 'track|1', 5, { seedKey: 'mt:1', mode: 'track', accountScope: 'u1' }), true);
  assert.equal(fence.isCurrent(scoped, 'track|1', 5, { seedKey: 'mt:2', mode: 'track', accountScope: 'u1' }), false);
  assert.equal(fence.isCurrent(scoped, 'track|1', 5, { seedKey: 'mt:1', mode: 'queue', accountScope: 'u1' }), false);
  assert.equal(fence.isCurrent(scoped, 'track|1', 5, { seedKey: 'mt:1', mode: 'track', accountScope: 'u2' }), false);
  assert.equal(fence.isCurrent(scoped, 'track|1', 5), false);
});

// ---------------------------------------------------------------------------
// 2. Embed Bounds, Clipping, Occluders, Z-Order & Overlay Stack Subscriber
// ---------------------------------------------------------------------------

test('Phase 27: getProviderStageDimensions provides bounded 16:9 and provider-specific heights', () => {
  const ytDesktop = getProviderStageDimensions({ platform: 'YouTube', expanded: false, containerWidth: 320 });
  assert.equal(ytDesktop.height, 180);
  assert.equal(ytDesktop.aspectRatio, '16 / 9');

  const ytTheater = getProviderStageDimensions({ platform: 'YouTube', expanded: true, containerWidth: 896 });
  assert.equal(ytTheater.height, 504);

  const ytTiny = getProviderStageDimensions({ platform: 'YouTube', expanded: false, containerWidth: 160 });
  assert.ok(ytTiny.height >= 120);

  assert.equal(getProviderStageDimensions({ platform: 'Spotify', expanded: false }).height, 152);
  assert.equal(getProviderStageDimensions({ platform: 'Spotify', expanded: true }).height, 352);
  assert.equal(getProviderStageDimensions({ platform: 'SoundCloud', expanded: false }).height, 166);
  assert.equal(getProviderStageDimensions({ platform: 'SoundCloud', expanded: true }).height, 220);
  assert.equal(getProviderStageDimensions({ platform: 'Local_Upload', expanded: false }).height, 84);
  assert.equal(getProviderStageDimensions({ platform: '' }).height, 96);
});

test('Phase 27: computeEmbedHostBounds clips cleanly against scroll pane, viewport, and occluders without stretching', () => {
  const viewport = { top: 0, left: 0, width: 1280, height: 800 };
  const scrollPane = { top: 100, left: 920, width: 340, height: 600 };

  // Fully visible desktop anchor
  const visible = computeEmbedHostBounds({
    anchorRect: { top: 120, left: 930, width: 320, height: 180 },
    scrollContainerRect: scrollPane,
    viewportRect: viewport,
    occluderRects: [{ top: 0, left: 0, width: 1280, height: 64 }, { top: 720, left: 0, width: 1280, height: 80 }],
  });
  assert.equal(visible.parked, false);
  assert.equal(visible.clipPath, 'none');
  assert.equal(visible.zIndex, 35);
  assert.equal(visible.height, 180);

  // Partially scrolled above scroll container top -> clips via inset without changing host height/width!
  const topClipped = computeEmbedHostBounds({
    anchorRect: { top: 60, left: 930, width: 320, height: 180 },
    scrollContainerRect: scrollPane,
    viewportRect: viewport,
  });
  assert.equal(topClipped.parked, false);
  assert.equal(topClipped.top, 60);
  assert.equal(topClipped.height, 180);
  assert.equal(topClipped.clipPath, 'inset(40px 0px 0px 0px round 10px)');

  // Overlapping bottom dock occluder trims bottom cleanly
  const dockClipped = computeEmbedHostBounds({
    anchorRect: { top: 600, left: 930, width: 320, height: 180 },
    scrollContainerRect: { top: 100, left: 920, width: 340, height: 700 },
    viewportRect: viewport,
    occluderRects: [{ top: 720, left: 0, width: 1280, height: 80 }],
  });
  assert.equal(dockClipped.parked, false);
  assert.equal(dockClipped.clipPath, 'inset(0px 0px 60px 0px round 10px)');

  // Completely scrolled out / below minimum visible height -> parks offscreen
  const parkedScroll = computeEmbedHostBounds({
    anchorRect: { top: -165, left: 930, width: 320, height: 180 },
    scrollContainerRect: scrollPane,
    viewportRect: viewport,
  });
  assert.equal(parkedScroll.parked, true);
  assert.equal(parkedScroll.reason, 'clipped_out');
  assert.equal(parkedScroll.left, -9999);

  // Blocking overlay (modal/menu/drawer) parks immediately
  const parkedOverlay = computeEmbedHostBounds({
    anchorRect: { top: 120, left: 930, width: 320, height: 180 },
    scrollContainerRect: scrollPane,
    viewportRect: viewport,
    hasBlockingOverlay: true,
  });
  assert.equal(parkedOverlay.parked, true);
  assert.equal(parkedOverlay.reason, 'blocking_overlay');

  // Z-index tiers: desktop 35, narrow panel 59, expanded theater 66
  assert.equal(computeEmbedHostBounds({
    anchorRect: { top: 120, left: 20, width: 320, height: 180 },
    viewportRect: { top: 0, left: 0, width: 390, height: 844 },
    isNarrowOverlayPanel: true,
  }).zIndex, 59);
  assert.equal(computeEmbedHostBounds({
    anchorRect: { top: 100, left: 200, width: 880, height: 495 },
    viewportRect: viewport,
    expanded: true,
  }).zIndex, 66);
});

test('Phase 27: subscribeOverlayStack notifies listeners on register, unregister, and reset', () => {
  resetOverlayStackForTests();
  const sizes = [];
  const unsubscribe = subscribeOverlayStack((size) => sizes.push(size));

  const rm1 = registerOverlay('menu-1');
  const rm2 = registerOverlay('dialog-1');
  rm2();
  rm1();
  unsubscribe();
  const rm3 = registerOverlay('after-unsub');
  rm3();

  assert.deepEqual(sizes, [1, 2, 1, 0]);
  resetOverlayStackForTests();
});

// ---------------------------------------------------------------------------
// 3. Wiring & Structural Contracts Across API, Suggestions, Home, Artist, Host
// ---------------------------------------------------------------------------

test('Phase 27: API and SuggestionShelf wire explicit forceRefresh, single in-flight guard, and truthful statuses', async () => {
  const [api, shelf, home, app, artist, np] = await Promise.all([
    read('client/src/api.js'),
    read('client/src/components/SuggestionShelf.jsx'),
    read('client/src/components/HomeView.jsx'),
    read('client/src/App.jsx'),
    read('client/src/components/ArtistView.jsx'),
    read('client/src/components/NowPlayingPanel.jsx'),
  ]);

  // api.js contracts
  assert.match(api, /export function refreshRecommendations\(/);
  assert.match(api, /\/api\/recommendations\/refresh/);
  assert.match(api, /body\.forceRefresh = true;/);
  assert.match(api, /body\.page = Math\.min\(Math\.max\(Math\.round\(Number\(payload\.page\)\), 0\), 50\)/);

  // SuggestionShelf explicit refresh guard & truthful status preservation
  assert.match(shelf, /if \(inFlightRef\.current\) return;/);
  assert.match(shelf, /pendingForceRefreshRef\.current = true;/);
  assert.match(shelf, /mergePrioritizedExcludes\(/);
  assert.match(shelf, /diffAliasUniqueSuggestions\(/);
  assert.match(shelf, /createRecentBatchRing\(/);
  assert.match(shelf, /suggestion-refresh-notice/);
  assert.match(shelf, /Retry in \$\{retryAfter\}s\./);
  assert.match(shelf, /Familiar pick/);
  assert.match(shelf, /More from \{seedArtistName\}/);

  // HomeView & App Home refresh wiring
  assert.match(home, /recommendationsRefreshNotice/);
  assert.match(home, /suggestion-refresh-notice/);
  assert.match(home, /Familiar pick/);
  assert.match(app, /const handleRefreshRecommendations = useCallback/);
  assert.match(app, /if \(recommendationsInFlightRef\.current\) return;/);
  assert.match(app, /await refreshRecommendations\(/);
  assert.match(app, /homeRecentRingRef\.current\?\.clearViewer/);
  assert.match(app, /const hasBlockingOverlay = Boolean\(anyOtherModalOpen \|\| driftOpen \|\| tabletDrawerOpen \|\| mobileMenuOpen\)/);

  // Background queue suggestions MUST NOT send forceRefresh automatically
  const bgStart = app.indexOf('backgroundQueueSuggestionsRef.current = [];');
  const bgEnd = app.indexOf('const handleReplaceUpcoming', bgStart);
  assert.ok(bgStart > 0 && bgEnd > bgStart);
  assert.doesNotMatch(app.slice(bgStart, bgEnd), /forceRefresh/);

  // ArtistView truthful More like vs More from headings
  assert.match(artist, /classifySuggestionMix/);
  assert.match(artist, /More like \$\{displayName\}/);
  assert.match(artist, /More from \$\{displayName\}/);
  assert.match(artist, /Additional tracks from this artist/);

  // NowPlayingPanel track-scoped contextKey & familiar fallback subtitle
  assert.match(np, /contextKey=\{trackContextKey\}/);
  assert.match(np, /similarFallbackLabel/);
});

test('Phase 27: PersistentPlayerHost & player.css enforce single-alert normal flow, inert parking, and no 340px legacy hacks', async () => {
  const [host, np, css] = await Promise.all([
    read('client/src/components/PersistentPlayerHost.jsx'),
    read('client/src/components/NowPlayingPanel.jsx'),
    read('client/src/styles/player.css'),
  ]);

  // PersistentPlayerHost: overlayStack subscriber, computeEmbedHostBounds, inert when parked
  assert.match(host, /subscribeOverlayStack/);
  assert.match(host, /computeEmbedHostBounds/);
  assert.match(host, /inert=\{parkedOffscreen \|\| undefined\}/);
  assert.match(host, /is-expanded/);

  // Zero duplicate autoplay/mute/stalled/fallback alerts inside PersistentPlayerHost overlay
  assert.doesNotMatch(host, /Resume playback/);
  assert.doesNotMatch(host, /No playable alternate source found/);
  assert.doesNotMatch(host, /Audio is muted unexpectedly in the player/);

  // Single normal-flow alert composition lives in NowPlayingPanel below .np-stage-anchor
  assert.match(np, /np-status-stack/);
  assert.match(np, /No playable alternate source found/);
  assert.match(np, /Resume playback/);
  assert.match(np, /Player audio appears muted unexpectedly/);
  assert.match(np, /getProviderStageDimensions/);

  // Legacy 340px offscreen CSS conflicts removed; expanded root host sizing fixed
  assert.doesNotMatch(css, /\.np-stage-slot\.is-hidden/);
  assert.doesNotMatch(css, /\.video-narrow-note/);
  assert.doesNotMatch(css, /@media\s*\(max-width:\s*340px\)/);
  assert.doesNotMatch(css, /\.right-panel\.is-closed\s*\{[^}]*left:\s*-9999px/);
  assert.match(css, /\.persistent-root-host\.is-expanded\s+\.spotify-frame/);
  assert.match(css, /\.persistent-root-host\.is-expanded\s+\.soundcloud-frame/);
  assert.match(css, /\.persistent-root-host\.is-expanded\s+\.video-frame/);
  assert.match(host, /onUnmute/);
  assert.doesNotMatch(host, /video-narrow-note/);
});

test('Phase 27 polish: 0-new-item force refresh is exhausted, parked host skips mediaLayerRef measure, and no duplicate Use Auto source button', async () => {
  const [shelf, host, np] = await Promise.all([
    read('client/src/components/SuggestionShelf.jsx'),
    read('client/src/components/PersistentPlayerHost.jsx'),
    read('client/src/components/NowPlayingPanel.jsx'),
  ]);

  // 1. SuggestionShelf: force refresh with 0 new items returns exhausted even if server returned updated
  const fnStart = shelf.indexOf('function buildRefreshNotice(');
  const fnEnd = shelf.indexOf('export default function SuggestionShelf(', fnStart);
  assert.ok(fnStart >= 0 && fnEnd > fnStart);
  const buildRefreshNoticeSrc = shelf.slice(fnStart, fnEnd);
  const buildRefreshNotice = new Function(`${buildRefreshNoticeSrc}; return buildRefreshNotice;`)();

  const updatedZero = buildRefreshNotice({ status: 'updated' }, { hasNewItems: false, newCount: 0 }, true);
  assert.deepEqual(updatedZero, {
    tone: 'exhausted',
    message: 'No more fresh picks are available for this context right now.',
    retryAfterSeconds: null,
    canRetry: false,
  });
  const updatedZeroReason = buildRefreshNotice(
    { status: 'updated', reason: 'Pool exhausted for this artist.' },
    { hasNewItems: false, newCount: 0 },
    true
  );
  assert.deepEqual(updatedZeroReason, {
    tone: 'exhausted',
    message: 'Pool exhausted for this artist.',
    retryAfterSeconds: null,
    canRetry: false,
  });

  // 2. PersistentPlayerHost: only measure mediaLayerRef when !effectivelyBlocked
  assert.match(
    host,
    /const mediaRect = !effectivelyBlocked\s*\?\s*mediaLayerRef\.current\?\.getBoundingClientRect\?\.\(\)\s*:\s*null;/
  );

  // 3. NowPlayingPanel: toolbar Use Auto source is gated off during error or fallbackExhausted
  assert.match(
    np,
    /\{preferredPlatform && unavailablePreferred && !error && !fallbackExhausted && onUseAutoSource && \(/
  );
  assert.doesNotMatch(
    np,
    /\{preferredPlatform && \(error \|\| unavailablePreferred\) && onUseAutoSource && \(/
  );
});
