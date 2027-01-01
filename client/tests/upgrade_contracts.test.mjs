import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFile(path.join(root, file), 'utf8');

test('player volume control does not claim unsupported Spotify volume and keeps keyboard-operable controls', async () => {
  const source = await read('client/src/components/AudioPlayer.jsx');
  assert.match(source, /isLocal\s*\|\|\s*\(hasEmbed\s*&&\s*\(platform === 'YouTube' \|\| platform === 'SoundCloud'\)\)/);
  assert.match(source, /Volume in Spotify \/ device/);
  assert.match(source, /type="range"[\s\S]*aria-label="Volume"/);
  assert.match(source, /aria-valuetext=\{muted \|\| effectiveVolume === 0 \? 'Muted'/);
  assert.match(source, /addEventListener\('wheel', handleWheel, \{ passive: false \}\)/);
});

test('search commits Enter outside IME composition and separates active keyboard choice from hover', async () => {
  const source = await read('client/src/components/SearchBar.jsx');
  assert.match(source, /isComposingRef/);
  assert.match(source, /e\.nativeEvent\?\.isComposing/);
  assert.match(source, /activeIdx/);
  assert.match(source, /hoverIdx/);
  assert.match(source, /onSubmitSearch/);
});

test('responsive player, dialogs, and main content account for narrow screens and safe areas', async () => {
  const [player, shell, dialogs, components] = await Promise.all([
    read('client/src/styles/player.css'),
    read('client/src/styles/shell.css'),
    read('client/src/styles/dialogs.css'),
    read('client/src/styles/components.css'),
  ]);
  assert.match(player, /@media \(max-width: 767px\)/);
  assert.match(player, /@media \(max-width: 360px\)/);
  assert.match(player, /env\(safe-area-inset-bottom\)/);
  assert.match(shell, /@media \(max-height: 480px\) and \(max-width: 900px\)/);
  assert.match(shell, /env\(safe-area-inset-left\)/);
  assert.match(dialogs, /max-height: calc\(100dvh/);
  assert.match(dialogs, /@media \(max-width: 420px\)/);
  assert.match(components, /@media \(pointer: coarse\)/);
});

test('drift checks are home/visibility gated and approvals reset on revision changes', async () => {
  const [app, modal] = await Promise.all([
    read('client/src/App.jsx'),
    read('client/src/components/PlaylistDriftModal.jsx'),
  ]);
  assert.match(app, /activeView !== 'home'/);
  assert.match(app, /document\.visibilityState !== 'visible'/);
  assert.match(app, /if \(driftInFlightRef\.current\) return/);
  assert.match(app, /anyOtherModalOpen \|\| stageExpanded/);
  assert.match(modal, /prevRevisionsRef/);
  assert.match(modal, /delete copy\[id\]/);
  assert.match(modal, /approvedRevisionByLink\[link\.link_id\] !== link\.revision/);
  assert.match(modal, /idempotency_key: idempotencyKey/);
});

test('stats refreshes avoid same-lane overlap and local polls retain provider counts', async () => {
  const app = await read('client/src/App.jsx');
  assert.match(app, /if \(inFlightRef\.current\) return/);
  assert.match(app, /document\.visibilityState === 'visible'/);
  assert.match(app, /runStatsBatch\(batch, \{ includeReported: false \}\)/);
  assert.match(app, /\(existingReported \|\| incomingReported \|\| \[\]\)/);
  assert.match(app, /existingReported \|\| \[\]/);
});

test('search result entity buttons drill into the selected provider entity', async () => {
  const view = await read('client/src/components/SearchResultsView.jsx');
  assert.match(view, /artist_results\.length > 0/);
  assert.match(view, /album_results\.length > 0/);
  assert.match(view, /channel_results\.length > 0/);
  assert.match(view, /onOpenEntity\(entityPayload\)/);
  assert.match(view, /provider_status/);
});

test('sidebar rail controls expose expansion state and the mobile drawer has responsive navigation affordances', async () => {
  const [sidebar, shell] = await Promise.all([
    read('client/src/components/LibrarySidebar.jsx'),
    read('client/src/styles/shell.css'),
  ]);
  assert.match(sidebar, /aria-label=\{toggleLabel\}/);
  assert.match(sidebar, /aria-expanded=\{toggleExpanded\}/);
  assert.match(sidebar, /aria-controls="library-sidebar"/);
  assert.match(sidebar, /const isDrawerMode = isTablet \|\| isMobile/);
  assert.match(sidebar, /const isModalDrawer = isDrawerMode && drawerOpen/);
  assert.match(sidebar, /aria-modal=\{isModalDrawer \? 'true' : undefined\}/);
  assert.match(sidebar, /role=\{isModalDrawer \? 'dialog' : undefined\}/);
  assert.match(sidebar, /if \(!isModalDrawer\) return undefined;[\s\S]*?addEventListener\('keydown', containTabFocus\)/);
  assert.match(sidebar, /aria-label="Close library drawer"/);
  assert.match(sidebar, /sidebar-backdrop/);
  assert.match(shell, /@media \(max-width: 1023px\)[\s\S]*?\.library-sidebar\.is-drawer-open/);
  assert.match(shell, /@media \(max-width: 767px\)[\s\S]*?\.library-sidebar\.is-drawer-open/);
  assert.match(shell, /\.library-sidebar:not\(\.is-drawer-open\) \{\s*display: none;/);
  assert.match(shell, /width: min\(296px, 86vw\)/);
});

test('automatic track-end routing rejects stale events and requires the current audio owner', async () => {
  const app = await read('client/src/App.jsx');
  const start = app.indexOf('onTrackEnded={(eventIdentity, eventSourceGen, eventFence) => {');
  const end = app.indexOf('\n        onPlaybackStateChange=', start);
  assert.ok(start >= 0 && end > start, 'track-ended handler must exist');
  const handler = app.slice(start, end);
  assert.match(handler, /eventSourceGen !== playSessionRef\.current\.sessionId/);
  assert.match(handler, /eventIdentity !== playbackIdentityRef\.current/);
  assert.match(handler, /!ownershipRef\.current\?\.isAudioOwner\?\.\(\)/);
  assert.match(handler, /eventFence\.ownerEpoch !== ownershipRef\.current\.getCursor\(\)\.ownerEpoch/);
  assert.match(handler, /handledEndKeysRef\.current\.has\(fenceKey\)/);
  assert.match(handler, /handledEndKeysRef\.current\.add\(fenceKey\)/);
  assert.match(handler, /handleStepQueue\(1, true, true\)/);

  assert.match(app, /window\.addEventListener\('pagehide', handlePageHide\)/);
  assert.match(app, /flushOccurrenceSync\(\{ force: true, keepalive: true \}\)/);
  assert.match(app, /ownershipRef\.current\?\.yieldOwnership\(\)/);

  const manualNextStart = app.indexOf('async function handleStepQueue(');
  const manualNextEnd = app.indexOf('\n  async function ', manualNextStart + 10);
  const stepHandler = app.slice(manualNextStart, manualNextEnd);
  assert.match(stepHandler, /flushOutgoingOccurrence\(\);[\s\S]*?sendPlaybackFeedback\('completed'/);
  assert.match(stepHandler, /flushOutgoingOccurrence\(\);[\s\S]*?sendPlaybackFeedback\('skipped'/);

  const playbackToggleStart = app.indexOf('async function togglePlayback()');
  const playbackToggleEnd = app.indexOf('\n  async function ', playbackToggleStart + 10);
  const toggleHandler = app.slice(playbackToggleStart, playbackToggleEnd);
  assert.match(toggleHandler, /flushOccurrenceSync\(\{ force: true \}\);[\s\S]*?setIsPlaying\(false\)/);
});

test('artist discography pagination deduplicates items added in the same response page', async () => {
  const artist = await read('client/src/components/ArtistView.jsx');
  const mergeStart = artist.indexOf('const seen = new Set(prev.map((t) => getTrackKey(t)))');
  const mergeEnd = artist.indexOf('\n      });', mergeStart);
  assert.ok(mergeStart >= 0 && mergeEnd > mergeStart, 'append merge must keep a stable track-key set');
  const merge = artist.slice(mergeStart, mergeEnd);
  assert.match(merge, /seen\.add\(getTrackKey\(t\)\)/,
    'every accepted page item must be added to the set before the next item is checked');
});
