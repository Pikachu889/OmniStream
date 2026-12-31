import { useSyncExternalStore } from 'react';
import { fetchLikedStates, setTrackLiked } from '../api';
import { sanitizeSessionUrl } from './playbackSession.js';

export function getLikeKey(track) {
  if (!track) return '';
  if (track.master_track_id != null) {
    return `local:${Number(track.master_track_id)}`;
  }
  if (track.provider && track.external_id) {
    return `live:${track.provider}:${track.external_id}`;
  }
  return '';
}

export function getTrackLikeQuery(track) {
  if (!track) return null;
  if (track.master_track_id != null) {
    return { master_track_id: Number(track.master_track_id) };
  }
  if (track.provider && track.external_id) {
    return { provider: String(track.provider), external_id: String(track.external_id) };
  }
  return null;
}

export function getTrackLikePayload(track, liked) {
  const base = { liked: Boolean(liked) };
  if (track?.master_track_id != null) {
    base.master_track_id = Number(track.master_track_id);
  }
  if (track?.provider) base.provider = String(track.provider);
  if (track?.external_id) base.external_id = String(track.external_id);
  if (liked) {
    if (track?.title) base.title = String(track.title).slice(0, 255);
    if (track?.artists) {
      base.artists = Array.isArray(track.artists)
        ? track.artists.map((a) => String(a).trim()).filter(Boolean)
        : String(track.artists).split(',').map((a) => a.trim()).filter(Boolean);
    }
    const durationMs = Number(track?.duration_ms) || (Number(track?.duration_seconds) ? Math.round(Number(track.duration_seconds) * 1000) : 0);
    if (durationMs > 0) base.duration_ms = durationMs;
    if (track?.isrc) base.isrc = String(track.isrc);
    const artwork = sanitizeSessionUrl(track?._kind === 'live' ? track?.artwork_url : track?.cover_art_url);
    if (artwork) base.artwork_url = artwork;
    const canonical = sanitizeSessionUrl(track?.canonical_url);
    if (canonical) base.canonical_url = canonical;
    const embed = sanitizeSessionUrl(track?.embed_url);
    if (embed) base.embed_url = embed;
  }
  return base;
}

export function getTrackAliasKeys(track) {
  if (!track) return [];
  const keys = [];
  const seen = new Set();
  const push = (k) => {
    if (k && !seen.has(k)) {
      seen.add(k);
      keys.push(k);
    }
  };
  if (track.master_track_id != null) {
    push(`local:${Number(track.master_track_id)}`);
  }
  if (track.provider && track.external_id) {
    push(`live:${track.provider}:${track.external_id}`);
  }
  if (Array.isArray(track.sources)) {
    for (const src of track.sources) {
      const p = src?.provider || src?.platform;
      const ext = src?.external_id || src?.external_track_id;
      if (p && ext) push(`live:${p}:${ext}`);
    }
  }
  return keys;
}

const LIKES_SYNC_CHANNEL = 'omnistream.likes.sync.v1';

function createLikesStore() {
  let state = {
    userId: null,
    token: '',
    epoch: 0,
    likedByKey: new Map(),
    pendingByKey: new Set(),
    totalCount: 0,
    countLoaded: false,
    version: 0,
    lastError: '',
  };
  const listeners = new Set();
  const confirmedByKey = new Map();
  const mutationGenByKey = new Map();
  const opGenByKey = new Map();
  const aliasToLocalKey = new Map();
  const hydrateControllers = new Set();
  let accountWriteChain = Promise.resolve();
  let syncChannel = null;

  function emit() {
    state = { ...state, version: state.version + 1 };
    for (const listener of listeners) {
      listener();
    }
  }

  function resolveKey(trackOrKey) {
    const key = typeof trackOrKey === 'string' ? trackOrKey : getLikeKey(trackOrKey);
    if (!key) return '';
    return aliasToLocalKey.get(key) || key;
  }

  function resolveAllKeys(track) {
    const rawKeys = getTrackAliasKeys(track);
    const all = new Set();
    for (const raw of rawKeys) {
      all.add(raw);
      const mapped = aliasToLocalKey.get(raw);
      if (mapped) all.add(mapped);
    }
    return Array.from(all);
  }

  function resolveCanonicalForTrack(track) {
    const rawKeys = getTrackAliasKeys(track);
    for (const k of rawKeys) {
      if (k.startsWith('local:')) return k;
    }
    for (const k of rawKeys) {
      const mapped = aliasToLocalKey.get(k);
      if (mapped && mapped.startsWith('local:')) return mapped;
    }
    return rawKeys[0] || '';
  }

  function linkAliases(localKey, aliasKeys = []) {
    if (!localKey || !localKey.startsWith('local:')) return;
    for (const k of aliasKeys) {
      if (k && k !== localKey) aliasToLocalKey.set(k, localKey);
    }
  }

  function setupSyncChannel() {
    if (syncChannel || typeof BroadcastChannel === 'undefined') return;
    try {
      syncChannel = new BroadcastChannel(LIKES_SYNC_CHANNEL);
      syncChannel.unref?.();
      syncChannel.addEventListener('message', (event) => {
        const msg = event?.data;
        if (!msg || msg.type !== 'like_confirmed') return;
        if (!state.userId || String(msg.userId) !== String(state.userId)) return;
        const row = {
          master_track_id: msg.master_track_id ?? null,
          provider: msg.provider || '',
          external_id: msg.external_id || '',
          liked: Boolean(msg.liked),
        };
        const keys = getTrackAliasKeys(row);
        if (!keys.length) return;
        if (keys.some((k) => state.pendingByKey.has(resolveKey(k)) || state.pendingByKey.has(k))) return;

        const canonical = resolveCanonicalForTrack(row);
        if (row.master_track_id != null) {
          linkAliases(`local:${Number(row.master_track_id)}`, keys);
        }
        const liked = Boolean(row.liked);
        const prevConfirmed = confirmedByKey.has(canonical) ? confirmedByKey.get(canonical) : undefined;
        let changed = false;
        const nextMap = new Map(state.likedByKey);
        for (const k of keys) {
          confirmedByKey.set(k, liked);
          if (nextMap.get(k) !== liked) {
            nextMap.set(k, liked);
            changed = true;
          }
        }
        if (canonical && nextMap.get(canonical) !== liked) {
          nextMap.set(canonical, liked);
          changed = true;
        }
        if (changed) {
          const delta = state.countLoaded && prevConfirmed !== undefined && prevConfirmed !== liked
            ? (liked ? 1 : -1)
            : 0;
          state = {
            ...state,
            likedByKey: nextMap,
            totalCount: state.countLoaded ? Math.max(0, state.totalCount + delta) : state.totalCount,
          };
          emit();
        }
      });
    } catch {
      syncChannel = null;
    }
  }

  function broadcastConfirmed(row) {
    if (!state.userId || !syncChannel) return;
    try {
      syncChannel.postMessage({
        type: 'like_confirmed',
        userId: state.userId,
        master_track_id: row.master_track_id ?? null,
        provider: row.provider || '',
        external_id: row.external_id || '',
        liked: Boolean(row.liked),
      });
    } catch {
      // Ignore BroadcastChannel errors
    }
  }

  function setAccount(token, userId) {
    const nextToken = token || '';
    const nextUserId = userId != null ? String(userId) : null;
    if (state.token === nextToken && state.userId === nextUserId) return;
    for (const controller of hydrateControllers) {
      controller.abort();
    }
    hydrateControllers.clear();
    confirmedByKey.clear();
    mutationGenByKey.clear();
    opGenByKey.clear();
    aliasToLocalKey.clear();
    accountWriteChain = Promise.resolve();
    state = {
      userId: nextUserId,
      token: nextToken,
      epoch: state.epoch + 1,
      likedByKey: new Map(),
      pendingByKey: new Set(),
      totalCount: 0,
      countLoaded: false,
      version: state.version + 1,
      lastError: '',
    };
    if (nextUserId) {
      setupSyncChannel();
    } else if (syncChannel) {
      try { syncChannel.close(); } catch {}
      syncChannel = null;
    }
    for (const listener of listeners) {
      listener();
    }
  }

  function setTotalCount(count) {
    const safe = Math.max(0, Number(count) || 0);
    if (state.totalCount === safe && state.countLoaded) return;
    state = { ...state, totalCount: safe, countLoaded: true, version: state.version + 1 };
    for (const listener of listeners) listener();
  }

  function getLiked(track) {
    const canonical = resolveCanonicalForTrack(track);
    if (canonical && state.likedByKey.has(canonical)) {
      return state.likedByKey.get(canonical) === true;
    }
    for (const k of resolveAllKeys(track)) {
      if (state.likedByKey.has(k)) return state.likedByKey.get(k) === true;
    }
    return false;
  }

  function isPending(track) {
    for (const k of resolveAllKeys(track)) {
      if (state.pendingByKey.has(k)) return true;
    }
    return false;
  }

  function hydrateRows(rows = [], previousSnapshot = state, startMutationGens = null) {
    if (previousSnapshot.epoch !== state.epoch) return;
    let changed = false;
    const nextMap = new Map(state.likedByKey);
    for (const row of rows) {
      if (!row) continue;
      const keys = getTrackAliasKeys(row);
      if (!keys.length) continue;
      if (row.master_track_id != null) {
        linkAliases(`local:${Number(row.master_track_id)}`, keys);
      }
      const allKeys = new Set(keys);
      for (const k of keys) {
        const mapped = aliasToLocalKey.get(k);
        if (mapped) allKeys.add(mapped);
      }
      const blocked = Array.from(allKeys).some((key) => {
        if (state.pendingByKey.has(key) || previousSnapshot.pendingByKey.has(key)) return true;
        if (startMutationGens) {
          const startedAt = startMutationGens.get(key) || 0;
          if ((mutationGenByKey.get(key) || 0) !== startedAt) return true;
        }
        return state.likedByKey.get(key) !== previousSnapshot.likedByKey.get(key);
      });
      if (blocked) continue;

      const liked = Boolean(row.liked);
      for (const k of allKeys) {
        confirmedByKey.set(k, liked);
        if (nextMap.get(k) !== liked) {
          nextMap.set(k, liked);
          changed = true;
        }
      }
    }
    if (changed) {
      state = { ...state, likedByKey: nextMap, version: state.version + 1 };
      for (const listener of listeners) listener();
    }
  }

  async function hydrateFromTracks(tracks = [], token = state.token) {
    if (!token || !Array.isArray(tracks) || tracks.length === 0) return;
    const queries = [];
    const seen = new Set();
    const startMutationGens = new Map();
    for (const track of tracks) {
      const key = resolveCanonicalForTrack(track);
      if (!key || seen.has(key)) continue;
      const allKeys = resolveAllKeys(track);
      if (allKeys.some((k) => state.pendingByKey.has(k))) continue;
      const q = getTrackLikeQuery(track);
      if (!q) continue;
      seen.add(key);
      for (const k of allKeys) {
        startMutationGens.set(k, mutationGenByKey.get(k) || 0);
      }
      queries.push(q);
      if (queries.length >= 100) break;
    }
    if (!queries.length) return;

    const snapshot = state;
    const controller = new AbortController();
    hydrateControllers.add(controller);

    try {
      const res = await fetchLikedStates(queries, token, controller.signal);
      if (controller.signal.aborted || snapshot.epoch !== state.epoch) return;
      hydrateRows(res?.tracks || [], snapshot, startMutationGens);
    } catch {
      // Ignore silent hydration errors
    } finally {
      hydrateControllers.delete(controller);
    }
  }

  function applyLocalKeysLiked(keys, value, deltaCount = 0) {
    const nextMap = new Map(state.likedByKey);
    for (const k of keys) nextMap.set(k, value);
    const nextCount = state.countLoaded ? Math.max(0, state.totalCount + deltaCount) : state.totalCount;
    state = { ...state, likedByKey: nextMap, totalCount: nextCount };
  }

  function toggleLike(track, { token = state.token, onError } = {}) {
    if (!token) {
      const err = new Error('Sign in to like tracks.');
      err.code = 'AUTH_REQUIRED';
      onError?.(err);
      return Promise.reject(err);
    }
    const rawKeys = getTrackAliasKeys(track);
    if (!rawKeys.length) return Promise.resolve(false);
    const canonical = resolveCanonicalForTrack(track);
    const allKeys = new Set([...rawKeys, ...resolveAllKeys(track), canonical]);
    const capturedEpoch = state.epoch;
    const prevLiked = getLiked(track);
    const desired = !prevLiked;
    const gen = (opGenByKey.get(canonical) || 0) + 1;
    for (const k of allKeys) {
      opGenByKey.set(k, gen);
      mutationGenByKey.set(k, (mutationGenByKey.get(k) || 0) + 1);
    }
    if (!confirmedByKey.has(canonical)) {
      confirmedByKey.set(canonical, prevLiked);
    }

    const nextPending = new Set(state.pendingByKey);
    for (const k of allKeys) nextPending.add(k);
    state = { ...state, pendingByKey: nextPending, lastError: '' };
    applyLocalKeysLiked(allKeys, desired, desired === prevLiked ? 0 : (desired ? 1 : -1));
    emit();

    const run = accountWriteChain
      .catch(() => {})
      .then(async () => {
        if (capturedEpoch !== state.epoch) return null;
        try {
          const payload = getTrackLikePayload(track, desired);
          const res = await setTrackLiked(payload, token);
          if (capturedEpoch !== state.epoch) return null;

          const serverLiked = Boolean(res?.liked);
          const updatedKeys = new Set(allKeys);
          if (res?.master_track_id != null) {
            const localKey = `local:${Number(res.master_track_id)}`;
            updatedKeys.add(localKey);
            linkAliases(localKey, Array.from(updatedKeys));
            opGenByKey.set(localKey, opGenByKey.get(localKey) || gen);
          }
          for (const k of updatedKeys) {
            confirmedByKey.set(k, serverLiked);
          }
          broadcastConfirmed({
            master_track_id: res?.master_track_id ?? track?.master_track_id ?? null,
            provider: track?.provider || '',
            external_id: track?.external_id || '',
            liked: serverLiked,
          });

          if (opGenByKey.get(canonical) !== gen) return res;

          const nextMap = new Map(state.likedByKey);
          for (const k of updatedKeys) nextMap.set(k, serverLiked);
          const deltaCorrection = serverLiked === desired ? 0 : (serverLiked ? 1 : -1);
          const nextCount = state.countLoaded ? Math.max(0, state.totalCount + deltaCorrection) : state.totalCount;
          const nextPend = new Set(state.pendingByKey);
          for (const k of updatedKeys) nextPend.delete(k);
          state = {
            ...state,
            likedByKey: nextMap,
            pendingByKey: nextPend,
            totalCount: nextCount,
          };
          emit();
          return res;
        } catch (err) {
          if (capturedEpoch !== state.epoch) return null;
          if (opGenByKey.get(canonical) === gen) {
            const rollbackValue = confirmedByKey.has(canonical) ? confirmedByKey.get(canonical) : prevLiked;
            const currentOptimistic = state.likedByKey.get(canonical) === true;
            const deltaRollback = rollbackValue === currentOptimistic ? 0 : (rollbackValue ? 1 : -1);
            const nextPend = new Set(state.pendingByKey);
            for (const k of allKeys) nextPend.delete(k);
            state = {
              ...state,
              pendingByKey: nextPend,
              lastError: err?.message || 'Could not update like state.',
            };
            applyLocalKeysLiked(allKeys, rollbackValue, deltaRollback);
            emit();
            onError?.(err);
          }
          return null;
        }
      });

    accountWriteChain = run;
    return run;
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot() {
      return state;
    },
    setAccount,
    setTotalCount,
    getLiked,
    isPending,
    hydrateRows,
    hydrateFromTracks,
    toggleLike,
  };
}

export const likesStore = createLikesStore();

export function useLikeState(track) {
  const snapshot = useSyncExternalStore(likesStore.subscribe, likesStore.getSnapshot, likesStore.getSnapshot);
  const key = getLikeKey(track);
  return {
    liked: key ? likesStore.getLiked(track) : false,
    pending: key ? likesStore.isPending(track) : false,
    version: snapshot.version,
  };
}

export function useLikesCount() {
  const snapshot = useSyncExternalStore(likesStore.subscribe, likesStore.getSnapshot, likesStore.getSnapshot);
  return {
    count: snapshot.totalCount,
    loaded: snapshot.countLoaded,
  };
}
