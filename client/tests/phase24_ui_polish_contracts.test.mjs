import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  acquireBodyScrollLock,
  getBodyScrollLockCount,
  getOverlayStackSize,
  getTopOverlayId,
  isTopOverlay,
  registerOverlay,
  resetOverlayStackForTests,
} from '../src/lib/overlayStack.js';
import {
  formatCatalogDuration,
  formatCatalogMilliseconds,
  formatDuration,
} from '../src/lib/format.js';
import {
  createStatsPoller,
  LOCAL_ACTIVE_INTERVAL_MS,
} from '../src/lib/statsPoller.js';
import {
  createAdapterFence,
  createPlaybackMachineState,
  reducePlaybackState,
  resolveUnifiedPlaybackStatus,
} from '../src/lib/playbackStateMachine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFile(path.join(root, file), 'utf8');

test('Phase 24: overlayStack enforces LIFO topmost Escape handling and ref-counted body scroll lock', () => {
  resetOverlayStackForTests();
  const fakeDoc = { body: { style: { overflow: 'auto' } } };

  const unreg1 = registerOverlay('dialog-a');
  assert.equal(getOverlayStackSize(), 1);
  assert.equal(isTopOverlay('dialog-a'), true);

  const unreg2 = registerOverlay('menu-b');
  assert.equal(getOverlayStackSize(), 2);
  assert.equal(getTopOverlayId(), 'menu-b');
  assert.equal(isTopOverlay('dialog-a'), false);
  assert.equal(isTopOverlay('menu-b'), true);

  unreg2();
  assert.equal(getTopOverlayId(), 'dialog-a');
  assert.equal(isTopOverlay('dialog-a'), true);
  unreg1();
  assert.equal(getOverlayStackSize(), 0);

  // Ref-counted body scroll lock
  const rel1 = acquireBodyScrollLock(fakeDoc);
  assert.equal(fakeDoc.body.style.overflow, 'hidden');
  assert.equal(getBodyScrollLockCount(), 1);

  const rel2 = acquireBodyScrollLock(fakeDoc);
  assert.equal(getBodyScrollLockCount(), 2);
  assert.equal(fakeDoc.body.style.overflow, 'hidden');

  rel1();
  assert.equal(getBodyScrollLockCount(), 1);
  assert.equal(fakeDoc.body.style.overflow, 'hidden', 'must stay locked while another overlay holds a lock');

  // Double-release is a no-op
  rel1();
  assert.equal(getBodyScrollLockCount(), 1);

  rel2();
  assert.equal(getBodyScrollLockCount(), 0);
  assert.equal(fakeDoc.body.style.overflow, 'auto', 'must restore original overflow when last lock releases');
});

test('Phase 24: nullable catalog duration helpers return fallback for unknown while elapsed 0:00 stays valid', () => {
  // Valid elapsed playback clock
  assert.equal(formatDuration(0), '0:00');
  assert.equal(formatDuration(65), '1:05');

  // Catalog duration rejects null, undefined, empty, <= 0, non-finite
  for (const invalid of [null, undefined, '', 0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(formatCatalogDuration(invalid), '');
    assert.equal(formatCatalogDuration(invalid, '—'), '—');
    assert.equal(formatCatalogMilliseconds(invalid), '');
    assert.equal(formatCatalogMilliseconds(invalid, '—'), '—');
  }

  assert.equal(formatCatalogDuration(185), '3:05');
  assert.equal(formatCatalogDuration('240', '—'), '4:00');
  assert.equal(formatCatalogMilliseconds(185000), '3:05');
  assert.equal(formatCatalogMilliseconds(1000, '—'), '0:01');
});

test('Phase 24: statsPoller tracks separate active dynamic resolved source alongside primary track aggregate', () => {
  let clock = 5_000_000;
  const dispatched = [];
  const poller = createStatsPoller({
    now: () => clock,
    random: () => 0.5,
    onDispatch: (lane, batch) => {
      dispatched.push({ lane, keys: batch.map((b) => b.key), active: batch.filter((b) => b.isActive).map((b) => b.key) });
    },
  });

  poller.setActiveTrack({ master_track_id: 10, title: 'Catalog Song' });
  poller.setActiveDynamicTarget({ platform: 'YouTube', external_track_id: 'dQw4w9WgXcQ' });

  poller.tick();
  assert.equal(dispatched.length, 2);
  assert.deepEqual(dispatched[0].active.sort(), ['live:YouTube:dQw4w9WgXcQ', 'local:10']);
  assert.deepEqual(dispatched[1].active.sort(), ['live:YouTube:dQw4w9WgXcQ', 'local:10']);

  poller.recordSuccess('local', { counts: [] }, { requestedKeys: ['local:10', 'live:YouTube:dQw4w9WgXcQ'] });
  poller.recordSuccess('reported', { counts: [] }, { requestedKeys: ['local:10', 'live:YouTube:dQw4w9WgXcQ'] });

  // Both primary and dynamic alternate refresh at active cadence
  dispatched.length = 0;
  clock += LOCAL_ACTIVE_INTERVAL_MS;
  poller.tick();
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].lane, 'local');
  assert.deepEqual(dispatched[0].keys.sort(), ['live:YouTube:dQw4w9WgXcQ', 'local:10']);

  // Local_Upload or matching primary live key never creates duplicate dynamic target
  poller.setActiveDynamicTarget({ platform: 'Local_Upload', external_track_id: '99' });
  dispatched.length = 0;
  clock += LOCAL_ACTIVE_INTERVAL_MS;
  poller.tick();
  assert.deepEqual(dispatched[0].keys, ['local:10']);
});

test('Phase 24: unified playback status helper stays truthful and consistent across dock and inspector', () => {
  assert.equal(resolveUnifiedPlaybackStatus({ track: null }).text, 'Choose a track to start listening.');
  assert.equal(
    resolveUnifiedPlaybackStatus({
      track: { title: 'Test' },
      stream: { platform: 'YouTube', embed_url: 'https://www.youtube.com/embed/abc' },
      hasEmbed: true,
      observedState: 'playing',
      platformLabel: 'YouTube',
    }).text,
    'Playing · YouTube'
  );
  assert.equal(
    resolveUnifiedPlaybackStatus({
      track: { title: 'Test' },
      stream: { platform: 'YouTube', embed_url: 'https://www.youtube.com/embed/abc' },
      hasEmbed: true,
      supportsVolume: true,
      unexpectedMute: true,
      observedState: 'playing',
      platformLabel: 'YouTube',
    }).tone,
    'is-warn'
  );

  // Seek ACK moves confirmed position without changing playing/error status or listen evidence
  const fence = createAdapterFence({ playbackIdentity: 't1|YouTube|abc', sourceGeneration: 2, ownerEpoch: 1 });
  const initial = createPlaybackMachineState({ requestedPlaying: false, observedState: 'paused', platform: 'YouTube', fence });
  const afterSeek = reducePlaybackState(initial, {
    type: 'PROGRESS_SAMPLE',
    sample: { positionSeconds: 45, durationSeconds: 180, seekAck: true, fence },
    currentFence: fence,
    isAudioOwner: true,
  });
  assert.equal(afterSeek.confirmedPositionSeconds, 45);
  assert.equal(afterSeek.observedState, 'paused');
});

test('Phase 24: canonical Profile -> Atlas navigation, accessible header menus, and clean mobile nav', async () => {
  const [header, sidebar, app, home] = await Promise.all([
    read('client/src/components/ShellHeader.jsx'),
    read('client/src/components/LibrarySidebar.jsx'),
    read('client/src/App.jsx'),
    read('client/src/components/HomeView.jsx'),
  ]);

  // No duplicate Atlas triggers in header, sidebar, or mobile bottom nav
  assert.doesNotMatch(header, /header-atlas-btn/);
  assert.doesNotMatch(sidebar, /atlas-row-tile|onNavigateAtlas/);
  assert.doesNotMatch(app, /mobile-nav-atlas/);

  // Legacy activeView === 'atlas' still works
  assert.match(app, /activeView === 'atlas'/);

  // Accessible header disclosure menus registered with overlayStack
  assert.match(header, /aria-haspopup="menu"/);
  assert.match(header, /registerOverlay/);
  assert.match(header, /isTopOverlay/);
  assert.match(header, /Blend/);
  assert.match(header, /Upload/);
  assert.match(header, /Sync/);
  assert.match(header, /Sign out/);

  // LibrarySidebar removes duplicate Blend trigger in header while keeping drawer/ARIA invariants
  assert.doesNotMatch(sidebar, /Create a blend playlist/);
  assert.match(sidebar, /aria-controls="library-sidebar"/);
  assert.match(sidebar, /containTabFocus/);

  // Clean 5-item mobile nav + accessible More sheet
  assert.match(app, /id="mobile-more-sheet"/);
  assert.match(app, /mobile-sheet-backdrop/);
  assert.match(app, /Profile &amp; Atlas/);
  assert.doesNotMatch(home, /aria-label="Import or export playlists"/);
});

test('Phase 24: dock owns transport/volume/scrubber while inspector owns source/credits/notes, and seek is fence-protected', async () => {
  const [dock, inspector, host, app] = await Promise.all([
    read('client/src/components/AudioPlayer.jsx'),
    read('client/src/components/NowPlayingPanel.jsx'),
    read('client/src/components/PersistentPlayerHost.jsx'),
    read('client/src/App.jsx'),
  ]);

  // Dock removes duplicates & keeps unified status + seek/read-only progress
  assert.doesNotMatch(dock, /id="preferred-platform"/);
  assert.doesNotMatch(dock, /md:hidden/);
  assert.doesNotMatch(dock, /Toggle Lyrics panel/);
  assert.match(dock, /dock-seek-slider/);
  assert.match(dock, /dock-progress-readonly/);
  assert.match(dock, /resolveUnifiedPlaybackStatus/);

  // Inspector removes duplicate shuffle/repeat/volume slider
  assert.doesNotMatch(inspector, /id="np-volume-slider"/);
  assert.doesNotMatch(inspector, /Shuffle on/);
  assert.doesNotMatch(inspector, /Repeat one/);
  assert.match(inspector, /id="np-preferred-platform"/);
  assert.match(inspector, /resolveUnifiedPlaybackStatus/);

  // Fence-protected seekTo in PersistentPlayerHost and every adapter
  assert.match(host, /function isCommandFenceMatch/);
  assert.match(host, /seekTo\(targetSeconds, commandFence\)/);
  assert.match(host, /SC\.Widget\.Events\.SEEK/);
  assert.match(host, /typeof controller\.seek !== 'function'/);
  assert.match(host, /onSeekCapabilityChange/);
  assert.match(app, /const handleSeek = useCallback/);
  assert.match(app, /playerRef\.current\?\.seekTo\?\.\(clamped, currentFence\)/);
});

test('Phase 24: TrackStatsBadge matches exact provider+ID without substitution and labels comparisons', async () => {
  const badge = await read('client/src/components/ui/TrackStatsBadge.jsx');
  assert.match(badge, /canonicalizeProviderId/);
  assert.match(badge, /matchesExactSource/);
  assert.match(badge, /Comparison · other providers/);
  assert.match(badge, /is-active-source/);
  assert.match(badge, /local_listens/);
});

test('Phase 24: ProfilePage gates overlap note and demotes plays_with_known_time to incomplete-coverage detail', async () => {
  const profile = await read('client/src/components/ProfilePage.jsx');
  assert.match(profile, /summedProviderDistinct > \(Number\(summary\.total\.distinct_songs\) \|\| 0\)/);
  assert.match(profile, /kpi-coverage-detail/);
  assert.match(profile, /table-coverage-detail/);
  // Must NOT keep plays_with_known_time as an always-on KPI card / table column
  const metricsStart = profile.indexOf('const HISTORY_METRICS = [');
  const metricsEnd = profile.indexOf('];', metricsStart);
  const metricsBlock = profile.slice(metricsStart, metricsEnd);
  assert.doesNotMatch(metricsBlock, /plays_with_known_time/);
});

test('Phase 24: ArtistView never substitutes Live for unknown catalog durations and dialogs/menus use portals & single scroll owner', async () => {
  const [artist, contextMenu, dialog, tokens, shell, components, dialogsCss] = await Promise.all([
    read('client/src/components/ArtistView.jsx'),
    read('client/src/components/ui/ContextMenu.jsx'),
    read('client/src/components/ui/Dialog.jsx'),
    read('client/src/styles/tokens.css'),
    read('client/src/styles/shell.css'),
    read('client/src/styles/components.css'),
    read('client/src/styles/dialogs.css'),
  ]);

  assert.doesNotMatch(artist, /: 'Live'/);
  assert.match(artist, /formatCatalogDuration/);
  assert.match(artist, /formatCatalogMilliseconds/);

  assert.match(contextMenu, /createPortal/);
  assert.match(contextMenu, /registerOverlay/);
  assert.match(dialog, /acquireBodyScrollLock/);
  assert.match(dialog, /isTopOverlay/);

  // CSS tokens, containment, container query, single dialog scroll owner, .btn-danger, focus-visible
  assert.match(tokens, /--shell-footer-clearance:/);
  assert.doesNotMatch(shell, /overflow-x:\s*clip/);
  assert.match(shell, /container-name:\s*center-stage/);
  assert.match(components, /@container center-stage/);
  assert.match(components, /\.btn-danger\s*\{/);
  assert.match(components, /\.track-index-cell:has\(input\[type="checkbox"\]\)/);
  assert.doesNotMatch(components, /\.chip-row\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(dialogsCss, /\.field:focus-visible/);
  assert.doesNotMatch(dialogsCss, /\.field:focus\s*\{\s*outline:\s*none;/);
  assert.match(dialogsCss, /\.dialog-backdrop\s*\{[^}]*overflow:\s*hidden;/);

  const [atlasView, playerCss] = await Promise.all([
    read('client/src/components/ListeningAtlasView.jsx'),
    read('client/src/styles/player.css'),
  ]);
  assert.match(atlasView, /className="atlas-map-card"[^>]*hidden=\{paneMode === 'ledger'\}/);
  assert.match(playerCss, /@media\s*\(max-width:\s*767px\)[\s\S]*?\.dock-actions\s*\{[^}]*grid-column:\s*auto;/);
});
