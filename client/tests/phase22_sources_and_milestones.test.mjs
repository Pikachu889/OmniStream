import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSourceDiscoveryKey,
  buildSourceDiscoveryPayload,
  createSourceDiscoveryCache,
  deriveSourceDropdownOptions,
  isMatchedAvailableSource,
  SOURCE_CACHE_MISS_TTL_MS,
  SOURCE_CACHE_POSITIVE_TTL_MS,
} from '../src/lib/sourceDiscovery.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFile(path.join(root, file), 'utf8');

test('Phase 22: sourceDiscovery normalized identity key and request payload', () => {
  assert.equal(buildSourceDiscoveryKey({ master_track_id: 42 }), 'mt:42');
  assert.equal(buildSourceDiscoveryKey({ master_track_id: '42', title: 'Ignored' }), 'mt:42');
  assert.equal(
    buildSourceDiscoveryKey({ isrc: 'usrc17607839', provider: 'Spotify', external_id: 'abc' }),
    'isrc:USRC17607839'
  );
  assert.equal(
    buildSourceDiscoveryKey({ provider: 'YouTube', external_id: 'dQw4w9WgXcQ', title: 'Song' }),
    'live:YouTube:dQw4w9WgXcQ'
  );
  assert.equal(
    buildSourceDiscoveryKey({ title: '  Neon  Echo ', artists: ['A', 'B'], duration_seconds: 181 }),
    'meta:neon echo|a, b|182000'
  );
  assert.equal(buildSourceDiscoveryKey(null), '');

  assert.deepEqual(buildSourceDiscoveryPayload({ master_track_id: '42' }), { master_track_id: 42 });
  assert.deepEqual(
    buildSourceDiscoveryPayload({
      _kind: 'live',
      title: 'Midnight Signal',
      artists: 'Artist One, Artist Two',
      duration_seconds: 210,
      isrc: 'US1234567890',
      provider: 'Spotify',
      external_id: '0123456789abcdefghijkl',
      canonical_url: 'https://open.spotify.com/track/0123456789abcdefghijkl',
    }),
    {
      track: {
        title: 'Midnight Signal',
        artists: ['Artist One', 'Artist Two'],
        duration_ms: 210000,
        isrc: 'US1234567890',
        provider: 'Spotify',
        external_id: '0123456789abcdefghijkl',
        canonical_url: 'https://open.spotify.com/track/0123456789abcdefghijkl',
      },
    }
  );
});

test('Phase 22: sourceDiscovery bounded viewer+track LRU cache honors positive/miss TTLs and never caches errors', () => {
  const cache = createSourceDiscoveryCache({ maxEntries: 2 });
  const t0 = 1_000_000;

  const positive = {
    identity_key: 'mt:1',
    default_platform: 'Spotify',
    sources: [{ platform: 'Spotify', status: 'default', available: true, is_available: true }],
  };
  const miss = {
    identity_key: 'mt:2',
    default_platform: '',
    sources: [],
  };

  assert.equal(cache.set('user-1', 'mt:err', { error: 'boom' }, t0), false, 'errors must never be cached');
  assert.equal(cache.set('user-1', 'mt:err2', { status: 'error' }, t0), false, 'error status must never be cached');
  assert.equal(
    cache.set(
      'user-1',
      'mt:partial-err',
      {
        identity_key: 'mt:partial-err',
        default_platform: 'Spotify',
        sources: [{ platform: 'Spotify', status: 'default', available: true, is_available: true }],
        providers: {
          Spotify: { status: 'default', available: true },
          YouTube: { status: 'error', available: false, reason: 'timeout' },
        },
      },
      t0
    ),
    false,
    'HTTP 200 partial responses with any provider error must never be cached'
  );
  assert.equal(cache.size, 0);

  assert.equal(cache.set('user-1', 'mt:1', positive, t0), true);
  assert.equal(cache.set('user-2', 'mt:1', miss, t0), true);
  assert.equal(cache.size, 2);

  // Viewer isolation
  assert.equal(cache.get('user-1', 'mt:1', t0 + 1000)?.sources.length, 1);
  assert.equal(cache.get('user-2', 'mt:1', t0 + 1000)?.sources.length, 0);
  assert.equal(cache.get('guest', 'mt:1', t0 + 1000), null);

  // Refresh LRU order: touching user-1::mt:1 makes user-2::mt:1 the oldest
  assert.ok(cache.get('user-1', 'mt:1', t0 + 2000));
  assert.equal(cache.set('user-1', 'mt:3', miss, t0 + 3000), true);
  assert.equal(cache.size, 2);
  assert.ok(cache.get('user-1', 'mt:1', t0 + 4000), 'recently used entry stays cached');
  assert.equal(cache.get('user-2', 'mt:1', t0 + 4000), null, 'least recently used entry evicted');

  // TTLs: miss expires at 30s, positive stays until 5 min
  assert.equal(cache.get('user-1', 'mt:3', t0 + 3000 + SOURCE_CACHE_MISS_TTL_MS - 1) != null, true);
  assert.equal(cache.get('user-1', 'mt:3', t0 + 3000 + SOURCE_CACHE_MISS_TTL_MS), null);
  assert.equal(cache.get('user-1', 'mt:1', t0 + SOURCE_CACHE_POSITIVE_TTL_MS - 1) != null, true);
  assert.equal(cache.get('user-1', 'mt:1', t0 + SOURCE_CACHE_POSITIVE_TTL_MS), null);

  // clearViewer / clear
  cache.set('user-1', 'mt:10', positive, t0);
  cache.set('user-2', 'mt:10', positive, t0);
  cache.clearViewer('user-1');
  assert.equal(cache.get('user-1', 'mt:10', t0), null);
  assert.ok(cache.get('user-2', 'mt:10', t0));
  cache.clear();
  assert.equal(cache.size, 0);
});

test('Phase 22: deriveSourceDropdownOptions exposes ONLY matched/default available sources', () => {
  assert.equal(isMatchedAvailableSource({ platform: 'Spotify', status: 'default', available: true }), true);
  assert.equal(isMatchedAvailableSource({ platform: 'YouTube', status: 'matched', is_available: true }), true);
  assert.equal(isMatchedAvailableSource({ platform: 'SoundCloud', status: 'unavailable', available: false }), false);
  assert.equal(isMatchedAvailableSource({ platform: 'SoundCloud', status: 'error', available: true }), false);

  const readyResult = deriveSourceDropdownOptions({
    discovery: {
      status: 'ready',
      defaultPlatform: 'Spotify',
      sources: [
        { platform: 'Spotify', status: 'default', available: true, is_available: true },
        { platform: 'YouTube', status: 'matched', available: true, is_available: true },
        { platform: 'SoundCloud', status: 'unavailable', available: false, is_available: false },
      ],
      providers: {
        Spotify: { status: 'default', available: true },
        YouTube: { status: 'matched', available: true },
        SoundCloud: { status: 'unavailable', available: false, reason: 'provider_unconfigured' },
      },
    },
    fallbackSources: [{ platform: 'SoundCloud', is_available: true }],
    preferredPlatform: 'SoundCloud',
  });

  assert.deepEqual(readyResult.options.map((o) => o.platform), ['Spotify', 'YouTube']);
  assert.equal(readyResult.defaultPlatform, 'Spotify');
  assert.equal(readyResult.unavailablePreferred, true);
  assert.deepEqual(readyResult.unavailableProviders, [
    { platform: 'SoundCloud', status: 'unavailable', reason: 'provider_unconfigured' },
  ]);

  // Empty discovery result never injects hardcoded platforms
  const emptyResult = deriveSourceDropdownOptions({
    discovery: { status: 'ready', defaultPlatform: '', sources: [], providers: {} },
    fallbackSources: [{ platform: 'Spotify', is_available: true }],
  });
  assert.deepEqual(emptyResult.options, []);
  assert.equal(emptyResult.defaultPlatform, '');
});

test('Phase 22: App.jsx decouples source discovery from playback generation, wires real-event evidence telemetry, and fences milestones', async () => {
  const [app, api, session] = await Promise.all([
    read('client/src/App.jsx'),
    read('client/src/api.js'),
    read('client/src/lib/playbackSession.js'),
  ]);

  // API endpoints
  assert.match(api, /export function discoverPlaybackSources\(/);
  assert.match(api, /\/api\/tracks\/playback\/sources/);
  assert.match(api, /occurrence_id/);
  assert.match(api, /from_platform/);
  assert.match(api, /export function startPlaybackEvidence\(/);
  assert.match(api, /\/api\/history\/evidence\/start/);
  assert.match(api, /export function checkpointPlaybackEvidence\(/);
  assert.match(api, /\/api\/history\/evidence\/checkpoint/);
  assert.match(api, /export function stopPlaybackEvidence\(/);
  assert.match(api, /\/api\/history\/evidence\/stop/);
  assert.match(api, /record_view=1/);

  // Tokens never persisted to localStorage
  assert.doesNotMatch(session, /context_grant|source_intent_token|lease_token/);

  // Source discovery effect depends on track discovery key + viewer, NOT playSessionRef.current.sessionId
  const discoveryStart = app.indexOf('const activeTrackDiscoveryKey = useMemo(');
  const discoveryEnd = app.indexOf('}, [activeTrackDiscoveryKey, currentUserId, authToken]);', discoveryStart);
  assert.ok(discoveryStart >= 0 && discoveryEnd > discoveryStart, 'independent source discovery effect must exist');
  const discoveryBlock = app.slice(discoveryStart, discoveryEnd);
  assert.doesNotMatch(discoveryBlock, /playSessionRef\.current\.sessionId/);
  assert.match(discoveryBlock, /sourceDiscoveryCacheRef\.current\.get\(viewerKey, activeTrackDiscoveryKey\)/);
  assert.match(discoveryBlock, /sourceDiscoveryAbortRef\.current\?\.abort\(\)/);
  assert.match(discoveryBlock, /discoverPlaybackSources\(payload, authToken, controller\.signal\)/);

  // Real-event-only evidence telemetry (no synthetic setInterval for evidence)
  assert.match(app, /const EVIDENCE_CHECKPOINT_DELTA_MS = 10_000/);
  assert.match(app, /info\.adapterPlaying === true/);
  assert.match(app, /ownershipRef\.current\?\.isAudioOwner\?\.\(\)/);
  assert.match(app, /sendEvidenceStart\(res\.state, info\)/);
  assert.match(app, /sendEvidenceCheckpoint\(res\.state, info\)/);
  assert.match(app, /sendEvidenceStopRef\.current\?\.\(occurrenceRef\.current, 'pause'/);
  assert.match(app, /sendEvidenceStopRef\.current\?\.\(occurrenceRef\.current, 'end'/);
  assert.match(app, /sendEvidenceStopRef\.current\?\.\(occurrenceRef\.current, 'switch', \{ measuredDeltaMs: 0, keepalive: true \}\)/);

  // Evidence delta resets on start/stop, stop-while-starting marks status, and providerChanged restarts lease
  const startFnStart = app.indexOf('const sendEvidenceStart = useCallback(');
  const startFnEnd = app.indexOf('const sendEvidenceCheckpoint = useCallback(', startFnStart);
  const startFnBlock = app.slice(startFnStart, startFnEnd);
  assert.match(startFnBlock, /occ\.pendingEvidenceDeltaMs\s*=\s*0/);

  const stopFnStart = app.indexOf('const sendEvidenceStop = useCallback(');
  const stopFnEnd = app.indexOf('sendEvidenceStopRef.current = sendEvidenceStop;', stopFnStart);
  const stopFnBlock = app.slice(stopFnStart, stopFnEnd);
  assert.match(
    stopFnBlock,
    /if \(!occ\.evidenceLeaseToken\) \{\s*if \(occ\.evidenceStarting\) \{\s*occ\.evidenceLeaseStatus = action === 'pause' \? 'paused' : 'stopped';\s*\}\s*occ\.pendingEvidenceDeltaMs = 0;\s*return;\s*\}/
  );
  assert.doesNotMatch(stopFnBlock, /if \(action === 'end'\) \{\s*occ\.pendingEvidenceDeltaMs = 0;\s*\}/);
  assert.match(stopFnBlock, /occ\.evidenceCheckpointInFlight = false;\s*occ\.pendingEvidenceDeltaMs = 0;/);

  const progressStart = app.indexOf('const handlePlaybackProgress = useCallback(');
  const progressEnd = app.indexOf('const handleSeekApplied = useCallback(', progressStart);
  const progressBlock = app.slice(progressStart, progressEnd);
  assert.match(
    progressBlock,
    /res\.state\.evidenceLeaseStatus === 'idle' \|\|\s*providerChanged\s*\)/
  );

  // Signed intent token & context grant handling
  assert.match(app, /evidenceSourceIntentToken:\s*resolved\.source_intent_token/);
  assert.match(app, /context_grant:\s*capturedContextGrant/);
  assert.match(app, /fromPlatform:\s*previousPlatform/);

  // History milestone relay and never feeding GET /api/milestones into toasts
  assert.match(app, /captureMilestonesSafe\(res\)/);
  assert.doesNotMatch(app, /fetchMilestones/);
  assert.match(app, /onMilestonesUnlocked=\{captureMilestonesSafe\}/);
});

test('Phase 22: NowPlayingPanel owns source dropdown/diagnostics and neither player hardcodes providers', async () => {
  const [np, player] = await Promise.all([
    read('client/src/components/NowPlayingPanel.jsx'),
    read('client/src/components/AudioPlayer.jsx'),
  ]);

  for (const [name, src] of [['NowPlayingPanel', np], ['AudioPlayer', player]]) {
    assert.doesNotMatch(src, /<option value="Spotify">Spotify<\/option>/, `${name} must not hardcode Spotify option`);
    assert.doesNotMatch(src, /<option value="YouTube">YouTube<\/option>/, `${name} must not hardcode YouTube option`);
    assert.doesNotMatch(src, /<option value="SoundCloud">SoundCloud<\/option>/, `${name} must not hardcode SoundCloud option`);
    assert.doesNotMatch(src, /\['Spotify',\s*'YouTube',\s*'SoundCloud'\]/, `${name} must not inject hardcoded provider lists`);
  }

  // Inspector owns source selection & discovery diagnostics; dock does not duplicate #preferred-platform
  assert.match(np, /deriveSourceDropdownOptions/, 'NowPlayingPanel must derive options from sourceDiscovery helper');
  assert.match(np, /id="np-preferred-platform"/, 'NowPlayingPanel must own source selector');
  assert.match(np, /unavailablePreferred/, 'NowPlayingPanel must surface unavailable preferred option disabled');
  assert.match(np, /Checking sources…/, 'NowPlayingPanel must show restrained loading indication');
  assert.match(np, /Use Auto source/, 'NowPlayingPanel must keep Auto source recovery');
  assert.doesNotMatch(player, /id="preferred-platform"/, 'AudioPlayer dock must not duplicate source dropdown');

  assert.match(np, /onMilestonesUnlocked=\{onMilestonesUnlocked\}/);
  assert.match(np, /30-second previews/);
  assert.match(np, /active verified audio playback events/);
});

test('Phase 22: context grants and milestone relays flow through HomeView, ChartsView, Credits, Lyrics, and Export', async () => {
  const [home, charts, credits, lyrics, modal] = await Promise.all([
    read('client/src/components/HomeView.jsx'),
    read('client/src/components/ChartsView.jsx'),
    read('client/src/components/SongCreditsDialog.jsx'),
    read('client/src/components/LyricsPanel.jsx'),
    read('client/src/components/ImportExportModal.jsx'),
  ]);

  assert.match(home, /entry\.context_grant/);
  assert.match(charts, /item\.context_grant/);
  assert.match(credits, /recordView:\s*Boolean\(authToken\)/);
  assert.match(credits, /onMilestonesUnlocked\?\.\(response\)/);
  assert.match(lyrics, /recordView:\s*Boolean\(authToken\)/);
  assert.match(lyrics, /onMilestonesUnlocked\?\.\(response\)/);
  assert.match(modal, /exportProviderPlaylist[\s\S]*?onSynced\?\.\(res\)/);
});

test('Phase 22: MilestonesPanel displays studio title, earned summary, XP meter, and locked/in-progress hints only', async () => {
  const panel = await read('client/src/components/MilestonesPanel.jsx');
  assert.match(panel, /level\?\.studio_title \|\| level\?\.title \|\| summary\?\.studio_title/);
  assert.match(panel, /milestone-studio-title/);
  assert.match(panel, /Next title:/);
  assert.match(panel, /summary\?\.earned_count/);
  assert.match(panel, /summary\?\.total_count/);
  assert.match(panel, /\{!unlocked && item\.hint && \(\s*<p className="milestone-hint">\{item\.hint\}<\/p>\s*\)\}/);
  assert.match(panel, /role="progressbar"/);
  assert.match(panel, /aria-valuetext=/);
});
