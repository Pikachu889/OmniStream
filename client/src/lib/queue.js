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
  const matchedIndex = currentUid ? queue.findIndex((entry) => entry.uid === currentUid) : -1;
  const queueIndex = matchedIndex >= 0 ? matchedIndex : 0;
  return {
    queue,
    queueIndex,
    activeTrack: queue[queueIndex].track,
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
    queueIndex: idx >= 0 ? idx : 0,
  };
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
