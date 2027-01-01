import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyClearUpcoming,
  applyEnqueueLast,
  applyEnqueueNext,
  applyPlayTrackImmediate,
  applyRemoveQueueEntry,
  applyReorderQueue,
  applyReplaceQueue,
  applyStepQueue,
  applyToggleShuffle,
  insertIntoBaseQueue,
  normalizeQueueSnapshot,
  restoreOrderFromBase,
  restoreQueueEntries,
  stepQueueWithOptions,
} from '../src/lib/queue.js';

const track = (id, title = `Track ${id}`) => ({
  _kind: 'live',
  provider: 'Spotify',
  external_id: `AbCdEfGhIjKlMnOpQrSt${String(id).padStart(2, '0')}`,
  title,
});

const uids = (state) => state.queue.map((entry) => entry.uid);

test('natural queue advance consumes the finished UID and preserves repeat mode', () => {
  const initial = applyReplaceQueue([track(1), track(2), track(3)], 0);
  const state = { ...initial, baseQueue: [...initial.queue] };
  const next = applyStepQueue(state, 1, { repeat: 'off', isAutoAdvance: true, preserveHistory: true });
  assert.deepEqual(uids(next), uids(state).slice(1));
  assert.deepEqual(next.baseQueue.map((entry) => entry.uid), uids(next));
  assert.equal(next.currentUid, state.queue[1].uid);
  assert.equal(next.queueIndex, 0);
  const repeated = applyStepQueue(state, 1, { repeat: 'all', isAutoAdvance: true });
  assert.deepEqual(uids(repeated), uids(state));
});

test('Phase 20: queue snapshots track the active entry by UID rather than numeric index', () => {
  const initial = applyReplaceQueue([track(1), track(2), track(3)], 1);
  assert.equal(initial.queue.length, 3);
  assert.equal(initial.queueIndex, 1);
  assert.equal(initial.activeTrack.title, 'Track 2');
  const activeUid = initial.currentUid;
  assert.equal(uids(initial).includes(activeUid), true);

  const reordered = applyReorderQueue(initial, 0, 2);
  assert.equal(reordered.moved, true);
  assert.equal(reordered.currentUid, activeUid, 'reorder must keep the active UID');
  assert.equal(reordered.queue[reordered.queueIndex].uid, activeUid);
  assert.equal(reordered.queueIndex, 0, 'queueIndex must follow the active UID after moves');
  assert.deepEqual(
    reordered.queue.map((e) => e.track.title),
    ['Track 2', 'Track 3', 'Track 1'],
  );

  const normalized = normalizeQueueSnapshot({ ...reordered, queueIndex: 2, currentUid: activeUid });
  assert.equal(normalized.queueIndex, 0, 'normalize must recompute index from currentUid');
  assert.equal(normalizeQueueSnapshot({ queue: [initial.queue[0]], currentUid: 'gone-uid' }).queueIndex, -1);
  assert.equal(normalizeQueueSnapshot({ queue: [initial.queue[0]], queueIndex: 7 }).currentUid, null);

  const invalid = applyReorderQueue(reordered, 5, 0);
  assert.equal(invalid.moved, false);
  assert.equal(invalid.currentUid, activeUid);
});

test('Phase 20: applyEnqueueNext inserts immediately after active and keeps base queue anchored', () => {
  const initial = applyReplaceQueue([track(1), track(2)], 0);
  const first = applyEnqueueNext(initial, track(98, 'Next 1'));
  assert.equal(first.currentUid, initial.currentUid);
  assert.equal(first.queueIndex, 0);
  assert.deepEqual(first.queue.map((e) => e.track.title), ['Track 1', 'Next 1', 'Track 2']);
  assert.equal(first.queue[1].uid.startsWith('q-'), true);
  assert.equal(new Set(uids(first)).size, first.queue.length, 'entries must have unique UIDs');
  assert.deepEqual(first.baseQueue.map((e) => e.track.title), ['Track 1', 'Next 1', 'Track 2']);

  // Consecutive Play Next calls currently insert before the previous inserted entry (LIFO);
  // the documented contract is "immediately after active" per OMNISTREAM_UI_REDESIGN_PLAN.md:220.
  const second = applyEnqueueNext(first, track(99, 'Next 2'));
  assert.equal(second.queue[1].track.title, 'Next 2');
  assert.equal(second.queue[2].track.title, 'Next 1');
  assert.deepEqual(second.baseQueue.map((e) => e.track.title), ['Track 1', 'Next 2', 'Next 1', 'Track 2']);

  const empty = applyEnqueueNext({ queue: [], baseQueue: null, currentUid: null, queueIndex: -1 }, track(3));
  assert.equal(empty.queue.length, 1);
  assert.equal(empty.queueIndex, -1);
  assert.equal(empty.currentUid, null);
  assert.equal(applyEnqueueNext(empty, null).queue.length, 1);
});

test('Phase 20: shuffle preserves the active prefix and restores exact base order by UID', () => {
  const initial = applyReplaceQueue([track(1), track(2), track(3), track(4), track(5)], 1);
  const activeUid = initial.currentUid;
  const deterministic = () => 0;
  const shuffled = applyToggleShuffle(initial, true, deterministic);
  assert.equal(shuffled.currentUid, activeUid);
  assert.equal(shuffled.queueIndex, 1);
  assert.equal(shuffled.queue[0].uid, initial.queue[0].uid, 'played prefix must stay pinned');
  assert.equal(shuffled.queue[1].uid, activeUid, 'active entry must stay pinned');
  assert.deepEqual(shuffled.queue.slice(2).map((e) => e.track.title), ['Track 4', 'Track 5', 'Track 3']);
  assert.deepEqual(shuffled.baseQueue.map((e) => e.uid), uids(initial));

  // Remove one upcoming entry while shuffled, then unshuffle: base order of survivors must be restored.
  const removedUid = shuffled.queue[4].uid;
  const removed = applyRemoveQueueEntry(shuffled, removedUid);
  const restored = applyToggleShuffle(removed, false);
  assert.equal(restored.currentUid, activeUid);
  assert.equal(restored.queueIndex, 1);
  assert.equal(restored.baseQueue, null);
  assert.deepEqual(
    restored.queue.map((e) => e.uid),
    uids(initial).filter((uid) => uid !== removedUid),
  );

  const idle = applyToggleShuffle({ queue: initial.queue, baseQueue: null, currentUid: null, queueIndex: -1 }, true, deterministic);
  assert.equal(idle.queueIndex, -1);
  assert.deepEqual(idle.queue.map((e) => e.track.title), ['Track 2', 'Track 3', 'Track 4', 'Track 5', 'Track 1']);
  assert.equal(idle.currentUid, null);
});

test('Phase 20: base queue helpers deduplicate UIDs and anchor Play Next inserts', () => {
  const entries = applyReplaceQueue([track(1), track(2), track(3)]).queue;
  assert.equal(insertIntoBaseQueue(entries, entries[1], 'next', entries[0].uid).length, 3, 'duplicate UID must not be inserted');
  const inserted = insertIntoBaseQueue(entries, { uid: 'uid-x', track: track(9) }, 'next', entries[0].uid);
  assert.deepEqual(inserted.map((e) => e.uid), [entries[0].uid, 'uid-x', entries[1].uid, entries[2].uid]);
  assert.equal(insertIntoBaseQueue(entries, { uid: 'uid-y', track: track(10) }, 'next', 'missing-anchor')[0].uid, 'uid-y');
  assert.equal(insertIntoBaseQueue(entries, { uid: 'uid-z', track: track(11) }, 'last').at(-1).uid, 'uid-z');

  const restored = restoreOrderFromBase(
    [entries[2], { uid: 'uid-new', track: track(12) }, entries[0]],
    [...entries, { uid: 'uid-new', track: track(12) }],
    entries[0].uid,
  );
  assert.deepEqual(restored.queue.map((e) => e.uid), [entries[0].uid, entries[2].uid, 'uid-new'], 'base order wins for survivors');
  assert.equal(restored.queueIndex, 0);
});

test('Phase 20: stepping honors repeat/shuffle, prunes consumed entries, and remove/clear keep UIDs stable', () => {
  const initial = applyReplaceQueue([track(1), track(2), track(3)], 0);
  const repeated = stepQueueWithOptions(initial, 1, { isAutoAdvance: true, repeat: 'one' });
  assert.equal(repeated.repeated, true);
  assert.equal(repeated.track.title, 'Track 1');
  assert.equal(repeated.queueIndex, 0);

  const wrapped = stepQueueWithOptions(initial, -1, { repeat: 'all' });
  assert.equal(wrapped.queueIndex, 2);
  assert.equal(wrapped.track.title, 'Track 3');
  assert.equal(stepQueueWithOptions(initial, 1, { shuffle: true }).queueIndex, 1, 'shuffled order is traversed linearly');

  const stepped = applyStepQueue(initial, 1);
  assert.equal(stepped.track.title, 'Track 2');
  assert.equal(stepped.currentUid, initial.queue[1].uid, 'forward step consumes the previous active entry');
  assert.equal(stepped.queue.some((e) => e.uid === initial.currentUid), false);

  const last = applyEnqueueLast(stepped, track(4));
  assert.equal(last.queue.at(-1).track.title, 'Track 4');
  assert.equal(last.currentUid, stepped.currentUid);
  const cleared = applyClearUpcoming(last);
  assert.deepEqual(cleared.queue.map((e) => e.uid), [stepped.currentUid]);
  assert.equal(cleared.currentUid, stepped.currentUid);
  assert.equal(cleared.baseQueue.length, 1);

  const three = applyReplaceQueue([track(1), track(2), track(3)], 1);
  const removedActive = applyRemoveQueueEntry(three, three.currentUid);
  assert.equal(removedActive.queue.length, 2);
  assert.equal(removedActive.currentUid, three.queue[2].uid);
  assert.equal(removedActive.queueIndex, 1);
});

test('Phase 20: restoreQueueEntries deduplicates UIDs, resolves active UID, and syncs counter', () => {
  const base = applyReplaceQueue([track(1), track(2), track(3)], 1);
  const restored = restoreQueueEntries(
    [...base.queue, base.queue[0], { uid: '', track: track(4) }, { track: track(5) }],
    base.currentUid,
  );
  assert.equal(restored.queue.length, 3);
  assert.equal(restored.queueIndex, 1);
  assert.equal(restored.activeTrack.title, 'Track 2');
  const fresh = applyEnqueueLast(restored, track(6));
  assert.equal(new Set(uids(fresh)).size, fresh.queue.length, 'restored counter must not collide with new UIDs');
  const idle = restoreQueueEntries(base.queue, 'unknown-uid');
  assert.equal(idle.queueIndex, -1);
  assert.equal(idle.activeTrack, null);
});
