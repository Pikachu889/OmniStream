import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearUpcomingQueue,
  enqueueLast,
  enqueueNext,
  getTrackKey,
  playTrackImmediate,
  removeQueueEntry,
  replaceQueueWithTracks,
  restoreOrderFromBase,
  stepQueue,
  stepQueueWithOptions,
} from '../src/lib/queue.js';

const libTrack = (id, title = `Track ${id}`) => ({ master_track_id: id, title });
const liveTrack = (provider, external_id, title = 'Live Track') => ({
  _kind: 'live',
  provider,
  external_id,
  title,
});

test('getTrackKey distinguishes library and live tracks', () => {
  assert.equal(getTrackKey(libTrack(7)), 'local:7');
  assert.equal(getTrackKey(liveTrack('Spotify', 'abc')), 'live:Spotify:abc');
});

test('replaceQueueWithTracks populates queue for Play All', () => {
  const tracks = [libTrack(1), liveTrack('YouTube', 'yt1'), libTrack(3)];
  const res = replaceQueueWithTracks(tracks, 0);
  assert.equal(res.queue.length, 3);
  assert.equal(res.queueIndex, 0);
  assert.equal(res.activeTrack.master_track_id, 1);
  assert.notEqual(res.queue[0].uid, res.queue[1].uid);
});

test('enqueueNext inserts immediately after active queueIndex, enqueueLast appends', () => {
  let state = replaceQueueWithTracks([libTrack(1), libTrack(2)], 0);
  state = enqueueNext(state, liveTrack('SoundCloud', 'sc1'));
  state = enqueueLast(state, libTrack(4));
  assert.deepEqual(
    state.queue.map((e) => getTrackKey(e.track)),
    ['local:1', 'live:SoundCloud:sc1', 'local:2', 'local:4']
  );
  assert.equal(state.queueIndex, 0);
});

test('removeQueueEntry adjusts queueIndex accurately', () => {
  let state = replaceQueueWithTracks([libTrack(1), libTrack(2), libTrack(3)], 1);
  state = removeQueueEntry(state, state.queue[0].uid);
  assert.equal(state.queueIndex, 0);
  assert.equal(state.queue[0].track.master_track_id, 2);

  state = removeQueueEntry(state, state.queue[1].uid);
  assert.equal(state.queue.length, 1);
  assert.equal(state.queueIndex, 0);
});

test('clearUpcomingQueue keeps active track only or empties when idle', () => {
  const activeState = replaceQueueWithTracks([libTrack(1), libTrack(2), libTrack(3)], 1);
  const cleared = clearUpcomingQueue(activeState);
  assert.equal(cleared.queue.length, 1);
  assert.equal(cleared.queueIndex, 0);
  assert.equal(cleared.queue[0].track.master_track_id, 2);

  const idleCleared = clearUpcomingQueue({ queue: [activeState.queue[0]], queueIndex: -1 });
  assert.equal(idleCleared.queue.length, 0);
  assert.equal(idleCleared.queueIndex, -1);
});

test('stepQueue navigates prev and next safely across bounds', () => {
  const state = replaceQueueWithTracks([libTrack(10), liveTrack('Spotify', 'sp1')], 0);
  assert.equal(stepQueue(state, -1), null);
  const next = stepQueue(state, 1);
  assert.equal(next.queueIndex, 0);
  assert.equal(next.track.external_id, 'sp1');
  assert.equal(next.queue.length, 1);
  assert.equal(stepQueue({ ...state, queueIndex: 1 }, 1), null);
});

test('playTrackImmediate replaces the active queue with the selected track', () => {
  const initial = replaceQueueWithTracks([libTrack(1), libTrack(2)], 0);
  const updated = playTrackImmediate(initial, libTrack(99));
  assert.deepEqual(updated.queue.map((e) => e.track.master_track_id), [99]);
  assert.equal(updated.queueIndex, 0);
});

test('stepping forward removes the track that was advanced from', () => {
  const initial = replaceQueueWithTracks([libTrack(1), libTrack(2), libTrack(3)], 0);
  const next = stepQueue(initial, 1);
  assert.deepEqual(next.queue.map((e) => e.track.master_track_id), [2, 3]);
  assert.equal(next.queueIndex, 0);
  assert.equal(next.track.master_track_id, 2);
});

test('shuffle preserves the original base order through queue edits and current UID restoration', () => {
  const original = replaceQueueWithTracks([libTrack(1), libTrack(2), libTrack(3), libTrack(4)], 1);
  const shuffled = {
    queue: [original.queue[0], original.queue[1], original.queue[3], original.queue[2]],
    queueIndex: 1,
  };
  const editedBase = [
    original.queue[0],
    original.queue[1],
    original.queue[3],
  ];
  const restored = restoreOrderFromBase(shuffled.queue.slice(0, 3), editedBase, original.queue[1].uid);
  assert.deepEqual(restored.queue.map((entry) => entry.uid), editedBase.map((entry) => entry.uid));
  assert.equal(restored.queue[restored.queueIndex].uid, original.queue[1].uid);
});

test('Repeat One applies only to natural auto-advance and Repeat All wraps in either direction', () => {
  const state = replaceQueueWithTracks([libTrack(1), libTrack(2)], 0);
  const repeated = stepQueueWithOptions(state, 1, { repeat: 'one', isAutoAdvance: true });
  assert.equal(repeated.track.master_track_id, 1);
  assert.equal(repeated.repeated, true);

  const manualNext = stepQueueWithOptions(state, 1, { repeat: 'one', isAutoAdvance: false });
  assert.equal(manualNext.track.master_track_id, 2);
  assert.equal(manualNext.repeated, false);
  const wrappedForward = stepQueueWithOptions({ ...state, queueIndex: 1 }, 1, { repeat: 'all' });
  const wrappedBackward = stepQueueWithOptions(state, -1, { repeat: 'all' });
  assert.equal(wrappedForward.track.master_track_id, 1);
  assert.equal(wrappedBackward.track.master_track_id, 2);
});
