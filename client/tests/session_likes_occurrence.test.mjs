import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  clearPlaybackSession,
  getPlaybackSessionKey,
  loadPlaybackSession,
  savePlaybackSession,
} from '../src/lib/playbackSession.js';
import {
  advanceOccurrenceProgress,
  buildOccurrencePayload,
  createOccurrenceState,
  isQualifiedListen,
} from '../src/lib/listeningOccurrence.js';
import { restoreQueueEntries, stepQueueWithOptions } from '../src/lib/queue.js';

const likesPath = fileURLToPath(new URL('../src/lib/likes.js', import.meta.url));
const likesSource = (await readFile(likesPath, 'utf8'))
  .replace("import { useSyncExternalStore } from 'react';", 'const useSyncExternalStore = () => {};')
  .replace(
    "import { fetchLikedStates, setTrackLiked } from '../api';",
    `async function fetchLikedStates() { return { tracks: [] }; }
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
