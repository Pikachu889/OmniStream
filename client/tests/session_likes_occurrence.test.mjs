import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  clearPlaybackSession,
  getPlaybackSessionKey,
  loadPlaybackSession,
  sanitizePlaybackSession,
  savePlaybackSession,
} from '../src/lib/playbackSession.js';
import {
  advanceOccurrenceProgress,
  buildOccurrencePayload,
  buildOccurrenceUpdatePayload,
  createOccurrenceState,
  isQualifiedListen,
  shouldSyncOccurrenceDuration,
} from '../src/lib/listeningOccurrence.js';
import { restoreQueueEntries, stepQueueWithOptions } from '../src/lib/queue.js';

const likesPath = fileURLToPath(new URL('../src/lib/likes.js', import.meta.url));
const likesSource = (await readFile(likesPath, 'utf8'))
  .replace("import { useSyncExternalStore } from 'react';", 'const useSyncExternalStore = () => {};')
  .replace(
    "import { fetchLikedStates, setTrackLiked } from '../api';",
    `async function fetchLikedStates() {
       return globalThis.__testFetchLikedStates
         ? globalThis.__testFetchLikedStates()
         : { tracks: [] };
     }
     async function setTrackLiked(payload, token) {
       const response = await globalThis.fetch('/api/users/me/likes', {
         method: 'PUT',
         headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
         body: JSON.stringify(payload),
       });
       const result = await response.json();
       if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
       return result;
     }`
  )
  .replace(
    "import { sanitizeSessionUrl } from './playbackSession.js';",
    `function sanitizeSessionUrl(value) {
       if (typeof value !== 'string') return undefined;
       try {
         const parsed = new URL(value);
         return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : undefined;
       } catch { return undefined; }
     }`
  );
const { likesStore } = await import(`data:text/javascript;base64,${Buffer.from(likesSource).toString('base64')}`);

function createStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
    values,
  };
}

test('playback snapshots are per-account, retain queue order/repeated tracks, and discard malformed or stale data', () => {
  const storage = createStorage();
  const track = { master_track_id: 17, title: 'Again' };
  const session = {
    queue: [
      { uid: 'first', track },
      { uid: 'second', track },
    ],
    currentUid: 'second',
    activeTrack: track,
    requestedPlatform: 'Spotify',
    positionSeconds: 42,
    repeat: 'one',
    savedAt: 1_000,
  };

  assert.equal(getPlaybackSessionKey(null), getPlaybackSessionKey('guest'));
  assert.equal(savePlaybackSession(7, session, storage, 1_000), true);
  assert.equal(loadPlaybackSession(8, storage, 1_000), null);
  assert.equal(loadPlaybackSession(null, storage, 1_000), null);
  const restored = loadPlaybackSession(7, storage, 1_000);
  assert.deepEqual(restored.queue.map((entry) => entry.uid), ['first', 'second']);
  assert.equal(restored.currentUid, 'second');
  assert.equal(restored.repeat, 'one');
  assert.equal(restoreQueueEntries(restored.queue, restored.currentUid).queueIndex, 1);
  assert.equal(stepQueueWithOptions(
    { queue: restoreQueueEntries(restored.queue, restored.currentUid).queue, queueIndex: 1 },
    1,
    { repeat: restored.repeat, isAutoAdvance: true }
  ).track.title, 'Again');

  storage.setItem(getPlaybackSessionKey(9), JSON.stringify({ v: 999, savedAt: 1_000 }));
  assert.equal(loadPlaybackSession(9, storage, 1_000), null);
  assert.equal(storage.getItem(getPlaybackSessionKey(9)), null);
  storage.setItem(getPlaybackSessionKey(9), '{broken json');
  assert.equal(loadPlaybackSession(9, storage, 1_000), null);
  storage.setItem(getPlaybackSessionKey(9), JSON.stringify({ v: 1, savedAt: 1, queue: [] }));
  assert.equal(loadPlaybackSession(9, storage, 1_000 + 31 * 24 * 60 * 60 * 1000), null);
});

test('playback snapshots omit runtime stream data and reject unsafe URL schemes', () => {
  const storage = createStorage();
  const session = {
    savedAt: 1_000,
    queue: [{
      uid: 'q1',
      track: {
        title: 'Private upload',
        stream_uri: 'https://private.example/signed?token=secret',
        access_token: 'secret',
        artwork_url: 'javascript:alert(1)',
        canonical_url: 'https://open.spotify.com/track/abc',
      },
    }],
    currentUid: 'q1',
    activeTrack: { title: 'Private upload', stream_uri: 'https://private.example/signed?token=secret' },
  };
  assert.equal(savePlaybackSession(7, session, storage, 1_000), true);
  const serialized = storage.getItem(getPlaybackSessionKey(7));
  assert.ok(serialized.includes('open.spotify.com'));
  assert.ok(!serialized.includes('stream_uri'));
  assert.ok(!serialized.includes('access_token'));
  assert.ok(!serialized.includes('javascript:'));
  clearPlaybackSession(7, storage);
  assert.equal(loadPlaybackSession(7, storage, 1_000), null);
});

test('playback snapshots preserve muted zero volume and the remembered restore level', () => {
  const sanitized = sanitizePlaybackSession({
    v: 2,
    savedAt: 1_000,
    queue: [],
    currentUid: null,
    activeTrack: null,
    volume: 0,
    muted: true,
    lastNonZeroVolume: 0.63,
  }, 1_000);
  assert.equal(sanitized.volume, 0);
  assert.equal(sanitized.muted, true);
  assert.equal(sanitized.lastNonZeroVolume, 0.63);
});

test('listen progress counts only bounded forward playing progress and reuses an occurrence id', () => {
  let state = createOccurrenceState({
    occurrenceId: '01234567-89ab-4def-8123-456789abcdef',
    track: { master_track_id: 5, title: 'Long song', duration_seconds: 200 },
    stream: { platform: 'Spotify', external_track_id: 'sp5' },
  });
  let result = advanceOccurrenceProgress(state, { positionSeconds: 0, isPlaying: true });
  state = result.state;
  assert.equal(result.delta, 0);

  for (const info of [
    { positionSeconds: 4, isPlaying: false },
    { positionSeconds: 24, isPlaying: true },
    { positionSeconds: 24, isPlaying: true },
  ]) {
    result = advanceOccurrenceProgress(state, info);
    state = result.state;
    assert.equal(result.delta, 0);
  }
  result = advanceOccurrenceProgress(state, { positionSeconds: 28, isPlaying: true });
  state = result.state;
  assert.equal(result.delta, 4);
  assert.equal(state.measuredSeconds, 4);
  assert.equal(isQualifiedListen(state.measuredSeconds, state.durationSeconds), false);
  state.measuredSeconds = 30;
  assert.equal(isQualifiedListen(state.measuredSeconds, state.durationSeconds), true);
  assert.equal(isQualifiedListen(180, 200), true);

  const payload = buildOccurrencePayload(state, { master_track_id: 5, title: 'Long song' }, { platform: 'Spotify', external_track_id: 'sp5' });
  assert.equal(payload.occurrence_id, '01234567-89ab-4def-8123-456789abcdef');
  assert.equal(payload.source_used, 'Spotify');
  assert.equal(payload.master_track_id, 5);
});

test('one occurrence accumulates across pauses while duplicate samples and seeks do not inflate duration', () => {
  let state = createOccurrenceState({
    occurrenceId: '01234567-89ab-4def-8123-456789abcdef',
    track: { master_track_id: 8, title: 'Long song', duration_seconds: 240 },
    stream: { platform: 'Spotify', external_track_id: 'sp8' },
  });
  const sample = (positionSeconds, isPlaying = true) => {
    const result = advanceOccurrenceProgress(state, { positionSeconds, isPlaying });
    state = result.state;
    return result;
  };

  sample(0);
  assert.equal(sample(5).delta, 5);
  assert.equal(sample(5).delta, 0, 'duplicate timeupdate does not double-count');
  assert.equal(sample(20, false).delta, 0, 'paused time is excluded and refreshes the position baseline');
  assert.equal(sample(25).delta, 5, 'resuming contributes only forward playing time');
  assert.equal(sample(90).delta, 0, 'a seek jump is not counted as listening');
  assert.equal(sample(92).delta, 2, 'normal progress after a seek is counted');

  for (let position = 97; position <= 112; position += 5) sample(position);
  sample(115, false);
  assert.equal(state.measuredSeconds, 32);
  assert.equal(isQualifiedListen(state.measuredSeconds, state.durationSeconds), true);

  const checkpoint = buildOccurrenceUpdatePayload(
    state,
    { master_track_id: 8, title: 'Long song' },
    { platform: 'Spotify', external_track_id: 'sp8' }
  );
  assert.equal(checkpoint.occurrence_id, '01234567-89ab-4def-8123-456789abcdef');
  assert.equal(checkpoint.duration_listened_seconds, 32);
  assert.equal(checkpoint.update_only, false);

  state.acceptedIdentity = { masterTrackId: 8, sourceUsed: 'Spotify', externalId: 'sp8' };
  assert.equal(shouldSyncOccurrenceDuration(state, { force: true }), true, 'forced pause/skip/end/pagehide flushes retain cumulative time');
  const finalUpdate = buildOccurrenceUpdatePayload(
    state,
    { master_track_id: 8, title: 'Long song' },
    { platform: 'Spotify', external_track_id: 'sp8' },
    { updateOnly: true }
  );
  assert.equal(finalUpdate.duration_listened_seconds, 32);
  assert.equal(finalUpdate.update_only, true);
});

test('likes are account-scoped, queued per track, and roll back failed optimistic changes', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let failNext = false;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    if (failNext) {
      failNext = false;
      return new Response(JSON.stringify({ error: 'failed' }), { status: 500 });
    }
    return new Response(JSON.stringify({
      master_track_id: body.master_track_id,
      liked: body.liked,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const track = { master_track_id: 21, title: 'Liked song' };
  try {
    likesStore.setAccount('token-a', 101);
    likesStore.setTotalCount(0);
    await likesStore.toggleLike(track);
    assert.equal(likesStore.getLiked(track), true);
    assert.equal(likesStore.getSnapshot().totalCount, 1);

    await Promise.all([likesStore.toggleLike(track), likesStore.toggleLike(track)]);
    assert.equal(calls.length, 3);
    assert.equal(likesStore.getLiked(track), true);

    failNext = true;
    await likesStore.toggleLike(track);
    assert.equal(likesStore.getLiked(track), true, 'failed unlike restores prior liked state');
    assert.equal(likesStore.getSnapshot().totalCount, 1);

    likesStore.setAccount('token-b', 202);
    assert.equal(likesStore.getLiked(track), false);
    assert.equal(likesStore.getSnapshot().totalCount, 0);
  } finally {
    likesStore.setAccount('', null);
    globalThis.fetch = originalFetch;
  }
});

test('like hydration and mutations converge provider aliases without stale hydration undoing a like', async () => {
  const originalFetch = globalThis.fetch;
  const originalHydration = globalThis.__testFetchLikedStates;
  let finishHydration;
  const track = {
    master_track_id: 31,
    title: 'Alias track',
    provider: 'Spotify',
    external_id: 'spotify-alias-31',
    sources: [{ platform: 'YouTube', external_track_id: 'youtube-alias-31' }],
  };
  globalThis.__testFetchLikedStates = () => new Promise((resolve) => {
    finishHydration = () => resolve({
      tracks: [{ master_track_id: 31, provider: 'Spotify', external_id: 'spotify-alias-31', liked: false }],
    });
  });
  globalThis.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    return new Response(JSON.stringify({
      master_track_id: body.master_track_id,
      liked: body.liked,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    likesStore.setAccount('token-alias', 303);
    likesStore.setTotalCount(0);
    const hydration = likesStore.hydrateFromTracks([track]);
    await Promise.resolve();
    await likesStore.toggleLike(track);
    finishHydration();
    await hydration;
    assert.equal(likesStore.getLiked(track), true);
    assert.equal(likesStore.getLiked({ provider: 'Spotify', external_id: 'spotify-alias-31' }), true);
    assert.equal(likesStore.getLiked({ provider: 'YouTube', external_id: 'youtube-alias-31' }), true);
    assert.equal(likesStore.getSnapshot().totalCount, 1);
  } finally {
    likesStore.setAccount('', null);
    globalThis.fetch = originalFetch;
    if (originalHydration === undefined) delete globalThis.__testFetchLikedStates;
    else globalThis.__testFetchLikedStates = originalHydration;
  }
});

test('late like hydration from a previous account cannot populate the new account', async () => {
  const originalHydration = globalThis.__testFetchLikedStates;
  let finishOldHydration;
  globalThis.__testFetchLikedStates = () => new Promise((resolve) => {
    finishOldHydration = () => resolve({
      tracks: [{ master_track_id: 44, liked: true }],
    });
  });
  try {
    likesStore.setAccount('old-token', 404);
    const pending = likesStore.hydrateFromTracks([{ master_track_id: 44, title: 'Private old account' }]);
    await Promise.resolve();
    likesStore.setAccount('new-token', 505);
    finishOldHydration();
    await pending;
    assert.equal(likesStore.getLiked({ master_track_id: 44 }), false);
    assert.equal(likesStore.getSnapshot().totalCount, 0);
  } finally {
    likesStore.setAccount('', null);
    if (originalHydration === undefined) delete globalThis.__testFetchLikedStates;
    else globalThis.__testFetchLikedStates = originalHydration;
  }
});
