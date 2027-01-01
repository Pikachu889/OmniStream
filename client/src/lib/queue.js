import { areTracksAliases, getSuggestionTrackKey } from './suggestions.js';

let nextEntryCounter = 1;

export function getTrackKey(track) {
  if (!track) return '';
  if (track._kind === 'live') {
    return `live:${track.provider || 'provider'}:${track.external_id || track.title || ''}`;
  }
  if (track.master_track_id != null) {
    return `local:${track.master_track_id}`;
  }
  return `track:${track.title || ''}:${track.artists || ''}`;
}

export function createQueueEntry(track) {
  const uid = `q-${nextEntryCounter++}-${getTrackKey(track)}`;
  return { uid, track };
}

export function replaceQueueWithTracks(tracks = [], startIndex = 0) {
  const valid = (tracks || []).filter(Boolean);
  if (valid.length === 0) {
    return { queue: [], queueIndex: -1, activeTrack: null };
  }
  const safeStart = Math.min(Math.max(startIndex, 0), valid.length - 1);
  const queue = valid.map(createQueueEntry);
  return {
    queue,
    queueIndex: safeStart,
    activeTrack: queue[safeStart].track,
  };
}

export function enqueueNext(state, track) {
  if (!track) return state;
  const entry = createQueueEntry(track);
  const { queue, queueIndex } = state;

  if (queue.length === 0 || queueIndex < 0) {
    return {
      queue: [entry, ...queue],
      queueIndex: queueIndex >= 0 ? queueIndex + 1 : -1,
    };
  }

  const insertAt = Math.min(queueIndex + 1, queue.length);
  const nextQueue = [
    ...queue.slice(0, insertAt),
    entry,
    ...queue.slice(insertAt),
  ];
  return { queue: nextQueue, queueIndex };
}

export function playTrackImmediate(state, track) {
  if (!track) return state;
  const replaced = replaceQueueWithTracks([track], 0);
  return { queue: replaced.queue, queueIndex: replaced.queueIndex };
}

export function enqueueLast(state, track) {
  if (!track) return state;
  const entry = createQueueEntry(track);
  return {
    queue: [...state.queue, entry],
    queueIndex: state.queueIndex,
  };
}

export function removeQueueEntry(state, uid) {
  const idx = state.queue.findIndex((entry) => entry.uid === uid);
  if (idx === -1) return state;

  const nextQueue = state.queue.filter((entry) => entry.uid !== uid);
  let nextIndex = state.queueIndex;

  if (nextQueue.length === 0) {
    nextIndex = -1;
  } else if (idx < state.queueIndex) {
    nextIndex = state.queueIndex - 1;
  } else if (idx === state.queueIndex) {
    nextIndex = Math.min(idx, nextQueue.length - 1);
  }

  return { queue: nextQueue, queueIndex: nextIndex };
}

export function clearUpcomingQueue(state) {
  if (state.queueIndex < 0 || state.queueIndex >= state.queue.length) {
    return { queue: [], queueIndex: -1 };
  }
  const current = state.queue[state.queueIndex];
  return {
    queue: [current],
    queueIndex: 0,
  };
}

export function stepQueue(state, delta) {
  if (!state.queue.length) return null;
  if (state.queueIndex < 0) {
    const targetIdx = delta >= 0 ? 0 : state.queue.length - 1;
    return {
      queue: state.queue,
      queueIndex: targetIdx,
      track: state.queue[targetIdx].track,
    };
  }
  const targetIdx = state.queueIndex + delta;
  if (targetIdx < 0 || targetIdx >= state.queue.length) {
    return null;
  }

  if (delta > 0) {
    const queue = state.queue.filter((_, idx) => idx !== state.queueIndex);
    const nextIndex = targetIdx - 1;
    return {
      queue,
      queueIndex: nextIndex,
      track: queue[nextIndex].track,
    };
  }

  return {
    queue: state.queue,
    queueIndex: targetIdx,
    track: state.queue[targetIdx].track,
  };
}

export function syncEntryCounterFromEntries(entries = []) {
  let maxId = nextEntryCounter - 1;
  for (const entry of entries || []) {
    const match = typeof entry?.uid === 'string' ? entry.uid.match(/^q-(\d+)-/) : null;
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed > maxId) maxId = parsed;
    }
  }
  if (maxId >= nextEntryCounter) {
    nextEntryCounter = maxId + 1;
  }
  return nextEntryCounter;
}

export function restoreQueueEntries(entries = [], currentUid = null) {
  const valid = (entries || []).filter((entry) => entry && entry.track && typeof entry.uid === 'string' && entry.uid);
  const seen = new Set();
  const queue = [];
  for (const entry of valid) {
    if (seen.has(entry.uid)) continue;
    seen.add(entry.uid);
    queue.push({ uid: entry.uid, track: entry.track });
  }
  syncEntryCounterFromEntries(queue);
  if (queue.length === 0) {
    return { queue: [], queueIndex: -1, activeTrack: null };
  }
  if (!currentUid) {
    return { queue, queueIndex: -1, activeTrack: null };
  }
  const matchedIndex = queue.findIndex((entry) => entry.uid === currentUid);
  if (matchedIndex < 0) {
    return { queue, queueIndex: -1, activeTrack: null };
  }
  return {
    queue,
    queueIndex: matchedIndex,
    activeTrack: queue[matchedIndex].track,
  };
}

export function shuffleQueueEntries(state, randomFn = Math.random) {
  const { queue = [], queueIndex = -1 } = state || {};
  if (queue.length <= 1) return { queue, queueIndex };
  if (queueIndex < 0 || queueIndex >= queue.length) {
    const copy = [...queue];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(randomFn() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return { queue: copy, queueIndex };
  }
  // Keep prefix through the active track pinned, Fisher-Yates shuffle upcoming suffix once.
  const prefix = queue.slice(0, queueIndex + 1);
  const suffix = queue.slice(queueIndex + 1);
  for (let i = suffix.length - 1; i > 0; i -= 1) {
    const j = Math.floor(randomFn() * (i + 1));
    [suffix[i], suffix[j]] = [suffix[j], suffix[i]];
  }
  return { queue: [...prefix, ...suffix], queueIndex };
}

export function insertIntoBaseQueue(baseQueue = [], entry, mode = 'last', anchorUid = null) {
  if (!entry) return Array.isArray(baseQueue) ? baseQueue : [];
  const base = Array.isArray(baseQueue) ? [...baseQueue] : [];
  if (base.some((item) => item?.uid === entry.uid)) return base;
  if (mode === 'next') {
    if (anchorUid) {
      const anchorIdx = base.findIndex((item) => item?.uid === anchorUid);
      if (anchorIdx >= 0) {
        base.splice(anchorIdx + 1, 0, entry);
        return base;
      }
    }
    base.unshift(entry);
    return base;
  }
  base.push(entry);
  return base;
}

export function restoreOrderFromBase(activeQueue = [], baseQueue = [], currentUid = null) {
  const survivingByUid = new Map();
  for (const entry of activeQueue || []) {
    if (entry?.uid) survivingByUid.set(entry.uid, entry);
  }
  const restored = [];
  for (const entry of baseQueue || []) {
    if (entry?.uid && survivingByUid.has(entry.uid)) {
      restored.push(survivingByUid.get(entry.uid));
      survivingByUid.delete(entry.uid);
    }
  }
  for (const remaining of survivingByUid.values()) {
    restored.push(remaining);
  }
  if (restored.length === 0) {
    return { queue: [], queueIndex: -1 };
  }
  const idx = currentUid ? restored.findIndex((entry) => entry.uid === currentUid) : -1;
  return {
    queue: restored,
    queueIndex: idx >= 0 ? idx : -1,
  };
}

export function reorderQueueEntries(state, fromIndex, toIndex) {
  const queue = Array.isArray(state?.queue) ? state.queue : [];
  const queueIndex = typeof state?.queueIndex === 'number' ? state.queueIndex : -1;
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    fromIndex >= queue.length ||
    toIndex < 0 ||
    toIndex >= queue.length ||
    fromIndex === toIndex
  ) {
    return { queue, queueIndex, moved: false };
  }
  const currentUid = queueIndex >= 0 && queue[queueIndex] ? queue[queueIndex].uid : (state?.currentUid || null);
  const nextQueue = [...queue];
  const [movedEntry] = nextQueue.splice(fromIndex, 1);
  nextQueue.splice(toIndex, 0, movedEntry);
  const nextIndex = currentUid ? nextQueue.findIndex((entry) => entry.uid === currentUid) : -1;
  return {
    queue: nextQueue,
    queueIndex: nextIndex,
    currentUid: nextIndex >= 0 ? currentUid : null,
    moved: true,
  };
}

export function normalizeQueueSnapshot(state) {
  const queue = Array.isArray(state?.queue) ? state.queue : [];
  const hasBase = Array.isArray(state?.baseQueue) && state.baseQueue.length > 0;
  const baseQueue = hasBase ? state.baseQueue : null;
  let currentUid = typeof state?.currentUid === 'string' && state.currentUid ? state.currentUid : null;
  let queueIndex = typeof state?.queueIndex === 'number' ? state.queueIndex : -1;
  if (currentUid) {
    const matched = queue.findIndex((e) => e?.uid === currentUid);
    queueIndex = matched;
    if (matched < 0) currentUid = null;
  } else if (queueIndex >= 0 && queueIndex < queue.length && queue[queueIndex]?.uid) {
    currentUid = queue[queueIndex].uid;
  } else {
    queueIndex = -1;
    currentUid = null;
  }
  return { queue, baseQueue, currentUid, queueIndex };
}

export function applyReplaceQueue(tracks = [], startIndex = 0) {
  const replaced = replaceQueueWithTracks(tracks, startIndex);
  const currentUid = replaced.queueIndex >= 0 ? replaced.queue[replaced.queueIndex]?.uid || null : null;
  return {
    queue: replaced.queue,
    baseQueue: replaced.queue.length ? [...replaced.queue] : null,
    currentUid,
    queueIndex: replaced.queueIndex,
    activeTrack: replaced.activeTrack,
  };
}

export function applyPlayTrackImmediate(track) {
  if (!track) {
    return { queue: [], baseQueue: null, currentUid: null, queueIndex: -1, activeTrack: null };
  }
  const replaced = replaceQueueWithTracks([track], 0);
  const currentUid = replaced.queue[0]?.uid || null;
  return {
    queue: replaced.queue,
    baseQueue: null,
    currentUid,
    queueIndex: replaced.queueIndex,
    activeTrack: replaced.activeTrack,
  };
}

export function applyEnqueueNext(state, track) {
  const snap = normalizeQueueSnapshot(state);
  if (!track) return snap;
  const entry = createQueueEntry(track);
  let nextQueue;
  let nextIndex;
  if (snap.queue.length === 0 || snap.queueIndex < 0) {
    nextQueue = [entry, ...snap.queue];
    nextIndex = -1;
  } else {
    const insertAt = Math.min(snap.queueIndex + 1, snap.queue.length);
    nextQueue = [
      ...snap.queue.slice(0, insertAt),
      entry,
      ...snap.queue.slice(insertAt),
    ];
    nextIndex = snap.queueIndex;
  }
  const nextBase = snap.baseQueue
    ? insertIntoBaseQueue(snap.baseQueue, entry, 'next', snap.currentUid)
    : null;
  return {
    queue: nextQueue,
    baseQueue: nextBase,
    currentUid: snap.currentUid,
    queueIndex: nextIndex,
  };
}

export function applyEnqueueLast(state, track) {
  const snap = normalizeQueueSnapshot(state);
  if (!track) return snap;
  const entry = createQueueEntry(track);
  const nextQueue = [...snap.queue, entry];
  const nextBase = snap.baseQueue
    ? insertIntoBaseQueue(snap.baseQueue, entry, 'last')
    : null;
  return {
    queue: nextQueue,
    baseQueue: nextBase,
    currentUid: snap.currentUid,
    queueIndex: snap.queueIndex,
  };
}

export function applyRemoveQueueEntry(state, uid) {
  const snap = normalizeQueueSnapshot(state);
  const idx = snap.queue.findIndex((entry) => entry.uid === uid);
  if (idx === -1) return snap;
  const nextQueue = snap.queue.filter((entry) => entry.uid !== uid);
  const nextBase = snap.baseQueue ? snap.baseQueue.filter((entry) => entry.uid !== uid) : null;
  if (nextQueue.length === 0) {
    return { queue: [], baseQueue: null, currentUid: null, queueIndex: -1 };
  }
  let nextIndex = snap.queueIndex;
  let nextCurrentUid = snap.currentUid;
  if (snap.currentUid) {
    if (uid === snap.currentUid) {
      nextIndex = Math.min(idx, nextQueue.length - 1);
      nextCurrentUid = nextQueue[nextIndex]?.uid || null;
    } else {
      nextIndex = nextQueue.findIndex((entry) => entry.uid === snap.currentUid);
      if (nextIndex < 0) nextCurrentUid = null;
    }
  } else {
    nextIndex = -1;
    nextCurrentUid = null;
  }
  return {
    queue: nextQueue,
    baseQueue: nextBase && nextBase.length > 0 ? nextBase : null,
    currentUid: nextCurrentUid,
    queueIndex: nextIndex,
  };
}

export function applyClearUpcoming(state) {
  const snap = normalizeQueueSnapshot(state);
  if (snap.queueIndex < 0 || snap.queueIndex >= snap.queue.length) {
    return { queue: [], baseQueue: null, currentUid: null, queueIndex: -1 };
  }
  const current = snap.queue[snap.queueIndex];
  return {
    queue: [current],
    baseQueue: [current],
    currentUid: current.uid,
    queueIndex: 0,
  };
}

export function applyReorderQueue(state, fromIndex, toIndex) {
  const snap = normalizeQueueSnapshot(state);
  const reordered = reorderQueueEntries(snap, fromIndex, toIndex);
  if (!reordered.moved) {
    return { ...snap, moved: false };
  }
  let nextBase = snap.baseQueue ? [...snap.baseQueue] : null;
  if (nextBase) {
    const movedEntry = reordered.queue[toIndex];
    const baseFrom = nextBase.findIndex((entry) => entry?.uid === movedEntry?.uid);
    if (baseFrom >= 0) {
      nextBase.splice(baseFrom, 1);
      const nextNeighborUid = reordered.queue[toIndex + 1]?.uid || null;
      const prevNeighborUid = toIndex > 0 ? reordered.queue[toIndex - 1]?.uid || null : null;
      if (nextNeighborUid) {
        const neighborIdx = nextBase.findIndex((entry) => entry?.uid === nextNeighborUid);
        if (neighborIdx >= 0) {
          nextBase.splice(neighborIdx, 0, movedEntry);
        } else {
          nextBase.push(movedEntry);
        }
      } else if (prevNeighborUid) {
        const prevIdx = nextBase.findIndex((entry) => entry?.uid === prevNeighborUid);
        if (prevIdx >= 0) {
          nextBase.splice(prevIdx + 1, 0, movedEntry);
        } else {
          nextBase.push(movedEntry);
        }
      } else {
        nextBase.unshift(movedEntry);
      }
    }
  }
  return {
    queue: reordered.queue,
    baseQueue: nextBase,
    currentUid: reordered.currentUid,
    queueIndex: reordered.queueIndex,
    moved: true,
  };
}

export function applyToggleShuffle(state, nextShuffle, randomFn = Math.random) {
  const snap = normalizeQueueSnapshot(state);
  if (nextShuffle) {
    const savedBase = [...snap.queue];
    const shuffled = shuffleQueueEntries({ queue: snap.queue, queueIndex: snap.queueIndex }, randomFn);
    const nextIndex = snap.currentUid ? shuffled.queue.findIndex((e) => e.uid === snap.currentUid) : -1;
    return {
      queue: shuffled.queue,
      baseQueue: savedBase.length > 0 ? savedBase : null,
      currentUid: nextIndex >= 0 ? snap.currentUid : null,
      queueIndex: nextIndex,
    };
  }
  if (snap.baseQueue && snap.baseQueue.length > 0) {
    const restored = restoreOrderFromBase(snap.queue, snap.baseQueue, snap.currentUid);
    const nextIndex = snap.currentUid ? restored.queue.findIndex((e) => e.uid === snap.currentUid) : -1;
    return {
      queue: restored.queue,
      baseQueue: null,
      currentUid: nextIndex >= 0 ? snap.currentUid : null,
      queueIndex: nextIndex,
    };
  }
  return {
    ...snap,
    baseQueue: null,
  };
}

export function applyStepQueue(state, delta, options = {}) {
  const snap = normalizeQueueSnapshot(state);
  const target = stepQueueWithOptions({ queue: snap.queue, queueIndex: snap.queueIndex }, delta, options);
  if (!target) return null;
  const currentUid = target.queueIndex >= 0 && target.queue[target.queueIndex]
    ? target.queue[target.queueIndex].uid
    : null;
  const survivingUids = new Set(target.queue.map((e) => e.uid));
  const nextBase = snap.baseQueue
    ? snap.baseQueue.filter((e) => survivingUids.has(e.uid))
    : null;
  const next = {
    queue: target.queue,
    baseQueue: nextBase && nextBase.length > 0 ? nextBase : null,
    currentUid,
    queueIndex: target.queueIndex,
    track: target.track,
    repeated: Boolean(target.repeated),
  };
  if (options.isAutoAdvance && options.repeat === 'off' && snap.currentUid && snap.currentUid !== currentUid) {
    return { ...next, ...applyRemoveQueueEntry(next, snap.currentUid) };
  }
  return next;
}

export function stepQueueWithOptions(state, delta, options = {}) {
  const {
    repeat = 'off',
    shuffle = false,
    isAutoAdvance = false,
    preserveHistory = false,
  } = options;
  const queue = state?.queue || [];
  const queueIndex = typeof state?.queueIndex === 'number' ? state.queueIndex : -1;
  if (!queue.length) return null;

  if (isAutoAdvance && repeat === 'one' && queueIndex >= 0 && queueIndex < queue.length) {
    return {
      queue,
      queueIndex,
      track: queue[queueIndex].track,
      repeated: true,
    };
  }

  // Always traverse the current active queue order linearly (shuffle already reordered upcoming suffix once).
  if (repeat === 'all' || shuffle || preserveHistory) {
    if (queueIndex < 0) {
      const idx = delta >= 0 ? 0 : queue.length - 1;
      return { queue, queueIndex: idx, track: queue[idx].track, repeated: false };
    }
    let nextIndex = queueIndex + delta;
    if (repeat === 'all') {
      nextIndex = ((nextIndex % queue.length) + queue.length) % queue.length;
    } else if (nextIndex < 0 || nextIndex >= queue.length) {
      return null;
    }
    return { queue, queueIndex: nextIndex, track: queue[nextIndex].track, repeated: false };
  }

  const stepped = stepQueue(state, delta);
  if (!stepped) return null;
  return { ...stepped, repeated: false };
}

export function applyReplaceUpcoming(state, newTracks = []) {
  const snap = normalizeQueueSnapshot(state);
  const incomingEntries = (Array.isArray(newTracks) ? newTracks : [])
    .map((item) => item?.track || item)
    .filter(Boolean)
    .map(createQueueEntry);

  if (snap.queue.length === 0 || snap.queueIndex < 0) {
    return {
      queue: incomingEntries,
      baseQueue: incomingEntries.length > 0 ? [...incomingEntries] : null,
      currentUid: null,
      queueIndex: -1,
    };
  }

  // Strictly protect currentUid and the played prefix through queueIndex
  const prefix = snap.queue.slice(0, snap.queueIndex + 1);
  const nextQueue = [...prefix, ...incomingEntries];
  const prefixUids = new Set(prefix.map((entry) => entry.uid));
  const preservedBase = snap.baseQueue
    ? snap.baseQueue.filter((entry) => prefixUids.has(entry.uid))
    : [...prefix];
  const nextBase = [...preservedBase, ...incomingEntries];

  return {
    queue: nextQueue,
    baseQueue: nextBase.length > 0 ? nextBase : null,
    currentUid: snap.currentUid,
    queueIndex: snap.queueIndex,
  };
}

export function applySwapUpcomingEntry(state, targetUid, replacementTrack) {
  const snap = normalizeQueueSnapshot(state);
  const track = replacementTrack?.track || replacementTrack;
  if (!targetUid || !track) return { ...snap, swapped: false };
  // Refuse to modify currentUid or played entries before queueIndex
  if (snap.currentUid && targetUid === snap.currentUid) {
    return { ...snap, swapped: false };
  }
  const idx = snap.queue.findIndex((entry) => entry.uid === targetUid);
  if (idx < 0) return { ...snap, swapped: false };
  if (snap.queueIndex >= 0 && idx <= snap.queueIndex) {
    return { ...snap, swapped: false };
  }

  const replacementEntry = createQueueEntry(track);
  const nextQueue = snap.queue.map((entry, i) => (i === idx ? replacementEntry : entry));
  const nextBase = snap.baseQueue
    ? snap.baseQueue.map((entry) => (entry.uid === targetUid ? replacementEntry : entry))
    : null;

  return {
    queue: nextQueue,
    baseQueue: nextBase && nextBase.length > 0 ? nextBase : null,
    currentUid: snap.currentUid,
    queueIndex: snap.queueIndex,
    swapped: true,
    replacedUid: targetUid,
    newUid: replacementEntry.uid,
  };
}

export function filterUniqueSuggestions(suggestions = [], existingTracks = [], dismissedKeys = null) {
  const dismissed = dismissedKeys instanceof Set
    ? dismissedKeys
    : new Set(Array.isArray(dismissedKeys) ? dismissedKeys : []);
  const dismissedLower = new Set();
  for (const k of dismissed) {
    if (typeof k === 'string' && k) dismissedLower.add(k.toLowerCase());
  }
  const acceptedTracks = (Array.isArray(existingTracks) ? existingTracks : [])
    .map((item) => item?.track || item)
    .filter(Boolean);
  const result = [];

  for (const item of Array.isArray(suggestions) ? suggestions : []) {
    const track = item?.track || item;
    if (!track || typeof track !== 'object') continue;
    const legacyKey = getTrackKey(track);
    const sugKey = getSuggestionTrackKey(track);
    const peKey = track.provider && track.external_id
      ? `live:${String(track.provider).trim()}:${String(track.external_id).trim()}`.toLowerCase()
      : '';
    if (
      (legacyKey && (dismissed.has(legacyKey) || dismissedLower.has(legacyKey.toLowerCase()))) ||
      (sugKey && (dismissed.has(sugKey) || dismissedLower.has(sugKey.toLowerCase()))) ||
      (peKey && dismissedLower.has(peKey))
    ) {
      continue;
    }
    const isDuplicate = acceptedTracks.some((existing) => areTracksAliases(existing, track));
    if (isDuplicate) continue;
    acceptedTracks.push(track);
    result.push(item);
  }
  return result;
}
