import {
  getPlaybackSessionKey,
  loadPlaybackSession,
  sanitizePlaybackSession,
  serializePlaybackSession,
} from './playbackSession.js';

export const PLAYBACK_SYNC_CHANNEL = 'omnistream.playback.sync.v1';
export const PLAYBACK_MUTATION_PREFIX = 'omnistream.playback.qmut.v1:';
const REMOTE_LEASE_TTL_MS = 60_000;

export function createTabId() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
    return `tab-${globalThis.crypto.randomUUID()}`;
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function createMessageId(prefix = 'msg') {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
    return `${prefix}-${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeScope(userId) {
  return userId != null && String(userId).trim() !== '' ? String(userId).trim() : 'guest';
}

function getQueueMutationKey(scope) {
  return `${PLAYBACK_MUTATION_PREFIX}${scope}`;
}

function clampTimeoutMs(value, fallback = 1200) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(Math.max(Math.round(num), 100), 5000);
}

function getDefaultStorage() {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function doesIncomingClaimBeat(inEpoch, inTabId, localEpoch, localTabId) {
  const ie = Number(inEpoch) || 0;
  const le = Number(localEpoch) || 0;
  if (ie !== le) return ie > le;
  return String(inTabId || '') > String(localTabId || '');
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
    storage = getDefaultStorage(),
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
    audioActive: Boolean(session?.audioActive),
    isPlaying: Boolean(session?.isPlaying),
    accountScope: normalizeScope(userId),
    savedAt: now,
  };
  // Serialize ONCE, write that exact string, and parse that exact persisted string for broadcast
  const serialized = serializePlaybackSession(candidate, now);
  if (!serialized || !storage) {
    return { ok: false, conflict: false, stored: null, ownerEpoch, writeSeq };
  }
  let ok = false;
  try {
    storage.setItem(getPlaybackSessionKey(userId), serialized);
    ok = true;
  } catch {
    ok = false;
  }
  let snapshot = null;
  if (ok) {
    try {
      snapshot = sanitizePlaybackSession(JSON.parse(serialized), now);
    } catch {
      snapshot = null;
    }
  }
  return { ok, conflict: false, stored: null, ownerEpoch, writeSeq, serialized: ok ? serialized : null, snapshot };
}

export function createPlaybackOwnershipCoordinator({
  onYieldOwnership,
  onBeforeYield,
  onRemoteUpdate,
  onQueueMutationRequest,
  tabId = createTabId(),
} = {}) {
  let activeScope = 'guest';
  let activeUserId = null;
  let isOwner = false;
  let hasAudioOwnership = false;
  let knownEpoch = 0;
  let writeSeq = 0;
  let dirty = false;
  let lockSeq = 0;
  let activeLock = null; // { token, release }
  let destroyed = false;
  let takeoverGen = 0;
  let pendingClaim = null; // { gen, claimId, epoch, scope, wantsAudio }
  let lastWrittenSnapshot = null;
  let remoteAudioOwnerTabId = null;
  let remoteAudioOwnerEpoch = 0;
  let remoteAudioOwnerSeenAt = 0;
  const pendingYieldAcks = new Map();
  const pendingMutationAcks = new Map();

  let channel = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(PLAYBACK_SYNC_CHANNEL);
    }
  } catch {
    channel = null;
  }

  function postChannel(message) {
    if (!channel || destroyed) return false;
    try {
      channel.postMessage(message);
      return true;
    } catch {
      return false;
    }
  }

  function postStorageMutationMessage(scope, message) {
    const storage = getDefaultStorage();
    if (!storage || destroyed) return false;
    try {
      storage.setItem(getQueueMutationKey(scope), JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  function isUnexpiredRemoteLease(stored, now = Date.now()) {
    if (!stored || typeof stored !== 'object') return false;
    if (!stored.ownerTabId || stored.ownerTabId === tabId) return false;
    if (stored.audioActive !== true) return false;
    if (stored.accountScope && stored.accountScope !== activeScope) return false;
    const savedAt = Number(stored.savedAt);
    if (!Number.isFinite(savedAt)) return false;
    return now - savedAt < REMOTE_LEASE_TTL_MS;
  }

  function releaseAudioLock(expectedToken = null) {
    if (!activeLock) return;
    if (expectedToken != null && activeLock.token !== expectedToken) return;
    const { release } = activeLock;
    activeLock = null;
    try { release(); } catch {}
  }

  function clearRemoteAudioOwner(matchTabId = null) {
    if (matchTabId && remoteAudioOwnerTabId !== matchTabId) return;
    remoteAudioOwnerTabId = null;
    remoteAudioOwnerEpoch = 0;
    remoteAudioOwnerSeenAt = 0;
  }

  function setRemoteAudioOwner(ownerTabId, epoch, seenAt = Date.now()) {
    if (!ownerTabId || ownerTabId === tabId) return;
    remoteAudioOwnerTabId = ownerTabId;
    remoteAudioOwnerEpoch = Number(epoch) || 0;
    remoteAudioOwnerSeenAt = seenAt;
  }

  function tryAcquireAudioLock(scope, expectedGen) {
    if (typeof navigator === 'undefined' || !navigator.locks?.request) return;
    try {
      const lockName = `omnistream.playback.audio.${scope}`;
      navigator.locks.request(lockName, { mode: 'exclusive' }, (lock) => {
        if (!lock || destroyed || expectedGen !== takeoverGen || !isOwner || !hasAudioOwnership || activeScope !== scope) {
          return undefined;
        }
        const token = ++lockSeq;
        releaseAudioLock();
        return new Promise((resolve) => {
          if (destroyed || expectedGen !== takeoverGen || !isOwner || !hasAudioOwnership || activeScope !== scope) {
            resolve();
            return;
          }
          activeLock = { token, release: resolve };
        });
      }).catch(() => {
        // Web Locks unavailable or denied in this context; CAS + BroadcastChannel remain active
      });
    } catch {
      // Ignore Web Locks errors
    }
  }

  function acquireExclusiveAudioLockStrict(scope, myGen, timeoutMs) {
    if (typeof navigator === 'undefined' || !navigator.locks?.request) {
      return Promise.resolve({ supported: false, acquired: false });
    }
    const lockName = `omnistream.playback.audio.${scope}`;
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const boundedMs = clampTimeoutMs(timeoutMs, 1500);
    return new Promise((resolve) => {
      let settled = false;
      let timer = 0;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          timer = 0;
        }
        resolve(value);
      };
      timer = setTimeout(() => {
        if (myGen === takeoverGen) {
          takeoverGen += 1;
          if (pendingClaim?.gen === myGen) pendingClaim = null;
        }
        try { ac?.abort(); } catch {}
        finish({ supported: true, acquired: false, timedOut: true });
      }, boundedMs);

      try {
        const lockOptions = ac ? { mode: 'exclusive', signal: ac.signal } : { mode: 'exclusive' };
        navigator.locks.request(lockName, lockOptions, (lock) => {
          // NEVER treat lock === null or stale gen as acquired; release ONLY this stale grant
          if (!lock || settled || destroyed || myGen !== takeoverGen || activeScope !== scope) {
            finish({ supported: true, acquired: false, superseded: myGen !== takeoverGen });
            return undefined;
          }
          const token = ++lockSeq;
          releaseAudioLock();
          isOwner = true;
          hasAudioOwnership = true;
          return new Promise((release) => {
            if (settled || destroyed || myGen !== takeoverGen || activeScope !== scope) {
              release();
              finish({ supported: true, acquired: false, superseded: myGen !== takeoverGen });
              return;
            }
            activeLock = { token, release };
            finish({ supported: true, acquired: true, lockToken: token });
          });
        }).catch((err) => {
          if (err?.name === 'AbortError') {
            finish({ supported: true, acquired: false, superseded: myGen !== takeoverGen });
            return;
          }
          finish({ supported: false, acquired: false });
        });
      } catch {
        finish({ supported: false, acquired: false });
      }
    });
  }

  function clearPendingWaiters() {
    for (const entry of pendingYieldAcks.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, cancelled: true });
    }
    pendingYieldAcks.clear();
    for (const entry of pendingMutationAcks.values()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, reason: 'Account or tab changed before queue edit was confirmed.' });
    }
    pendingMutationAcks.clear();
  }

  function cancelClaimWaiter(claimId, result) {
    if (!claimId || !pendingYieldAcks.has(claimId)) return;
    const waiter = pendingYieldAcks.get(claimId);
    pendingYieldAcks.delete(claimId);
    clearTimeout(waiter.timer);
    waiter.resolve(result);
  }

  function processQueueMutationRequest(rawMessage, replyFn) {
    const senderTabId = typeof rawMessage.senderTabId === 'string' ? rawMessage.senderTabId : '';
    if (!senderTabId || senderTabId === tabId) return;
    if (!isOwner || !hasAudioOwnership) return;
    if (rawMessage.targetTabId && rawMessage.targetTabId !== tabId) return;
    const requestId = rawMessage.requestId || '';
    Promise.resolve()
      .then(() => onQueueMutationRequest?.(rawMessage.mutation, senderTabId))
      .then((res) => {
        const ok = Boolean(res?.ok);
        const snap = res?.snapshot || null;
        replyFn({
          type: 'queue_mutation_ack',
          scope: activeScope,
          requestId,
          targetTabId: senderTabId,
          ownerTabId: tabId,
          ok,
          reason: res?.reason || (ok ? '' : 'Could not update queue on the active player tab.'),
          snapshot: snap,
        });
      })
      .catch(() => {
        replyFn({
          type: 'queue_mutation_ack',
          scope: activeScope,
          requestId,
          targetTabId: senderTabId,
          ownerTabId: tabId,
          ok: false,
          reason: 'Queue update failed on the active player tab.',
          snapshot: null,
        });
      });
  }

  function handleIncomingMessage(rawMessage, { viaStorage = false } = {}) {
    if (destroyed || !rawMessage || typeof rawMessage !== 'object') return;
    const msgType = rawMessage.type;
    const msgScope = typeof rawMessage.scope === 'string' ? rawMessage.scope : '';
    if (msgScope !== activeScope) return;

    if (msgType === 'ownership_yield_ack') {
      if (rawMessage.targetTabId !== tabId) return;
      const claimId = rawMessage.claimId;
      if (claimId && pendingYieldAcks.has(claimId)) {
        cancelClaimWaiter(claimId, { ok: true, fromTabId: rawMessage.ownerTabId || '' });
      }
      return;
    }

    if (msgType === 'queue_mutation_ack') {
      if (rawMessage.targetTabId !== tabId) return;
      const requestId = rawMessage.requestId;
      if (requestId && pendingMutationAcks.has(requestId)) {
        const waiter = pendingMutationAcks.get(requestId);
        pendingMutationAcks.delete(requestId);
        clearTimeout(waiter.timer);
        const snap = rawMessage.snapshot ? sanitizePlaybackSession(rawMessage.snapshot, Date.now()) : null;
        if (snap && isRevisionNewer(snap, { ownerEpoch: knownEpoch, writeSeq })) {
          knownEpoch = snap.ownerEpoch;
          writeSeq = snap.writeSeq;
        }
        waiter.resolve({
          ok: Boolean(rawMessage.ok),
          reason: rawMessage.reason || '',
          snapshot: snap,
        });
      }
      return;
    }

    if (msgType === 'queue_mutation_request') {
      processQueueMutationRequest(rawMessage, (reply) => {
        if (viaStorage) postStorageMutationMessage(activeScope, reply);
        else postChannel(reply);
      });
      return;
    }

    if (msgType === 'ownership_yield') {
      const senderTabId = typeof rawMessage.ownerTabId === 'string' ? rawMessage.ownerTabId : '';
      if (!senderTabId || senderTabId === tabId) return;
      clearRemoteAudioOwner(senderTabId);
      return;
    }

    if (msgType !== 'playback_snapshot' && msgType !== 'ownership_claim') return;
    const msgTabId = typeof rawMessage.ownerTabId === 'string' ? rawMessage.ownerTabId : '';
    if (!msgTabId || msgTabId === tabId) return;

    const incomingEpoch = Number(rawMessage.ownerEpoch);
    const incomingSeq = Number(rawMessage.writeSeq);
    if (!Number.isInteger(incomingEpoch) || incomingEpoch < 0) return;
    if (!Number.isInteger(incomingSeq) || incomingSeq < 0) return;

    if (msgType === 'ownership_claim') {
      const wantsAudio = Boolean(rawMessage.wantsAudio);

      // Defect 3: non-audio mutation claims must NEVER strip an active audio owner or interrupt a pending audio claim
      if (!wantsAudio && ((isOwner && hasAudioOwnership) || (pendingClaim && pendingClaim.scope === activeScope))) {
        if (lastWrittenSnapshot && isOwner && hasAudioOwnership) {
          postChannel({
            type: 'playback_snapshot',
            scope: activeScope,
            ownerTabId: tabId,
            ownerEpoch: knownEpoch,
            writeSeq,
            audioActive: true,
            snapshot: lastWrittenSnapshot,
          });
        }
        return;
      }

      // Defect 1: deterministic total-order tie-breaker for concurrent / same-epoch claims
      const hasLocalClaim = pendingClaim && pendingClaim.scope === activeScope;
      const localEpochForCompare = hasLocalClaim
        ? Math.max(knownEpoch, pendingClaim.epoch)
        : knownEpoch;
      const incomingBeats = doesIncomingClaimBeat(incomingEpoch, msgTabId, localEpochForCompare, tabId);
      const shouldAccept = (isOwner || hasLocalClaim)
        ? incomingBeats
        : (incomingEpoch > knownEpoch || (incomingEpoch === knownEpoch && incomingBeats));

      if (!shouldAccept) return;

      if (wantsAudio) {
        setRemoteAudioOwner(msgTabId, incomingEpoch, Date.now());
      }

      const wasOwner = isOwner;
      const wasAudioOwner = isOwner && hasAudioOwnership;
      const supersededClaimId = pendingClaim?.claimId || null;

      // Defect 2: invalidate all pending/delayed lock callbacks
      takeoverGen += 1;
      pendingClaim = null;
      if (supersededClaimId) {
        cancelClaimWaiter(supersededClaimId, { ok: false, superseded: true });
      }

      if (wasOwner && wantsAudio) {
        // FIRST synchronously stop/pause/unmount controller & flush dirty owner state
        try {
          onBeforeYield?.({
            ownerEpoch: incomingEpoch,
            ownerTabId: msgTabId,
            claimId: rawMessage.claimId || '',
            wantsAudio,
          });
        } catch {}
      }

      knownEpoch = Math.max(knownEpoch, incomingEpoch);
      writeSeq = Math.max(writeSeq, incomingSeq);
      isOwner = false;
      hasAudioOwnership = false;
      dirty = false;
      // THEN release Web Lock
      releaseAudioLock();

      if (wantsAudio && rawMessage.claimId && (wasOwner || wasAudioOwner)) {
        postChannel({
          type: 'ownership_yield_ack',
          scope: activeScope,
          claimId: rawMessage.claimId,
          ownerTabId: tabId,
          targetTabId: msgTabId,
          ownerEpoch: knownEpoch,
          writeSeq,
        });
      }
      if (wasOwner) {
        onYieldOwnership?.({ ownerEpoch: knownEpoch, ownerTabId: msgTabId, snapshot: null, wantsAudio });
      }
      return;
    }

    const sanitized = sanitizePlaybackSession(rawMessage.snapshot, Date.now());
    if (!sanitized) return;
    if (sanitized.accountScope && sanitized.accountScope !== activeScope) return;
    if (!isRevisionNewer(sanitized, { ownerEpoch: knownEpoch, writeSeq })) return;

    const effectiveAudioActive = typeof rawMessage.audioActive === 'boolean'
      ? rawMessage.audioActive
      : Boolean(sanitized.audioActive);

    // Defect 3: a non-audio snapshot must NEVER strip an active audio owner or release its Web Lock
    if (!effectiveAudioActive && isOwner && hasAudioOwnership) {
      return;
    }

    const wasOwner = isOwner;
    knownEpoch = sanitized.ownerEpoch;
    writeSeq = sanitized.writeSeq;

    if (effectiveAudioActive && sanitized.ownerTabId && sanitized.ownerTabId !== tabId) {
      setRemoteAudioOwner(sanitized.ownerTabId, sanitized.ownerEpoch, Number(sanitized.savedAt) || Date.now());
    } else if (!effectiveAudioActive) {
      clearRemoteAudioOwner(sanitized.ownerTabId);
    }

    if (sanitized.ownerEpoch > 0 && sanitized.ownerTabId && sanitized.ownerTabId !== tabId) {
      takeoverGen += 1;
      pendingClaim = null;
      if (wasOwner) {
        try {
          onBeforeYield?.({ ownerEpoch: knownEpoch, ownerTabId: msgTabId, wantsAudio: effectiveAudioActive });
        } catch {}
      }
      isOwner = false;
      hasAudioOwnership = false;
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
    handleIncomingMessage(event?.data, { viaStorage: false });
  }

  function handleStorageEvent(event) {
    if (destroyed || !event?.key || !event.newValue) return;
    if (event.key === getQueueMutationKey(activeScope)) {
      try {
        const parsedMut = JSON.parse(event.newValue);
        handleIncomingMessage(parsedMut, { viaStorage: true });
      } catch {
        // Ignore malformed queue mutation payload
      }
      return;
    }
    if (event.key !== getPlaybackSessionKey(activeUserId)) return;
    try {
      const parsed = JSON.parse(event.newValue);
      if (parsed?.accountScope && parsed.accountScope !== activeScope) return;
      handleIncomingMessage({
        type: 'playback_snapshot',
        scope: activeScope,
        ownerTabId: parsed?.ownerTabId || '',
        ownerEpoch: parsed?.ownerEpoch || 0,
        writeSeq: parsed?.writeSeq || 0,
        audioActive: Boolean(parsed?.audioActive),
        snapshot: parsed,
      }, { viaStorage: true });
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
    clearPendingWaiters();
    takeoverGen += 1;
    pendingClaim = null;
    lastWrittenSnapshot = null;
    activeUserId = userId ?? null;
    activeScope = normalizeScope(userId);
    isOwner = false;
    hasAudioOwnership = false;
    dirty = false;
    clearRemoteAudioOwner();
    releaseAudioLock();
    const stored = loadPlaybackSession(activeUserId);
    knownEpoch = Number(stored?.ownerEpoch) || 0;
    writeSeq = Number(stored?.writeSeq) || 0;
    if (isUnexpiredRemoteLease(stored)) {
      setRemoteAudioOwner(stored.ownerTabId, knownEpoch, Number(stored.savedAt) || Date.now());
    }
    return stored;
  }

  function claimOwnership() {
    const myGen = ++takeoverGen;
    pendingClaim = null;
    const stored = loadPlaybackSession(activeUserId);
    const storedEpoch = Number(stored?.ownerEpoch) || 0;
    knownEpoch = Math.max(knownEpoch, storedEpoch) + 1;
    writeSeq = 0;
    isOwner = true;
    hasAudioOwnership = true;
    clearRemoteAudioOwner();
    tryAcquireAudioLock(activeScope, myGen);
    postChannel({
      type: 'ownership_claim',
      scope: activeScope,
      ownerTabId: tabId,
      ownerEpoch: knownEpoch,
      writeSeq: 0,
      wantsAudio: true,
    });
    return { ownerEpoch: knownEpoch, writeSeq };
  }

  function claimMutationOwnership() {
    const stored = loadPlaybackSession(activeUserId);
    if (hasActiveRemoteAudioOwner() || isUnexpiredRemoteLease(stored)) {
      return { ok: false, blockedByAudioOwner: true, ownerEpoch: knownEpoch, writeSeq };
    }
    takeoverGen += 1;
    pendingClaim = null;
    const storedEpoch = Number(stored?.ownerEpoch) || 0;
    knownEpoch = Math.max(knownEpoch, storedEpoch) + 1;
    writeSeq = 0;
    isOwner = true;
    hasAudioOwnership = false;
    // Mutation-only ownership when idle: does NOT claim Web Lock and does NOT transfer playback
    postChannel({
      type: 'ownership_claim',
      scope: activeScope,
      ownerTabId: tabId,
      ownerEpoch: knownEpoch,
      writeSeq: 0,
      wantsAudio: false,
    });
    return { ok: true, ownerEpoch: knownEpoch, writeSeq };
  }

  async function claimPlaybackOwnership({ timeoutMs = 1500 } = {}) {
    if (destroyed) return { ok: false, destroyed: true };
    if (isOwner && hasAudioOwnership) {
      return { ok: true, ownerEpoch: knownEpoch, writeSeq, alreadyOwner: true };
    }
    const boundedMs = clampTimeoutMs(timeoutMs, 1500);
    const myGen = ++takeoverGen;
    const myScope = activeScope;
    const claimId = createMessageId('claim');
    const stored = loadPlaybackSession(activeUserId);
    const storedEpoch = Number(stored?.ownerEpoch) || 0;
    const nextEpoch = Math.max(knownEpoch, storedEpoch) + 1;
    knownEpoch = nextEpoch;
    writeSeq = 0;
    pendingClaim = { gen: myGen, claimId, epoch: nextEpoch, scope: myScope, wantsAudio: true };
    const hadRemoteOwner = hasActiveRemoteAudioOwner() || isUnexpiredRemoteLease(stored);

    // Register yield ACK / arbitration waiter BEFORE broadcasting so synchronous replies are never missed
    const waitForYieldOrWindow = (requireAck) => new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingYieldAcks.delete(claimId);
        resolve({ ok: !requireAck, timedOut: true });
      }, boundedMs);
      pendingYieldAcks.set(claimId, { resolve, timer });
    });

    const yieldPromise = (hadRemoteOwner && channel)
      ? waitForYieldOrWindow(true)
      : (!channel ? Promise.resolve({ ok: true, timedOut: false }) : waitForYieldOrWindow(false));

    // Tell existing owner to stop synchronously, flush dirty state, release lock, and ACK
    postChannel({
      type: 'ownership_claim',
      scope: myScope,
      ownerTabId: tabId,
      ownerEpoch: nextEpoch,
      writeSeq: 0,
      wantsAudio: true,
      claimId,
    });

    const lockSupported = typeof navigator !== 'undefined' && Boolean(navigator.locks?.request);
    if (lockSupported) {
      const lockResult = await acquireExclusiveAudioLockStrict(myScope, myGen, boundedMs);
      if (destroyed || myGen !== takeoverGen || activeScope !== myScope) {
        if (lockResult.acquired) releaseAudioLock(lockResult.lockToken);
        if (pendingClaim?.gen === myGen) pendingClaim = null;
        return { ok: false, superseded: true };
      }
      if (lockResult.acquired) {
        if (hadRemoteOwner) {
          await yieldPromise;
        } else {
          cancelClaimWaiter(claimId, { ok: true, timedOut: false });
        }
        if (destroyed || myGen !== takeoverGen || activeScope !== myScope) {
          releaseAudioLock(lockResult.lockToken);
          if (pendingClaim?.gen === myGen) pendingClaim = null;
          return { ok: false, superseded: true };
        }
        if (pendingClaim?.gen === myGen) pendingClaim = null;
        clearRemoteAudioOwner();
        return { ok: true, ownerEpoch: knownEpoch, writeSeq, lockAcquired: true };
      }
      if (lockResult.supported) {
        // Web Locks IS supported and did NOT grant an exclusive lock — never claim audio ownership
        if (pendingClaim?.gen === myGen) pendingClaim = null;
        return {
          ok: false,
          lockAcquired: false,
          superseded: Boolean(lockResult.superseded),
          timedOut: Boolean(lockResult.timedOut),
        };
      }
    }

    // Fallback when Web Locks is unsupported/absent: wait for yield ACK / arbitration window
    const yieldRes = await yieldPromise;
    if (destroyed || myGen !== takeoverGen || activeScope !== myScope) {
      if (pendingClaim?.gen === myGen) pendingClaim = null;
      return { ok: false, superseded: true };
    }
    if (hadRemoteOwner && channel && yieldRes?.ok === false) {
      if (pendingClaim?.gen === myGen) pendingClaim = null;
      return {
        ok: false,
        lockAcquired: false,
        superseded: Boolean(yieldRes?.superseded),
        timedOut: Boolean(yieldRes?.timedOut),
      };
    }

    // Re-check storage CAS so concurrent same-epoch tabs cannot both win
    const latestStored = loadPlaybackSession(activeUserId);
    if (
      latestStored
      && latestStored.ownerTabId
      && latestStored.ownerTabId !== tabId
      && latestStored.audioActive === true
      && doesIncomingClaimBeat(latestStored.ownerEpoch, latestStored.ownerTabId, nextEpoch, tabId)
    ) {
      takeoverGen += 1;
      if (pendingClaim?.gen === myGen) pendingClaim = null;
      setRemoteAudioOwner(latestStored.ownerTabId, latestStored.ownerEpoch, Number(latestStored.savedAt) || Date.now());
      return { ok: false, superseded: true, lockAcquired: false };
    }

    // Confirm audioActive lease in storage CAS before granting ownership
    const leasePayload = {
      ...(latestStored || { v: 2, queue: [], currentUid: null, activeTrack: null }),
      audioActive: true,
      isPlaying: false,
    };
    const leaseWrite = saveOwnedPlaybackSession(activeUserId, leasePayload, {
      tabId,
      ownerEpoch: nextEpoch,
      writeSeq: 0,
    });
    if (leaseWrite.conflict) {
      takeoverGen += 1;
      if (pendingClaim?.gen === myGen) pendingClaim = null;
      if (leaseWrite.stored?.ownerTabId && leaseWrite.stored.audioActive === true) {
        setRemoteAudioOwner(leaseWrite.stored.ownerTabId, leaseWrite.stored.ownerEpoch, Number(leaseWrite.stored.savedAt) || Date.now());
      }
      return { ok: false, superseded: true, conflict: true, lockAcquired: false };
    }
    if (leaseWrite.ok && leaseWrite.snapshot) {
      lastWrittenSnapshot = leaseWrite.snapshot;
    }

    if (pendingClaim?.gen === myGen) pendingClaim = null;
    isOwner = true;
    hasAudioOwnership = true;
    clearRemoteAudioOwner();
    return { ok: true, ownerEpoch: knownEpoch, writeSeq, lockAcquired: false, yieldAcked: Boolean(yieldRes?.ok) };
  }

  function hasActiveRemoteAudioOwner() {
    if (!remoteAudioOwnerTabId || remoteAudioOwnerTabId === tabId) return false;
    if (remoteAudioOwnerEpoch < knownEpoch) return false;
    return Date.now() - remoteAudioOwnerSeenAt < REMOTE_LEASE_TTL_MS;
  }

  function requestQueueMutation(mutation, { timeoutMs = 1200 } = {}) {
    if (destroyed) {
      return Promise.resolve({ ok: false, reason: 'Tab closed.', noPeer: true });
    }
    const stored = loadPlaybackSession(activeUserId);
    const peerActive = hasActiveRemoteAudioOwner() || isUnexpiredRemoteLease(stored);
    if (!peerActive) {
      return Promise.resolve({ ok: false, reason: 'No active remote player tab available.', noPeer: true });
    }
    const targetOwnerTabId = hasActiveRemoteAudioOwner() ? remoteAudioOwnerTabId : stored?.ownerTabId || '';
    const boundedMs = clampTimeoutMs(timeoutMs, 1200);
    const requestId = createMessageId('qmut');
    const message = {
      type: 'queue_mutation_request',
      scope: activeScope,
      requestId,
      senderTabId: tabId,
      targetTabId: targetOwnerTabId,
      ownerEpoch: knownEpoch,
      mutation,
    };

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingMutationAcks.delete(requestId);
        resolve({
          ok: false,
          timedOut: true,
          peerActive: true,
          noPeer: false,
          reason: 'Active player tab did not confirm the queue change in time.',
        });
      }, boundedMs);
      pendingMutationAcks.set(requestId, { resolve, timer });
      const sent = channel
        ? postChannel(message)
        : postStorageMutationMessage(activeScope, message);
      if (!sent) {
        clearTimeout(timer);
        pendingMutationAcks.delete(requestId);
        resolve({
          ok: false,
          peerActive: true,
          noPeer: false,
          reason: 'Could not reach the active player tab.',
        });
      }
    });
  }

  function yieldOwnership() {
    const wasOwner = isOwner;
    takeoverGen += 1;
    pendingClaim = null;
    isOwner = false;
    hasAudioOwnership = false;
    dirty = false;
    releaseAudioLock();
    if (wasOwner) {
      postChannel({
        type: 'ownership_yield',
        scope: activeScope,
        ownerTabId: tabId,
        ownerEpoch: knownEpoch,
        writeSeq,
      });
    }
  }

  function markDirty() {
    if (isOwner) dirty = true;
  }

  function writeIfOwner(sessionPayload, { force = false, audioActive } = {}) {
    if (destroyed || !isOwner) return { ok: false, follower: true };
    if (!force && !dirty) return { ok: false, clean: true };

    const nextSeq = writeSeq + 1;
    const resolvedAudioActive = typeof audioActive === 'boolean' ? audioActive : hasAudioOwnership;
    const result = saveOwnedPlaybackSession(activeUserId, {
      ...sessionPayload,
      audioActive: resolvedAudioActive,
      isPlaying: Boolean(sessionPayload?.isPlaying),
    }, {
      tabId,
      ownerEpoch: knownEpoch,
      writeSeq: nextSeq,
    });

    if (result.conflict) {
      takeoverGen += 1;
      pendingClaim = null;
      const storedEpoch = Number(result.stored?.ownerEpoch) || 0;
      const storedSeq = Number(result.stored?.writeSeq) || 0;
      knownEpoch = Math.max(knownEpoch, storedEpoch);
      writeSeq = Math.max(writeSeq, storedSeq);
      isOwner = false;
      hasAudioOwnership = false;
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
      if (result.snapshot) {
        lastWrittenSnapshot = result.snapshot;
        postChannel({
          type: 'playback_snapshot',
          scope: activeScope,
          ownerTabId: tabId,
          ownerEpoch: knownEpoch,
          writeSeq,
          audioActive: resolvedAudioActive,
          snapshot: result.snapshot,
        });
      }
    }
    return result;
  }

  function reconcileFromStorage() {
    const stored = loadPlaybackSession(activeUserId);
    if (!stored) return null;
    if (stored.accountScope && stored.accountScope !== activeScope) return null;
    if (stored.ownerTabId && stored.ownerTabId === tabId) return null;
    if (!isRevisionNewer(stored, { ownerEpoch: knownEpoch, writeSeq })) return null;
    knownEpoch = stored.ownerEpoch;
    writeSeq = stored.writeSeq;
    if (isUnexpiredRemoteLease(stored)) {
      setRemoteAudioOwner(stored.ownerTabId, stored.ownerEpoch, Number(stored.savedAt) || Date.now());
    } else if (stored.audioActive === false) {
      clearRemoteAudioOwner(stored.ownerTabId);
    }
    // Focus/visibility/pageshow reconcile MUST NOT stop current owning tab or claim lock
    if (!isOwner) {
      onRemoteUpdate?.(stored);
      return stored;
    }
    return null;
  }

  return {
    tabId,
    setAccount,
    claimOwnership,
    claimMutationOwnership,
    claimPlaybackOwnership,
    hasActiveRemoteAudioOwner,
    requestQueueMutation,
    yieldOwnership,
    reconcileFromStorage,
    markDirty,
    writeIfOwner,
    isOwner: () => isOwner,
    isAudioOwner: () => isOwner && hasAudioOwnership,
    getCursor: () => ({ tabId, ownerEpoch: knownEpoch, writeSeq }),
    destroy() {
      destroyed = true;
      takeoverGen += 1;
      pendingClaim = null;
      clearPendingWaiters();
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
