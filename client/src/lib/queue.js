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
  if (!state.queue.length || state.queueIndex < 0) {
    const replaced = replaceQueueWithTracks([track], 0);
    return { queue: replaced.queue, queueIndex: replaced.queueIndex };
  }
  const entry = createQueueEntry(track);
  const insertAt = Math.min(state.queueIndex + 1, state.queue.length);
  const nextQueue = [
    ...state.queue.slice(0, insertAt),
    entry,
    ...state.queue.slice(insertAt),
  ];
  return { queue: nextQueue, queueIndex: insertAt };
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
      queueIndex: targetIdx,
      track: state.queue[targetIdx].track,
    };
  }
  const targetIdx = state.queueIndex + delta;
  if (targetIdx < 0 || targetIdx >= state.queue.length) {
    return null;
  }
  return {
    queueIndex: targetIdx,
    track: state.queue[targetIdx].track,
  };
}
