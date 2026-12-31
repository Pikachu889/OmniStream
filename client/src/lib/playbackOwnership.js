import {
  getPlaybackSessionKey,
  loadPlaybackSession,
  sanitizePlaybackSession,
  savePlaybackSession,
} from './playbackSession.js';

export const PLAYBACK_SYNC_CHANNEL = 'omnistream.playback.sync.v1';

export function createTabId() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
    return `tab-${globalThis.crypto.randomUUID()}`;
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeScope(userId) {
  return userId != null && String(userId).trim() !== '' ? String(userId).trim() : 'guest';
}

export function isRevisionNewer(candidate, baseline) {
  const cEpoch = Number(candidate?.ownerEpoch) || 0;
  const bEpoch = Number(baseline?.ownerEpoch) || 0;
  if (cEpoch !== bEpoch) return cEpoch > bEpoch;
  const cSeq = Number(candidate?.writeSeq) || 0;
  const bSeq = Number(baseline?.writeSeq) || 0;
  return cSeq > bSeq;
}

export function saveOwnedPlaybackSession(userId, session, options = {}) {
  const {
    tabId = null,
    ownerEpoch = 0,
    writeSeq = 0,
    storage,
    now = Date.now(),
  } = options;
  const stored = loadPlaybackSession(userId, storage, now);
  if (stored) {
    const storedEpoch = Number(stored.ownerEpoch) || 0;
    const storedSeq = Number(stored.writeSeq) || 0;
    if (storedEpoch > ownerEpoch) {
      return { ok: false, conflict: true, stored };
    }
    if (storedEpoch === ownerEpoch && stored.ownerTabId && tabId && stored.ownerTabId !== tabId) {
      return { ok: false, conflict: true, stored };
    }
    if (storedEpoch === ownerEpoch && storedSeq > writeSeq) {
      return { ok: false, conflict: true, stored };
    }
  }

  const candidate = {
    ...session,
    ownerTabId: tabId,
    ownerEpoch,
    writeSeq,
    savedAt: now,
  };
  const ok = savePlaybackSession(userId, candidate, storage, now);
  return { ok, conflict: false, stored: null, ownerEpoch, writeSeq };
}

export function createPlaybackOwnershipCoordinator({
  onYieldOwnership,
  onRemoteUpdate,
  tabId = createTabId(),
} = {}) {
  let activeScope = 'guest';
  let activeUserId = null;
  let isOwner = false;
  let knownEpoch = 0;
  let writeSeq = 0;
  let dirty = false;
  let lockRelease = null;
  let destroyed = false;

  let channel = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(PLAYBACK_SYNC_CHANNEL);
    }
  } catch {
    channel = null;
  }

  function releaseAudioLock() {
    if (lockRelease) {
      const fn = lockRelease;
      lockRelease = null;
      try { fn(); } catch {}
    }
  }

  function tryAcquireAudioLock(scope) {
    releaseAudioLock();
    if (typeof navigator === 'undefined' || !navigator.locks?.request) return;
    try {
      const lockName = `omnistream.playback.audio.${scope}`;
      navigator.locks.request(lockName, { mode: 'exclusive', ifAvailable: true }, (lock) => {
        if (!lock || destroyed || !isOwner || activeScope !== scope) return undefined;
        return new Promise((resolve) => {
          lockRelease = resolve;
        });
      }).catch(() => {
        // Web Locks unavailable or denied in this context; CAS + BroadcastChannel remain active
      });
    } catch {
      // Ignore Web Locks errors
    }
  }

  function handleIncomingMessage(rawMessage) {
    if (destroyed || !rawMessage || typeof rawMessage !== 'object') return;
    if (rawMessage.type !== 'playback_snapshot' && rawMessage.type !== 'ownership_claim') return;
    const msgScope = typeof rawMessage.scope === 'string' ? rawMessage.scope : '';
    if (msgScope !== activeScope) return;
    const msgTabId = typeof rawMessage.ownerTabId === 'string' ? rawMessage.ownerTabId : '';
    if (!msgTabId || msgTabId === tabId) return;

    const incomingEpoch = Number(rawMessage.ownerEpoch);
    const incomingSeq = Number(rawMessage.writeSeq);
    if (!Number.isInteger(incomingEpoch) || incomingEpoch < 0) return;
    if (!Number.isInteger(incomingSeq) || incomingSeq < 0) return;

    if (rawMessage.type === 'ownership_claim') {
      if (incomingEpoch > knownEpoch || (incomingEpoch === knownEpoch && isOwner)) {
        const wasOwner = isOwner;
        knownEpoch = incomingEpoch;
        writeSeq = Math.max(writeSeq, incomingSeq);
        isOwner = false;
        dirty = false;
        releaseAudioLock();
        if (wasOwner) {
          onYieldOwnership?.({ ownerEpoch: knownEpoch, ownerTabId: msgTabId, snapshot: null });
        }
      }
      return;
    }

    const sanitized = sanitizePlaybackSession(rawMessage.snapshot, Date.now());
    if (!sanitized) return;
    if (!isRevisionNewer(sanitized, { ownerEpoch: knownEpoch, writeSeq })) return;

    const wasOwner = isOwner;
    knownEpoch = sanitized.ownerEpoch;
    writeSeq = sanitized.writeSeq;
    if (sanitized.ownerEpoch > 0 && sanitized.ownerTabId && sanitized.ownerTabId !== tabId) {
      isOwner = false;
      dirty = false;
      releaseAudioLock();
    }
    if (wasOwner && !isOwner) {
      onYieldOwnership?.({ ownerEpoch: knownEpoch, ownerTabId: msgTabId, snapshot: sanitized });
    } else {
      onRemoteUpdate?.(sanitized);
    }
  }

  function handleChannelEvent(event) {
    handleIncomingMessage(event?.data);
  }

  function handleStorageEvent(event) {
    if (destroyed || !event?.key || !event.newValue) return;
    if (event.key !== getPlaybackSessionKey(activeUserId)) return;
    try {
      const parsed = JSON.parse(event.newValue);
      handleIncomingMessage({
        type: 'playback_snapshot',
        scope: activeScope,
        ownerTabId: parsed?.ownerTabId || '',
        ownerEpoch: parsed?.ownerEpoch || 0,
        writeSeq: parsed?.writeSeq || 0,
        snapshot: parsed,
      });
    } catch {
      // Ignore malformed storage payload
    }
  }

  if (channel) {
    channel.addEventListener('message', handleChannelEvent);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', handleStorageEvent);
  }

  function setAccount(userId) {
    activeUserId = userId ?? null;
    activeScope = normalizeScope(userId);
    isOwner = false;
    dirty = false;
    releaseAudioLock();
    const stored = loadPlaybackSession(activeUserId);
    knownEpoch = Number(stored?.ownerEpoch) || 0;
    writeSeq = Number(stored?.writeSeq) || 0;
    return stored;
  }

  function claimOwnership() {
    const stored = loadPlaybackSession(activeUserId);
    const storedEpoch = Number(stored?.ownerEpoch) || 0;
    knownEpoch = Math.max(knownEpoch, storedEpoch) + 1;
    writeSeq = 0;
    isOwner = true;
    tryAcquireAudioLock(activeScope);
    if (channel) {
      try {
        channel.postMessage({
          type: 'ownership_claim',
          scope: activeScope,
          ownerTabId: tabId,
          ownerEpoch: knownEpoch,
          writeSeq: 0,
        });
      } catch {
        // Ignore BroadcastChannel post errors
      }
    }
    return { ownerEpoch: knownEpoch, writeSeq };
  }

  function markDirty() {
    if (isOwner) dirty = true;
  }

  function writeIfOwner(sessionPayload, { force = false } = {}) {
    if (destroyed || !isOwner) return { ok: false, follower: true };
    if (!force && !dirty) return { ok: false, clean: true };

    const nextSeq = writeSeq + 1;
    const result = saveOwnedPlaybackSession(activeUserId, sessionPayload, {
      tabId,
      ownerEpoch: knownEpoch,
      writeSeq: nextSeq,
    });

    if (result.conflict) {
      const storedEpoch = Number(result.stored?.ownerEpoch) || 0;
      const storedSeq = Number(result.stored?.writeSeq) || 0;
      knownEpoch = Math.max(knownEpoch, storedEpoch);
      writeSeq = Math.max(writeSeq, storedSeq);
      isOwner = false;
      dirty = false;
      releaseAudioLock();
      onYieldOwnership?.({
        ownerEpoch: knownEpoch,
        ownerTabId: result.stored?.ownerTabId || '',
        snapshot: result.stored || null,
      });
      return { ok: false, yielded: true };
    }

    if (result.ok) {
      writeSeq = nextSeq;
      dirty = false;
      const sanitized = sanitizePlaybackSession({
        ...sessionPayload,
        ownerTabId: tabId,
        ownerEpoch: knownEpoch,
        writeSeq,
        savedAt: Date.now(),
      }, Date.now());
      if (channel && sanitized) {
        try {
          channel.postMessage({
            type: 'playback_snapshot',
            scope: activeScope,
            ownerTabId: tabId,
            ownerEpoch: knownEpoch,
            writeSeq,
            snapshot: sanitized,
          });
        } catch {
          // Ignore BroadcastChannel errors
        }
      }
    }
    return result;
  }

  return {
    tabId,
    setAccount,
    claimOwnership,
    markDirty,
    writeIfOwner,
    isOwner: () => isOwner,
    getCursor: () => ({ tabId, ownerEpoch: knownEpoch, writeSeq }),
    destroy() {
      destroyed = true;
      releaseAudioLock();
      if (channel) {
        channel.removeEventListener('message', handleChannelEvent);
        try { channel.close(); } catch {}
        channel = null;
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', handleStorageEvent);
      }
    },
  };
}
