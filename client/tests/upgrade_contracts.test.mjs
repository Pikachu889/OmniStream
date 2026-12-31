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
