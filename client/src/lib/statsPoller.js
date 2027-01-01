import { buildStatsKey } from './listeningOccurrence.js';

export const LOCAL_ACTIVE_INTERVAL_MS = 3000;
export const LOCAL_LIST_INTERVAL_MS = 15000;
export const REPORTED_ACTIVE_INTERVAL_MS = 25000;
export const REPORTED_LIST_INTERVAL_MS = 60000;
export const MAX_BACKOFF_MS = 300000;
export const MAX_BATCH_SIZE = 50;

function toDescriptor(track) {
  if (!track || typeof track !== 'object') return null;
  if (track.master_track_id != null && Number.isInteger(Number(track.master_track_id)) && Number(track.master_track_id) > 0) {
    return { master_track_id: Number(track.master_track_id) };
  }
  if (track.provider && track.external_id) {
    return { provider: String(track.provider), external_id: String(track.external_id) };
  }
  return null;
}

function parseTimestampMs(value) {
  if (value == null) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function computeBackoffMs(baseMs, errorCount, retryAfterSeconds, randomFn) {
  const retryMs = Number.isFinite(Number(retryAfterSeconds)) && Number(retryAfterSeconds) > 0
    ? Number(retryAfterSeconds) * 1000
    : 0;
  const exp = Math.min(MAX_BACKOFF_MS, baseMs * Math.pow(2, Math.min(Math.max(errorCount, 0), 5)));
  const jitter = Math.max(0, Math.min(1, randomFn())) * 0.15;
  const baseline = Math.max(Math.min(MAX_BACKOFF_MS, exp), retryMs);
  return Math.round(baseline * (1 + jitter));
}

export function createStatsPoller({
  now = () => Date.now(),
  random = () => Math.random(),
  localActiveIntervalMs = LOCAL_ACTIVE_INTERVAL_MS,
  localListIntervalMs = LOCAL_LIST_INTERVAL_MS,
  reportedActiveIntervalMs = REPORTED_ACTIVE_INTERVAL_MS,
  reportedListIntervalMs = REPORTED_LIST_INTERVAL_MS,
  onDispatch = null,
} = {}) {
  let activeKey = '';
  let activeDescriptor = null;
  let activeDynamicKey = '';
  let activeDynamicDescriptor = null;
  const scopes = new Map(); // scopeId -> Map<key, descriptor>
  const targets = new Map(); // key -> target state
  const pendingPriorityLocal = new Map(); // key -> { descriptor, seq }
  const localInFlightPrioritySeq = new Map(); // key -> seq at start of current in-flight local request
  let prioritySeq = 0;
  let localInFlight = false;
  let reportedInFlight = false;
  let visible = true;
  let localBackoffUntil = 0;
  let reportedBackoffUntil = 0;
  let localErrorCount = 0;
  let reportedErrorCount = 0;

  function ensureTarget(key, descriptor) {
    let target = targets.get(key);
    if (!target) {
      target = {
        key,
        descriptor,
        lastLocalAt: 0,
        nextLocalAt: 0,
        lastReportedAt: 0,
        nextReportedAt: 0,
        reportedStatus: null,
        asOf: null,
        retryAfterSeconds: null,
        refreshingLocal: false,
        refreshingReported: false,
      };
      targets.set(key, target);
    } else if (descriptor) {
      target.descriptor = descriptor;
    }
    return target;
  }

  function isActiveKey(key) {
    return Boolean(key && (key === activeKey || key === activeDynamicKey));
  }

  function getTrackedMap() {
    const map = new Map();
    if (activeKey && activeDescriptor) {
      map.set(activeKey, { descriptor: activeDescriptor, isActive: true });
    }
    if (activeDynamicKey && activeDynamicDescriptor && !map.has(activeDynamicKey)) {
      map.set(activeDynamicKey, { descriptor: activeDynamicDescriptor, isActive: true });
    }
    for (const scopeMap of scopes.values()) {
      for (const [k, desc] of scopeMap.entries()) {
        if (!map.has(k)) {
          map.set(k, { descriptor: desc, isActive: isActiveKey(k) });
        }
      }
    }
    return map;
  }

  function pruneUnusedTargets() {
    const tracked = getTrackedMap();
    for (const k of targets.keys()) {
      if (!tracked.has(k) && !pendingPriorityLocal.has(k)) {
        targets.delete(k);
      }
    }
  }

  function getDueBatch(lane = 'local', at = now()) {
    if (!visible) return [];
    const isReported = lane === 'reported';
    const laneBackoff = isReported ? reportedBackoffUntil : localBackoffUntil;
    if (at < laneBackoff) return [];

    const batch = [];
    const added = new Set();

    // Priority local keys go first even if not in current active scope
    if (!isReported && pendingPriorityLocal.size > 0) {
      for (const [k, entry] of pendingPriorityLocal.entries()) {
        if (!entry?.descriptor) continue;
        ensureTarget(k, entry.descriptor);
        batch.push({ key: k, descriptor: entry.descriptor, isActive: isActiveKey(k), priority: true, prioritySeq: entry.seq });
        added.add(k);
        if (batch.length >= MAX_BATCH_SIZE) return batch;
      }
    }

    const tracked = getTrackedMap();
    // Always evaluate active track first
    const entries = Array.from(tracked.entries()).sort((a, b) => (b[1].isActive ? 1 : 0) - (a[1].isActive ? 1 : 0));

    for (const [key, { descriptor, isActive }] of entries) {
      if (added.has(key)) continue;
      const target = ensureTarget(key, descriptor);
      if (isReported) {
        const interval = isActive ? reportedActiveIntervalMs : reportedListIntervalMs;
        const deadline = target.nextReportedAt > 0
          ? target.nextReportedAt
          : (target.lastReportedAt > 0 ? target.lastReportedAt + interval : 0);
        if (at >= deadline) {
          batch.push({ key, descriptor: target.descriptor, isActive, priority: false });
          added.add(key);
        }
      } else {
        const interval = isActive ? localActiveIntervalMs : localListIntervalMs;
        const deadline = target.nextLocalAt > 0
          ? target.nextLocalAt
          : (target.lastLocalAt > 0 ? target.lastLocalAt + interval : 0);
        if (at >= deadline) {
          batch.push({ key, descriptor: target.descriptor, isActive, priority: false });
          added.add(key);
        }
      }
      if (batch.length >= MAX_BATCH_SIZE) break;
    }

    return batch;
  }

  function dispatchDue({ forcePriorityOnly = false, at = now() } = {}) {
    if (!visible || typeof onDispatch !== 'function') return { local: [], reported: [] };
    const result = { local: [], reported: [] };

    if (!localInFlight && at >= localBackoffUntil) {
      const localBatch = forcePriorityOnly
        ? Array.from(pendingPriorityLocal.entries()).slice(0, MAX_BATCH_SIZE).map(([key, entry]) => ({
            key,
            descriptor: entry.descriptor,
            isActive: isActiveKey(key),
            priority: true,
            prioritySeq: entry.seq,
          }))
        : getDueBatch('local', at);
      if (localBatch.length > 0) {
        result.local = localBatch;
        onDispatch('local', localBatch);
      }
    }

    if (!forcePriorityOnly && !reportedInFlight) {
      const reportedBatch = getDueBatch('reported', at);
      if (reportedBatch.length > 0) {
        result.reported = reportedBatch;
        onDispatch('reported', reportedBatch);
      }
    }

    return result;
  }

  function markInFlight(lane, batch = [], inFlight = true) {
    if (lane === 'reported') {
      reportedInFlight = inFlight;
    } else {
      localInFlight = inFlight;
      if (inFlight) {
        localInFlightPrioritySeq.clear();
        for (const item of batch) {
          if (item.prioritySeq != null) {
            localInFlightPrioritySeq.set(item.key, item.prioritySeq);
          } else {
            const pending = pendingPriorityLocal.get(item.key);
            if (pending) localInFlightPrioritySeq.set(item.key, pending.seq);
          }
        }
      }
    }
    for (const item of batch) {
      const target = targets.get(item.key);
      if (!target) continue;
      if (lane === 'reported') target.refreshingReported = inFlight;
      else target.refreshingLocal = inFlight;
    }
  }

  function recordSuccess(lane, response, { requestedKeys = [], at = now() } = {}) {
    const isReported = lane === 'reported';
    const counts = Array.isArray(response?.counts) ? response.counts : [];
    const matchedKeys = new Set(requestedKeys);

    if (isReported) {
      reportedErrorCount = 0;
      reportedBackoffUntil = 0;
    } else {
      localErrorCount = 0;
      localBackoffUntil = 0;
      for (const k of requestedKeys) {
        const pending = pendingPriorityLocal.get(k);
        const startedSeq = localInFlightPrioritySeq.get(k);
        // Only clear priority entry if it was ALREADY included in the in-flight request!
        if (pending && startedSeq != null && pending.seq <= startedSeq) {
          pendingPriorityLocal.delete(k);
        }
      }
      localInFlightPrioritySeq.clear();
    }

    for (const row of counts) {
      if (!row) continue;
      const keys = [];
      if (row.master_track_id != null) keys.push(`local:${row.master_track_id}`);
      if (row.provider && row.external_id) keys.push(`live:${row.provider}:${row.external_id}`);
      if (row.key) keys.push(String(row.key));
      for (const k of keys) {
        matchedKeys.add(k);
        const existing = targets.get(k);
        if (!existing) continue;
        const isActive = isActiveKey(k);
        if (!isReported) {
          existing.lastLocalAt = at;
          existing.nextLocalAt = at + (isActive ? localActiveIntervalMs : localListIntervalMs);
          existing.refreshingLocal = false;
          // NEVER touch reportedStatus / nextReportedAt / asOf on local-only polls!
        } else {
          existing.lastReportedAt = at;
          existing.refreshingReported = false;
          const statuses = Array.isArray(row.reported_status) ? row.reported_status : [];
          let earliestNext = 0;
          let worstStatus = null;
          let latestAsOf = null;
          let maxRetryAfter = null;

          for (const st of statuses) {
            if (!st || typeof st !== 'object') continue;
            const nextMs = parseTimestampMs(st.next_check_at);
            if (nextMs > 0 && (earliestNext === 0 || nextMs < earliestNext)) {
              earliestNext = nextMs;
            }
            if (st.as_of && (!latestAsOf || parseTimestampMs(st.as_of) > parseTimestampMs(latestAsOf))) {
              latestAsOf = st.as_of;
            }
            if (Number.isFinite(Number(st.retry_after_seconds)) && Number(st.retry_after_seconds) > 0) {
              maxRetryAfter = Math.max(maxRetryAfter || 0, Number(st.retry_after_seconds));
            }
            const s = String(st.status || '').toLowerCase();
            if (s === 'rate_limited') worstStatus = 'rate_limited';
            else if (s === 'unavailable' && worstStatus !== 'rate_limited') worstStatus = 'unavailable';
            else if (s === 'stale' && !['rate_limited', 'unavailable'].includes(worstStatus)) worstStatus = 'stale';
            else if (s === 'cached' && !['rate_limited', 'unavailable', 'stale'].includes(worstStatus)) worstStatus = 'cached';
            else if (s === 'fresh' && !worstStatus) worstStatus = 'fresh';
          }

          if (worstStatus) existing.reportedStatus = worstStatus;
          if (latestAsOf) existing.asOf = latestAsOf;
          existing.retryAfterSeconds = maxRetryAfter;

          const baseInterval = isActive ? reportedActiveIntervalMs : reportedListIntervalMs;
          if (earliestNext > at) {
            existing.nextReportedAt = earliestNext;
          } else if (maxRetryAfter && worstStatus === 'rate_limited') {
            existing.nextReportedAt = at + maxRetryAfter * 1000;
          } else {
            existing.nextReportedAt = at + baseInterval;
          }
        }
      }
    }

    // Ensure every requested key advances its deadline even if absent from rows
    for (const k of matchedKeys) {
      const target = targets.get(k);
      if (!target) continue;
      const isActive = isActiveKey(k);
      if (!isReported) {
        if (target.lastLocalAt < at) {
          target.lastLocalAt = at;
          target.nextLocalAt = at + (isActive ? localActiveIntervalMs : localListIntervalMs);
        }
        target.refreshingLocal = false;
      } else {
        if (target.lastReportedAt < at) {
          target.lastReportedAt = at;
          if (target.nextReportedAt <= at) {
            target.nextReportedAt = at + (isActive ? reportedActiveIntervalMs : reportedListIntervalMs);
          }
        }
        target.refreshingReported = false;
      }
    }

    if (isReported) {
      reportedInFlight = false;
    } else {
      localInFlight = false;
      // Immediately drain any priority local refresh queued while in flight!
      if (pendingPriorityLocal.size > 0 && visible && typeof onDispatch === 'function') {
        dispatchDue({ forcePriorityOnly: true, at });
      }
    }
  }

  function recordError(lane, err = null, { requestedKeys = [], at = now() } = {}) {
    const isReported = lane === 'reported';
    const status = Number(err?.status || 0);
    const retryAfter = Number(
      err?.payload?.retry_after_seconds ??
      err?.retryAfterSeconds ??
      0
    );

    if (isReported) {
      reportedInFlight = false;
      reportedErrorCount += 1;
      const baseMs = status === 429 ? 30_000 : 15_000;
      const backoff = computeBackoffMs(baseMs, reportedErrorCount - 1, retryAfter, random);
      reportedBackoffUntil = at + backoff;
      for (const k of requestedKeys) {
        const target = targets.get(k);
        if (!target) continue;
        target.refreshingReported = false;
        target.nextReportedAt = Math.max(target.nextReportedAt, at + backoff);
        if (status === 429) target.reportedStatus = 'rate_limited';
        else if (!target.reportedStatus) target.reportedStatus = 'stale';
        if (retryAfter > 0) target.retryAfterSeconds = retryAfter;
      }
    } else {
      localInFlight = false;
      localInFlightPrioritySeq.clear();
      localErrorCount += 1;
      const baseMs = status === 429 ? 10_000 : 5_000;
      const backoff = computeBackoffMs(baseMs, localErrorCount - 1, retryAfter, random);
      localBackoffUntil = at + backoff;
      for (const k of requestedKeys) {
        const target = targets.get(k);
        if (!target) continue;
        target.refreshingLocal = false;
        target.nextLocalAt = Math.max(target.nextLocalAt, at + backoff);
      }
    }
  }

  function queuePriorityLocalRefresh(tracks = [], { at = now() } = {}) {
    let added = false;
    for (const track of tracks || []) {
      const key = buildStatsKey(track);
      const desc = toDescriptor(track);
      if (!key || !desc) continue;
      ensureTarget(key, desc);
      prioritySeq += 1;
      pendingPriorityLocal.set(key, { descriptor: desc, seq: prioritySeq });
      // Do NOT reset reported deadlines or invalidate reported_counts!
      added = true;
    }
    if (!added) return [];
    // If local lane is currently idle and visible, fire immediately; otherwise success handler drains it right after completion!
    if (!localInFlight && visible && at >= localBackoffUntil) {
      const batch = Array.from(pendingPriorityLocal.entries()).slice(0, MAX_BATCH_SIZE).map(([key, entry]) => ({
        key,
        descriptor: entry.descriptor,
        isActive: isActiveKey(key),
        priority: true,
        prioritySeq: entry.seq,
      }));
      if (typeof onDispatch === 'function') {
        onDispatch('local', batch);
      }
      return batch;
    }
    return [];
  }

  function setActiveTrack(track, { trigger = false, at = now() } = {}) {
    const nextKey = buildStatsKey(track);
    const nextDesc = toDescriptor(track);
    const changed = nextKey !== activeKey;
    activeKey = nextKey;
    activeDescriptor = nextDesc;
    if (nextKey && nextDesc) {
      const target = ensureTarget(nextKey, nextDesc);
      if (changed) {
        // Active track change allows immediate due-check against active interval
        if (target.lastLocalAt + localActiveIntervalMs <= at) target.nextLocalAt = 0;
        if (target.nextReportedAt <= at) target.nextReportedAt = Math.min(target.nextReportedAt, at);
      }
    }
    pruneUnusedTargets();
    if (changed && trigger && visible) {
      return dispatchDue({ at });
    }
    return { local: [], reported: [] };
  }

  function setActiveDynamicTarget(source, { trigger = false, at = now() } = {}) {
    const provider = String(source?.platform || source?.provider || '').trim();
    const externalId = String(source?.external_track_id || source?.external_id || '').trim();
    const valid = Boolean(provider && externalId && provider !== 'Local_Upload');
    const candidateKey = valid ? `live:${provider}:${externalId}` : '';
    const nextKey = candidateKey && candidateKey !== activeKey ? candidateKey : '';
    const nextDesc = nextKey ? { provider, external_id: externalId } : null;
    const changed = nextKey !== activeDynamicKey;
    activeDynamicKey = nextKey;
    activeDynamicDescriptor = nextDesc;
    if (nextKey && nextDesc) {
      const target = ensureTarget(nextKey, nextDesc);
      if (changed) {
        if (target.lastLocalAt + localActiveIntervalMs <= at) target.nextLocalAt = 0;
        if (target.nextReportedAt <= at) target.nextReportedAt = Math.min(target.nextReportedAt, at);
      }
    }
    pruneUnusedTargets();
    if (changed && trigger && visible) {
      return dispatchDue({ at });
    }
    return { local: [], reported: [] };
  }

  function registerScope(scopeId, tracks = [], { trigger = false, at = now() } = {}) {
    const id = String(scopeId || 'default');
    const nextMap = new Map();
    for (const track of tracks || []) {
      const key = buildStatsKey(track);
      const desc = toDescriptor(track);
      if (!key || !desc) continue;
      if (!nextMap.has(key)) {
        nextMap.set(key, desc);
        ensureTarget(key, desc);
      }
      if (nextMap.size >= MAX_BATCH_SIZE) break;
    }
    if (nextMap.size === 0) {
      scopes.delete(id);
    } else {
      scopes.set(id, nextMap);
    }
    pruneUnusedTargets();
    if (trigger && visible) {
      return dispatchDue({ at });
    }
    return { local: [], reported: [] };
  }

  function setVisible(isVisible, { triggerOnShow = true, at = now() } = {}) {
    const prev = visible;
    visible = Boolean(isVisible);
    if (!prev && visible && triggerOnShow) {
      return dispatchDue({ at });
    }
    return { local: [], reported: [] };
  }

  function handleFocus({ at = now() } = {}) {
    if (!visible) return { local: [], reported: [] };
    return dispatchDue({ at });
  }

  function tick({ at = now() } = {}) {
    if (!visible) return { local: [], reported: [] };
    return dispatchDue({ at });
  }

  function getTargetMeta(key) {
    const t = targets.get(key);
    if (!t) return null;
    return {
      reportedStatus: t.reportedStatus,
      asOf: t.asOf,
      nextCheckAt: t.nextReportedAt > 0 ? t.nextReportedAt : null,
      retryAfterSeconds: t.retryAfterSeconds,
      refreshingLocal: t.refreshingLocal,
      refreshingReported: t.refreshingReported,
    };
  }

  function hasPendingPriorityLocal() {
    return pendingPriorityLocal.size > 0;
  }

  function isInFlight(lane = 'local') {
    return lane === 'reported' ? reportedInFlight : localInFlight;
  }

  function getBackoffUntil(lane = 'local') {
    return lane === 'reported' ? reportedBackoffUntil : localBackoffUntil;
  }

  function clear() {
    activeKey = '';
    activeDescriptor = null;
    activeDynamicKey = '';
    activeDynamicDescriptor = null;
    scopes.clear();
    targets.clear();
    pendingPriorityLocal.clear();
    localInFlightPrioritySeq.clear();
    prioritySeq = 0;
    localInFlight = false;
    reportedInFlight = false;
    localBackoffUntil = 0;
    reportedBackoffUntil = 0;
    localErrorCount = 0;
    reportedErrorCount = 0;
  }

  return {
    setActiveTrack,
    setActiveDynamicTarget,
    registerScope,
    setVisible,
    handleFocus,
    tick,
    getDueBatch,
    markInFlight,
    recordSuccess,
    recordError,
    queuePriorityLocalRefresh,
    getTargetMeta,
    hasPendingPriorityLocal,
    isInFlight,
    getBackoffUntil,
    clear,
  };
}
