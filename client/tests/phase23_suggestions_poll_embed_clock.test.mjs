import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyReplaceQueue,
  applyReplaceUpcoming,
  applySwapUpcomingEntry,
  filterUniqueSuggestions,
} from '../src/lib/queue.js';
import {
  areTracksAliases,
  buildExcludeDescriptor,
  buildExcludeDescriptors,
  buildSuggestionSeed,
  createSuggestionRaceFence,
  extractVersionTags,
} from '../src/lib/suggestions.js';
import {
  createStatsPoller,
  LOCAL_ACTIVE_INTERVAL_MS,
  LOCAL_LIST_INTERVAL_MS,
  REPORTED_ACTIVE_INTERVAL_MS,
  REPORTED_LIST_INTERVAL_MS,
} from '../src/lib/statsPoller.js';
import {
  createAdapterFence,
  createPlaybackMachineState,
  evaluateMuteHonesty,
  isFenceValid,
  MAX_STALL_RECOVERIES,
  reducePlaybackState,
  shouldAcceptProgressSample,
  STALL_THRESHOLD_MS,
} from '../src/lib/playbackStateMachine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFile(path.join(root, file), 'utf8');

// ---------------------------------------------------------------------------
// 1. Contextual Suggestions, Alias/Version Preservation & Queue Protection
// ---------------------------------------------------------------------------

test('Phase 23: alias detection matches id/provider/isrc/metadata while preserving distinct versions', () => {
  // Same master_track_id
  assert.equal(
    areTracksAliases(
      { master_track_id: 101, title: 'Echo', artists: 'Artist A' },
      { master_track_id: 101, title: 'Echo (Alternate)', artists: 'Artist A' }
    ),
    true
  );

  // Same provider + external_id
  assert.equal(
    areTracksAliases(
      { provider: 'YouTube', external_id: 'abc123', title: 'Track X', artists: 'Band' },
      { provider: 'youtube', external_id: 'abc123', title: 'Track X Official Video', artists: 'Band' }
    ),
    true
  );

  // Same normalized ISRC
  assert.equal(
    areTracksAliases(
      { isrc: 'US-RC1-76-07839', title: 'Midnight', artists: 'Singer' },
      { isrc: 'usrc17607839', title: 'Midnight Signal', artists: 'Other' }
    ),
    true
  );

  // Compatible normalized title + artist + duration within 8s tolerance
  assert.equal(
    areTracksAliases(
      { title: 'Signal Drift (Remastered 2024)', artists: 'Neon Horizon', duration_seconds: 210 },
      { title: 'Signal Drift', artists: 'Neon Horizon', duration_seconds: 216 }
    ),
    true
  );

  // Outside 8s duration tolerance -> NOT aliases
  assert.equal(
    areTracksAliases(
      { title: 'Signal Drift', artists: 'Neon Horizon', duration_seconds: 210 },
      { title: 'Signal Drift', artists: 'Neon Horizon', duration_seconds: 230 }
    ),
    false
  );

  // Distinct version tags MUST be preserved (NOT aliases!)
  const baseTrack = { title: 'Starlight', artists: 'Vega', duration_seconds: 200 };
  for (const variant of [
    'Starlight (Live)',
    'Starlight (Remix)',
    'Starlight - Acoustic',
    'Starlight (Instrumental)',
    'Starlight (Karaoke)',
    'Starlight (Cover)',
    'Starlight (Sped Up)',
    'Starlight (Slowed + Reverb)',
    'Starlight (Tribute)',
  ]) {
    assert.equal(
      areTracksAliases(baseTrack, { title: variant, artists: 'Vega', duration_seconds: 200 }),
      false,
      `Must preserve distinct version: ${variant}`
    );
  }

  assert.deepEqual(extractVersionTags('Song (Live Acoustic)'), ['acoustic', 'live']);
});

test('Phase 23: filterUniqueSuggestions removes aliases & dismissed keys while keeping distinct versions', () => {
  const existing = [
    { master_track_id: 1, title: 'Horizon', artists: 'Koda', duration_seconds: 200, isrc: 'USAAA0000001' },
  ];
  const suggestions = [
    { track: { master_track_id: 1, title: 'Horizon', artists: 'Koda' } }, // dupe mt id
    { track: { provider: 'Spotify', external_id: 'sp1', title: 'Horizon', artists: 'Koda', isrc: 'USAAA0000001' } }, // dupe isrc
    { track: { provider: 'YouTube', external_id: 'yt1', title: 'Horizon (Live)', artists: 'Koda', duration_seconds: 202 } }, // distinct version -> KEEP
    { track: { provider: 'Spotify', external_id: 'sp2', title: 'Horizon (Acoustic)', artists: 'Koda', duration_seconds: 198 } }, // distinct version -> KEEP
    { track: { provider: 'Spotify', external_id: 'sp3', title: 'Dismissed Song', artists: 'Milo' } }, // dismissed -> DROP
    { track: { provider: 'Spotify', external_id: 'sp4', title: 'Fresh Song', artists: 'Milo', duration_seconds: 185 } }, // keep
    { track: { provider: 'YouTube', external_id: 'yt4', title: 'Fresh Song (Official Audio)', artists: 'Milo', duration_seconds: 187 } }, // dupe of sp4 -> DROP
  ];
  const filtered = filterUniqueSuggestions(suggestions, existing, new Set(['live:Spotify:sp3']));
  assert.deepEqual(
    filtered.map((s) => s.track.title),
    ['Horizon (Live)', 'Horizon (Acoustic)', 'Fresh Song']
  );

  // Exclude descriptors bounded at 100
  const many = Array.from({ length: 130 }, (_, i) => ({ master_track_id: i + 1, title: `T${i}` }));
  assert.equal(buildExcludeDescriptors(many, 150).length, 100);
});

test('Phase 23: applyReplaceUpcoming and applySwapUpcomingEntry strictly protect currentUid and played prefix', () => {
  const initial = applyReplaceQueue(
    [
      { master_track_id: 1, title: 'Played' },
      { master_track_id: 2, title: 'Current' },
      { master_track_id: 3, title: 'Upcoming 1' },
      { master_track_id: 4, title: 'Upcoming 2' },
    ],
    1
  );
  const currentUid = initial.currentUid;
  const playedUid = initial.queue[0].uid;
  const up1Uid = initial.queue[2].uid;

  // Replace upcoming keeps played prefix + currentUid intact
  const replaced = applyReplaceUpcoming(initial, [
    { master_track_id: 10, title: 'New Up 1' },
    { master_track_id: 11, title: 'New Up 2' },
  ]);
  assert.equal(replaced.currentUid, currentUid);
  assert.equal(replaced.queueIndex, 1);
  assert.equal(replaced.queue[0].uid, playedUid);
  assert.equal(replaced.queue[1].uid, currentUid);
  assert.deepEqual(replaced.queue.slice(2).map((e) => e.track.title), ['New Up 1', 'New Up 2']);
  assert.deepEqual(replaced.baseQueue.slice(0, 2).map((e) => e.uid), [playedUid, currentUid]);

  // Swap refuses currentUid and played entries
  const refusedCurrent = applySwapUpcomingEntry(initial, currentUid, { master_track_id: 99, title: 'Hijack' });
  assert.equal(refusedCurrent.swapped, false);
  assert.equal(refusedCurrent.queue[1].track.title, 'Current');

  const refusedPlayed = applySwapUpcomingEntry(initial, playedUid, { master_track_id: 98, title: 'Old' });
  assert.equal(refusedPlayed.swapped, false);

  // Swap replaces upcoming entry in place without disturbing currentUid
  const swapped = applySwapUpcomingEntry(initial, up1Uid, { master_track_id: 50, title: 'Swapped In' });
  assert.equal(swapped.swapped, true);
  assert.equal(swapped.currentUid, currentUid);
  assert.equal(swapped.queueIndex, 1);
  assert.equal(swapped.queue[2].track.title, 'Swapped In');
  assert.equal(swapped.queue[3].track.title, 'Upcoming 2');
});

test('Phase 23: suggestion race fence rejects stale responses across context or queueRevision changes', () => {
  const fence = createSuggestionRaceFence();
  const t1 = fence.next('queue|1', 0);
  const t2 = fence.next('queue|1', 1);
  assert.equal(fence.isCurrent(t1, 'queue|1', 1), false, 'older seq must be rejected');
  assert.equal(fence.isCurrent(t2, 'queue|1', 1), true);
  assert.equal(fence.isCurrent(t2, 'queue|1', 2), false, 'stale queueRevision must be rejected');
  assert.equal(fence.isCurrent(t2, 'playlist|9', 1), false, 'stale contextKey must be rejected');
});

// ---------------------------------------------------------------------------
// 2. Live Play Count Poller Scheduling, Deadlines, 429 Backoff & Priority ACK
// ---------------------------------------------------------------------------

test('Phase 23: statsPoller schedules active/list cadences, respects next_check_at, and backs off on 429', () => {
  let clock = 1_000_000;
  const dispatched = [];
  const poller = createStatsPoller({
    now: () => clock,
    random: () => 0.5, // zero jitter delta (1.0x)
    onDispatch: (lane, batch) => {
      dispatched.push({ lane, keys: batch.map((b) => b.key), at: clock });
    },
  });

  const active = { master_track_id: 1, title: 'Active' };
  const listTrack = { master_track_id: 2, title: 'List Row' };
  poller.setActiveTrack(active);
  poller.registerScope('view', [listTrack]);

  // Initial tick dispatches both local & reported
  poller.tick();
  assert.equal(dispatched.length, 2);
  poller.recordSuccess('local', { counts: [] }, { requestedKeys: ['local:1', 'local:2'] });
  poller.recordSuccess('reported', {
    counts: [
      {
        key: 'mt:1',
        master_track_id: 1,
        reported_status: [
          {
            provider: 'YouTube',
            external_id: 'yt1',
            status: 'cached',
            as_of: new Date(clock).toISOString(),
            next_check_at: new Date(clock + 45_000).toISOString(),
          },
        ],
      },
    ],
  }, { requestedKeys: ['local:1', 'local:2'] });

  dispatched.length = 0;
  // +3s: active track local due (3s), list row NOT due (15s), reported NOT due
  clock += LOCAL_ACTIVE_INTERVAL_MS;
  poller.tick();
  assert.deepEqual(dispatched, [{ lane: 'local', keys: ['local:1'], at: clock }]);
  poller.recordSuccess('local', { counts: [] }, { requestedKeys: ['local:1'] });

  // Verify reported next_check_at deadline (45s) overrides default 25s active interval
  dispatched.length = 0;
  clock += REPORTED_ACTIVE_INTERVAL_MS;
  const repEarly = poller.getDueBatch('reported', clock);
  assert.ok(!repEarly.some((item) => item.key === 'local:1'), 'must honor server next_check_at of +45s');

  // At +45s from original reported fetch, local:1 reported becomes due
  clock = 1_000_000 + 45_000;
  const repDue = poller.getDueBatch('reported', clock);
  assert.ok(repDue.some((item) => item.key === 'local:1'));

  // Hidden suspends polling; visibility regain runs due refresh
  poller.setVisible(false);
  dispatched.length = 0;
  clock += LOCAL_LIST_INTERVAL_MS + REPORTED_LIST_INTERVAL_MS;
  poller.tick();
  assert.equal(dispatched.length, 0, 'hidden tab must suspend polling');
  poller.setVisible(true);
  assert.ok(dispatched.length > 0, 'visible regain must dispatch due refresh');

  // Simulate 429 on reported lane -> adaptive backoff with Retry-After
  poller.recordError('reported', { status: 429, payload: { retry_after_seconds: 90 } }, { requestedKeys: ['local:1'] });
  const backoffUntil = poller.getBackoffUntil('reported');
  assert.ok(backoffUntil >= clock + 85_000, '429 Retry-After must back off reported lane');
  assert.equal(poller.getTargetMeta('local:1')?.reportedStatus, 'rate_limited');
});

test('Phase 23: priority local refresh after valid listen ACK drains right after in-flight local request without invalidating reported deadlines', () => {
  let clock = 2_000_000;
  const calls = [];
  const poller = createStatsPoller({
    now: () => clock,
    random: () => 0.5,
    onDispatch: (lane, batch) => {
      calls.push({ lane, keys: batch.map((b) => b.key), priority: batch.some((b) => b.priority) });
      poller.markInFlight(lane, batch, true);
    },
  });

  const track = { master_track_id: 77, title: 'Counted Song' };
  poller.setActiveTrack(track);
  poller.tick();
  // Complete reported lane with future deadline +60s
  const reportedDeadline = clock + 60_000;
  poller.recordSuccess('reported', {
    counts: [
      {
        master_track_id: 77,
        reported_status: [{ provider: 'YouTube', external_id: 'yt77', status: 'fresh', next_check_at: new Date(reportedDeadline).toISOString() }],
      },
    ],
  }, { requestedKeys: ['local:77'] });

  // Local lane is STILL in flight when valid listen ACK arrives!
  assert.equal(poller.isInFlight('local'), true);
  calls.length = 0;
  poller.queuePriorityLocalRefresh([track]);
  assert.equal(poller.hasPendingPriorityLocal(), true);
  assert.equal(calls.length, 0, 'must not overlap in-flight local request');

  // Finishing in-flight local request immediately dispatches priority local-only follow-up!
  poller.recordSuccess('local', { counts: [] }, { requestedKeys: ['local:77'] });
  assert.deepEqual(calls, [{ lane: 'local', keys: ['local:77'], priority: true }]);
  poller.recordSuccess('local', { counts: [] }, { requestedKeys: ['local:77'] });
  assert.equal(poller.hasPendingPriorityLocal(), false);

  // Upstream reported deadline was NEVER invalidated
  assert.equal(poller.getTargetMeta('local:77')?.nextCheckAt, reportedDeadline);
  assert.equal(poller.getTargetMeta('local:77')?.reportedStatus, 'fresh');
});

// ---------------------------------------------------------------------------
// 3. Playback State Machine & Ghost-Progress Prevention
// ---------------------------------------------------------------------------

test('Phase 23: playbackStateMachine enforces fence, rejects ghost progress, and treats seekAck as display-only', () => {
  const fence = createAdapterFence({ playbackIdentity: 'track1|YouTube|yt1', sourceGeneration: 5, ownerEpoch: 2 });
  let state = createPlaybackMachineState({ requestedPlaying: true, observedState: 'loading', platform: 'YouTube', fence });

  // Invalid fence / non-owner / wrong gen / wrong identity rejected
  assert.equal(shouldAcceptProgressSample(state, { positionSeconds: 10, adapterReady: true, adapterPlaying: true, fence }, { currentFence: fence, isAudioOwner: false }).accepted, false);
  assert.equal(shouldAcceptProgressSample(state, { positionSeconds: 10, adapterReady: true, adapterPlaying: true, fence: { ...fence, sourceGeneration: 4 } }, { currentFence: fence, isAudioOwner: true }).accepted, false);
  assert.equal(shouldAcceptProgressSample(state, { positionSeconds: 10, adapterReady: true, adapterPlaying: true, fence: { ...fence, playbackIdentity: 'other' } }, { currentFence: fence, isAudioOwner: true }).accepted, false);
  assert.equal(shouldAcceptProgressSample(state, { positionSeconds: 10, adapterReady: true, adapterPlaying: true, fence: { ...fence, ownerEpoch: 1 } }, { currentFence: fence, isAudioOwner: true }).accepted, false);

  // Unready / paused / buffering samples rejected
  assert.equal(shouldAcceptProgressSample(state, { positionSeconds: 10, adapterReady: false, adapterPlaying: true, fence }, { currentFence: fence, isAudioOwner: true }).accepted, false);
  assert.equal(shouldAcceptProgressSample(state, { positionSeconds: 10, adapterReady: true, adapterPlaying: false, fence }, { currentFence: fence, isAudioOwner: true }).accepted, false);

  // Valid ready + playing advances both display clock and evidence
  const playingCheck = shouldAcceptProgressSample(state, { positionSeconds: 12, durationSeconds: 200, adapterReady: true, adapterPlaying: true, fence }, { currentFence: fence, isAudioOwner: true });
  assert.equal(playingCheck.accepted, true);
  assert.equal(playingCheck.updateDisplayClock, true);
  assert.equal(playingCheck.advanceEvidence, true);
  state = reducePlaybackState(state, { type: 'PROGRESS_SAMPLE', sample: { positionSeconds: 12, durationSeconds: 200, adapterReady: true, adapterPlaying: true, fence }, currentFence: fence, isAudioOwner: true, now: 1000 });
  assert.equal(state.observedState, 'playing');
  assert.equal(state.confirmedPositionSeconds, 12);

  // Seek ACK updates display clock ONLY, NEVER listen evidence
  const seekCheck = shouldAcceptProgressSample(state, { positionSeconds: 85, durationSeconds: 200, seekAck: true, fence }, { currentFence: fence, isAudioOwner: true });
  assert.equal(seekCheck.accepted, true);
  assert.equal(seekCheck.updateDisplayClock, true);
  assert.equal(seekCheck.advanceEvidence, false);
  state = reducePlaybackState(state, { type: 'PROGRESS_SAMPLE', sample: { positionSeconds: 85, durationSeconds: 200, seekAck: true, fence }, currentFence: fence, isAudioOwner: true, now: 1500 });
  assert.equal(state.confirmedPositionSeconds, 85);

  // Layout/focus/auth-refresh system non-pause event MUST NOT pause playback
  const afterLayout = reducePlaybackState(state, { type: 'SYSTEM_NON_PAUSE_EVENT', reason: 'resize' });
  assert.equal(afterLayout.observedState, 'playing');
  assert.equal(afterLayout.actualPlaying, true);

  // Stall detection & bounded recovery (max 2 attempts before error)
  const stalled = reducePlaybackState(state, { type: 'TICK_STALL_CHECK', now: 1500 + STALL_THRESHOLD_MS });
  assert.equal(stalled.observedState, 'stalled');
  const rec1 = reducePlaybackState(stalled, { type: 'START_RECOVERY', now: 10_000 });
  assert.equal(rec1.observedState, 'recovering');
  assert.equal(rec1.stallCount, 1);
  const retryStall = reducePlaybackState(rec1, { type: 'TICK_STALL_CHECK', now: 10_000 + STALL_THRESHOLD_MS });
  assert.equal(retryStall.observedState, 'stalled');
  assert.equal(reducePlaybackState(rec1, { type: 'ADAPTER_PLAYING', now: 11_000 }).observedState, 'recovering');
  const rec2 = reducePlaybackState(retryStall, { type: 'START_RECOVERY', now: 20_000 });
  assert.equal(rec2.observedState, 'recovering');
  assert.equal(rec2.stallCount, MAX_STALL_RECOVERIES);
  const exhausted = reducePlaybackState(rec2, { type: 'TICK_STALL_CHECK', now: 20_000 + STALL_THRESHOLD_MS });
  assert.equal(exhausted.observedState, 'error');
});

test('Phase 23: mute honesty preserves intentional mute and never fabricates mute state on Spotify', () => {
  assert.deepEqual(evaluateMuteHonesty({ platform: 'Spotify', observedMuted: true, intentionalMute: false }), {
    supportsMute: false,
    unexpectedMute: null,
    observedMuted: null,
    message: '',
  });
  assert.equal(evaluateMuteHonesty({ platform: 'YouTube', observedMuted: true, intentionalMute: true }).unexpectedMute, false);
  assert.equal(evaluateMuteHonesty({ platform: 'YouTube', observedMuted: true, intentionalMute: false }).unexpectedMute, true);
  assert.equal(evaluateMuteHonesty({ platform: 'Local_Upload', observedMuted: true, intentionalMute: false }).unexpectedMute, true);
  assert.equal(evaluateMuteHonesty({ platform: 'SoundCloud', observedMuted: true, intentionalMute: false }).unexpectedMute, true);
  const fence = createAdapterFence({ playbackIdentity: 'a', sourceGeneration: 1, ownerEpoch: 3 });
  const settings = { currentFence: fence, isAudioOwner: true };
  const sample = {
    fence, positionSeconds: 42, durationSeconds: 90, platform: 'YouTube',
    observedMuted: true, adapterReady: true, adapterPlaying: true,
  };
  const state = createPlaybackMachineState({ fence, platform: 'YouTube', requestedPlaying: true });
  assert.equal(shouldAcceptProgressSample(state, sample, settings).kind, 'rejected_unexpected_mute');
  assert.equal(shouldAcceptProgressSample({ ...state, intentionalMute: true }, sample, settings).kind, 'playing');
  assert.equal(shouldAcceptProgressSample(state, { ...sample, seekAck: true }, settings).advanceEvidence, false);
  assert.equal(isFenceValid(
    createAdapterFence({ playbackIdentity: 'a', sourceGeneration: 1, ownerEpoch: 3 }),
    createAdapterFence({ playbackIdentity: 'a', sourceGeneration: 1, ownerEpoch: 3 }),
    true
  ), true);
});

// ---------------------------------------------------------------------------
// 4. Structural Contracts: Root Persistent Host, Auth Refresh, Surfaces & Tests
// ---------------------------------------------------------------------------

test('Phase 23: PersistentPlayerHost mounts once at App root with nonzero offscreen geometry, sibling overlay, and non-token keys', async () => {
  const [app, np, host, uploadHook, css] = await Promise.all([
    read('client/src/App.jsx'),
    read('client/src/components/NowPlayingPanel.jsx'),
    read('client/src/components/PersistentPlayerHost.jsx'),
    read('client/src/lib/useLocalUploadSrc.js'),
    read('client/src/styles/player.css'),
  ]);

  // Single root mount outside NowPlayingPanel
  assert.doesNotMatch(np, /<PersistentPlayerHost/, 'NowPlayingPanel must NOT mount PersistentPlayerHost');
  assert.match(np, /className="np-stage-anchor"/, 'NowPlayingPanel must render stage anchor');
  assert.equal((app.match(/<PersistentPlayerHost/g) || []).length, 1, 'App must render exactly one root PersistentPlayerHost');

  // Sibling media + overlay layers and nonzero parked offscreen geometry
  assert.match(host, /className="persistent-media-layer"/);
  assert.match(host, /className="persistent-overlay-layer"/);
  assert.match(host, /left:\s*'-9999px'/);
  assert.match(host, /width:\s*'340px'/);
  assert.match(host, /height:\s*'192px'/);
  assert.match(host, /visibility:\s*'hidden'/);
  assert.match(host, /ResizeObserver/);
  assert.match(css, /\.persistent-root-host\.is-parked/);

  // Adapters NEVER keyed by raw URL or stream ticket/token
  assert.match(host, /function deriveAdapterStableKey/);
  assert.doesNotMatch(host, /const mediaKey = .*stream\.embed_url/);
  assert.match(host, /return `spotify:\$\{spotifyId\}:\$\{retry\}`;/);
  assert.match(host, /return `yt:\$\{videoId\}:\$\{retry\}`;/);
  assert.match(host, /return `sc:\$\{scId\}:\$\{retry\}`;/);
  assert.match(host, /return `local:\$\{localId\}:\$\{retry\}`;/);
  assert.match(host, /const mediaStream = retainedMedia\?\.stream \|\| stream/);
  assert.match(app, /flushOutgoingOccurrence\(\);[\s\S]*?streamRef\.current = null;\s+setStream\(null\);/);
  assert.match(app, /if \(!streamRef\.current \|\| eventGen !== playSessionRef\.current\.sessionId\) return/);
  assert.match(app, /onUnmute=\{handleUnmutePlayback\}/);
  assert.match(host, /syncVolume\(\) \{\s+setVolumeSyncToken/);

  // useLocalUploadSrc preserves loaded src across same-account authToken refresh
  assert.match(uploadHook, /loadedRef\.current/);
  assert.match(uploadHook, /prev\.uploadId === uploadId/);
  assert.match(uploadHook, /prev\.userKey === userKey/);
});

test('Phase 23: SuggestionShelf is wired into all required surfaces with separate queue controls', async () => {
  const [home, search, library, playlist, artist, np] = await Promise.all([
    read('client/src/components/HomeView.jsx'),
    read('client/src/components/SearchResultsView.jsx'),
    read('client/src/components/TrackList.jsx'),
    read('client/src/components/PlaylistView.jsx'),
    read('client/src/components/ArtistView.jsx'),
    read('client/src/components/NowPlayingPanel.jsx'),
  ]);

  assert.match(home, /<SuggestionShelf[\s\S]*?surface="home"/);
  assert.match(search, /<SuggestionShelf[\s\S]*?surface="search"/);
  assert.match(library, /<SuggestionShelf[\s\S]*?surface="library"/);
  assert.match(playlist, /surface=\{playlist\.playlist_type === 'Blend' \? 'blend' : 'playlist'\}/);
  assert.match(artist, /<SuggestionShelf[\s\S]*?surface="artist"/);
  assert.match(np, /<SuggestionShelf[\s\S]*?surface="track"/);
  assert.match(np, /<SuggestionShelf[\s\S]*?surface="queue"/);
});

test('Phase 23: TrackStatsBadge surfaces subtle cached/stale/rate_limited status tooltips without clutter', async () => {
  const badge = await read('client/src/components/ui/TrackStatsBadge.jsx');
  assert.match(badge, /reported_status/);
  assert.match(badge, /is-cached/);
  assert.match(badge, /is-stale/);
  assert.match(badge, /is-rate-limited/);
  assert.match(badge, /Next check:/);
  assert.match(badge, /local_as_of/);
});

// ---------------------------------------------------------------------------
// 5. Integration Regression Guards: Provider Allowlist, Request Storm, Poller
// ---------------------------------------------------------------------------

test('Phase 23: buildSuggestionSeed and buildExcludeDescriptor enforce strict provider allowlist', () => {
  const validProviders = ['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload'];
  for (const provider of validProviders) {
    const desc = buildExcludeDescriptor({ provider, external_id: `id-${provider}`, title: 'Song' });
    assert.equal(desc.provider, provider);
    assert.equal(desc.external_id, `id-${provider}`);

    const seed = buildSuggestionSeed({ provider, external_id: `id-${provider}`, title: 'Song' });
    assert.equal(seed.provider, provider);
    assert.equal(seed.external_id, `id-${provider}`);
  }

  // Invalid 'Local' provider and its paired external_id MUST be stripped
  const localDesc = buildExcludeDescriptor({
    master_track_id: 42,
    provider: 'Local',
    external_id: 'artist-42',
    title: 'Local Track',
  });
  assert.equal(localDesc.master_track_id, 42);
  assert.equal(localDesc.provider, undefined);
  assert.equal(localDesc.external_id, undefined);
  assert.equal(localDesc.title, 'Local Track');

  const localSeed = buildSuggestionSeed(
    { provider: 'Local', external_id: 'artist-42', title: 'Local Seed' },
    { artist_name: 'Local Artist', provider: 'Local', external_id: 'local-ext' }
  );
  assert.equal(localSeed.provider, undefined);
  assert.equal(localSeed.external_id, undefined);
  assert.equal(localSeed.artist_name, 'Local Artist');
  assert.equal(localSeed.title, 'Local Seed');

  // Invalid track provider must NOT leak its external_id onto a valid extra provider
  const crossSeed = buildSuggestionSeed(
    { provider: 'Local', external_id: 'artist-99', title: 'Cross' },
    { provider: 'Spotify', external_id: 'sp-99' }
  );
  assert.equal(crossSeed.provider, 'Spotify');
  assert.equal(crossSeed.external_id, 'sp-99');

  // Extra with valid provider alone must not inherit a stripped Local external_id
  const noLeakSeed = buildSuggestionSeed(
    { provider: 'Local', external_id: 'artist-99', title: 'No Leak' },
    { provider: 'YouTube' }
  );
  assert.equal(noLeakSeed.provider, 'YouTube');
  assert.equal(noLeakSeed.external_id, undefined);
});

test('Phase 23: SuggestionShelf prevents 1Hz request storms and guards visible/change callbacks with visibleItemsSignature', async () => {
  const shelf = await read('client/src/components/SuggestionShelf.jsx');

  // excludePayload is stored in a ref and omitted from loadSuggestions deps
  assert.match(shelf, /const excludePayloadRef = useRef\(excludePayload\);/);
  assert.match(shelf, /excludePayloadRef\.current = excludePayload;/);
  assert.match(shelf, /exclude:\s*excludePayloadRef\.current/);

  const loadStart = shelf.indexOf('const loadSuggestions = useCallback(');
  const loadEnd = shelf.indexOf('\n  useEffect(() => {\n    loadSuggestions(rotation);', loadStart);
  assert.ok(loadStart >= 0 && loadEnd > loadStart, 'loadSuggestions callback must exist');
  const loadBlock = shelf.slice(loadStart, loadEnd);
  assert.match(
    loadBlock,
    /\},\s*\[surface,\s*builtSeedKey,\s*query,\s*playlistId,\s*limit,\s*token,\s*computedContextKey\]\);/,
    'loadSuggestions deps must exclude excludePayload and track builtSeedKey'
  );
  assert.doesNotMatch(loadBlock, /\[[^\]]*\bexcludePayload\b[^\]]*\];/);

  // onRegisterVisibleTracks and onSuggestionsChange are guarded with visibleItemsSignature
  assert.match(shelf, /const visibleItemsSignature = useMemo\(/);
  assert.match(shelf, /if \(lastRegisteredSigRef\.current === visibleItemsSignature\) return;/);
  assert.match(shelf, /if \(lastNotifiedSigRef\.current === metaSignature\) return;/);
  assert.match(shelf, /metaSignature[\s\S]*visibleItemsSignature/);
});

test('Phase 23: App.jsx preserves reported_status on local polls and prevents statsPoller reported-lane wedge', async () => {
  const app = await read('client/src/App.jsx');

  // mergeStatsRows preserves reported_status on local-only polls
  const mergeStart = app.indexOf('const mergeStatsRows = useCallback(');
  const mergeEnd = app.indexOf('\n  const buildDedupedStatsBatch = useCallback(', mergeStart);
  assert.ok(mergeStart >= 0 && mergeEnd > mergeStart, 'mergeStatsRows must exist');
  const mergeBlock = app.slice(mergeStart, mergeEnd);
  assert.match(mergeBlock, /let existingReportedStatus = null;/);
  assert.match(mergeBlock, /reported_status:\s*includeReported[\s\S]*?\(incomingReportedStatus\.length > 0 \? incomingReportedStatus : \(existingReportedStatus \|\| \[\]\)\)[\s\S]*?:\s*\(existingReportedStatus \|\| incomingReportedStatus \|\| \[\]\)/);

  // runStatsBatch skips legacy TTL gate when fromPoller is true and safely releases markInFlight
  const runStart = app.indexOf('const runStatsBatch = useCallback(');
  const runEnd = app.indexOf('\n  const fetchStatsForTracks = useCallback(', runStart);
  assert.ok(runStart >= 0 && runEnd > runStart, 'runStatsBatch must exist');
  const runBlock = app.slice(runStart, runEnd);
  assert.match(runBlock, /fromPoller = false,\s*pollerBatch = null/);
  assert.match(runBlock, /if \(includeReported && !fromPoller\)/);
  assert.match(runBlock, /statsPollerRef\.current\?\.markInFlight\(lane,\s*pollerBatch,\s*false\)/);
  assert.match(runBlock, /let pollerSettled = false;/);
  assert.match(runBlock, /statsPollerRef\.current\?\.recordSuccess\(lane,\s*data,\s*\{\s*requestedKeys:\s*targetKeys\s*\}\);\s*pollerSettled = true;/);
  assert.match(runBlock, /if \(controller\.signal\.aborted \|\| capturedEpoch !== accountEpochRef\.current\) return;\s*statsPollerRef\.current\?\.recordError\(lane,\s*err,\s*\{\s*requestedKeys:\s*targetKeys\s*\}\);\s*pollerSettled = true;/);
  assert.match(runBlock, /if \(!pollerSettled[\s\S]*?releasePollerInFlight\(\);/);

  // statsPoller onDispatch passes fromPoller: true and pollerBatch: batch
  assert.match(app, /runStatsBatch\(tracksToFetch,\s*\{\s*includeReported,\s*fromPoller:\s*true,\s*pollerBatch:\s*batch\s*\}\)/);

  // triggerVisibleRefresh delegates to statsPollerRef.current.setVisible instead of bypassing deadlines
  const visStart = app.indexOf('function triggerVisibleRefresh()');
  const visEnd = app.indexOf('\n    function handleWindowFocus()', visStart);
  assert.ok(visStart >= 0 && visEnd > visStart, 'triggerVisibleRefresh must exist');
  const visBlock = app.slice(visStart, visEnd);
  assert.match(visBlock, /if \(statsPollerRef\.current\) \{\s*statsPollerRef\.current\.setVisible\(isVisible,\s*\{\s*triggerOnShow:\s*true\s*\}\);\s*return;\s*\}/);
});
