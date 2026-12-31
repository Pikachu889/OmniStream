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
  const opGenByKey = new Map();
  const chainByKey = new Map();
  const aliasToLocalKey = new Map();
  let hydrateController = null;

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

  function setAccount(token, userId) {
    const nextToken = token || '';
    const nextUserId = userId != null ? String(userId) : null;
    if (state.token === nextToken && state.userId === nextUserId) return;
    hydrateController?.abort();
    hydrateController = null;
    opGenByKey.clear();
    chainByKey.clear();
    aliasToLocalKey.clear();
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
    const rawKey = getLikeKey(track);
    if (!rawKey) return false;
    const resolved = aliasToLocalKey.get(rawKey) || rawKey;
    if (state.likedByKey.has(resolved)) return state.likedByKey.get(resolved) === true;
    return state.likedByKey.get(rawKey) === true;
  }

  function isPending(track) {
    const rawKey = getLikeKey(track);
    if (!rawKey) return false;
    const resolved = aliasToLocalKey.get(rawKey) || rawKey;
    return state.pendingByKey.has(resolved) || state.pendingByKey.has(rawKey);
  }

  function hydrateRows(rows = [], previousSnapshot = state) {
    if (previousSnapshot.epoch !== state.epoch) return;
    let changed = false;
    const nextMap = new Map(state.likedByKey);
    for (const row of rows) {
      if (!row) continue;
      const keys = [getLikeKey(row)];
      if (row.master_track_id != null && row.provider && row.external_id) {
        keys.push(`live:${row.provider}:${row.external_id}`);
      }
      if (keys.some((rawKey) => {
        const key = resolveKey(rawKey);
        return state.pendingByKey.has(key) || previousSnapshot.pendingByKey.has(key) ||
          state.likedByKey.get(key) !== previousSnapshot.likedByKey.get(key);
      })) continue;
      const liked = Boolean(row.liked);
      if (row.master_track_id != null) {
        const localKey = `local:${Number(row.master_track_id)}`;
        if (nextMap.get(localKey) !== liked) {
          nextMap.set(localKey, liked);
          changed = true;
        }
        if (row.provider && row.external_id) {
          const liveKey = `live:${row.provider}:${row.external_id}`;
          aliasToLocalKey.set(liveKey, localKey);
          if (nextMap.get(liveKey) !== liked) {
            nextMap.set(liveKey, liked);
            changed = true;
          }
        }
      } else if (row.provider && row.external_id) {
        const liveKey = `live:${row.provider}:${row.external_id}`;
        if (nextMap.get(liveKey) !== liked) {
          nextMap.set(liveKey, liked);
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
    for (const track of tracks) {
      const key = getLikeKey(track);
      if (!key || seen.has(key) || opGenByKey.has(key)) continue;
      const q = getTrackLikeQuery(track);
      if (!q) continue;
      seen.add(key);
      queries.push(q);
      if (queries.length >= 100) break;
    }
    if (!queries.length) return;

    const snapshot = state;
    hydrateController?.abort();
    const controller = new AbortController();
    hydrateController = controller;

    try {
      const res = await fetchLikedStates(queries, token, controller.signal);
      if (controller.signal.aborted || snapshot.epoch !== state.epoch) return;
      hydrateRows(res?.tracks || [], snapshot);
    } catch {
      // Ignore silent hydration errors
    } finally {
      if (hydrateController === controller) hydrateController = null;
    }
  }

  function applyLocalLiked(key, value, deltaCount = 0) {
    const nextMap = new Map(state.likedByKey);
    nextMap.set(key, value);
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
    const rawKey = getLikeKey(track);
    if (!rawKey) return Promise.resolve(false);
    const key = resolveKey(rawKey);
    const capturedEpoch = state.epoch;
    const prevLiked = getLiked(track);
    const desired = !prevLiked;
    const gen = (opGenByKey.get(key) || 0) + 1;
    opGenByKey.set(key, gen);

    const nextPending = new Set(state.pendingByKey);
    nextPending.add(key);
    if (key !== rawKey) nextPending.add(rawKey);
    state = { ...state, pendingByKey: nextPending, lastError: '' };
    applyLocalLiked(key, desired, desired === prevLiked ? 0 : (desired ? 1 : -1));
    if (key !== rawKey) {
      const nextMap = new Map(state.likedByKey);
      nextMap.set(rawKey, desired);
      state = { ...state, likedByKey: nextMap };
    }
    emit();

    const prevChain = chainByKey.get(key) || Promise.resolve();
    const run = prevChain
      .catch(() => {})
      .then(async () => {
        if (capturedEpoch !== state.epoch) return null;
        try {
          const payload = getTrackLikePayload(track, desired);
          const res = await setTrackLiked(payload, token);
          if (capturedEpoch !== state.epoch) return null;
          if (opGenByKey.get(key) !== gen) return res;

          const serverLiked = Boolean(res?.liked);
          const nextMap = new Map(state.likedByKey);
          nextMap.set(key, serverLiked);
          if (rawKey !== key) nextMap.set(rawKey, serverLiked);
          if (res?.master_track_id != null) {
            const localKey = `local:${Number(res.master_track_id)}`;
            nextMap.set(localKey, serverLiked);
            if (track?.provider && track?.external_id) {
              aliasToLocalKey.set(`live:${track.provider}:${track.external_id}`, localKey);
            }
          }
          const deltaCorrection = serverLiked === desired ? 0 : (serverLiked ? 1 : -1);
          const nextCount = state.countLoaded ? Math.max(0, state.totalCount + deltaCorrection) : state.totalCount;
          const nextPend = new Set(state.pendingByKey);
          nextPend.delete(key);
          nextPend.delete(rawKey);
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
          if (opGenByKey.get(key) === gen) {
            const nextPend = new Set(state.pendingByKey);
            nextPend.delete(key);
            nextPend.delete(rawKey);
            state = {
              ...state,
              pendingByKey: nextPend,
              lastError: err?.message || 'Could not update like state.',
            };
            applyLocalLiked(key, prevLiked, prevLiked === desired ? 0 : (prevLiked ? 1 : -1));
            if (key !== rawKey) {
              const nextMap = new Map(state.likedByKey);
              nextMap.set(rawKey, prevLiked);
              state = { ...state, likedByKey: nextMap };
            }
            emit();
            onError?.(err);
          }
          return null;
        }
      });

    chainByKey.set(key, run);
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
