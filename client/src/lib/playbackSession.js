export const PLAYBACK_SESSION_PREFIX = 'omnistream.playback.v1:';
export const PLAYBACK_SESSION_VERSION = 2;
export const SUPPORTED_SESSION_VERSIONS = new Set([1, 2]);
export const MAX_QUEUE_ENTRIES = 100;
export const MAX_SESSION_BYTES = 131072; // 128 KiB UTF-8
export const MAX_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'refresh_token',
  'auth',
  'authorization',
  'ticket',
  'sig',
  'signature',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-goog-signature',
  'x-goog-credential',
]);

const VALID_PLATFORMS = new Set(['', 'Spotify', 'YouTube', 'SoundCloud', 'Local_Upload']);
const VALID_REPEATS = new Set(['off', 'one', 'all']);
const VALID_CONTEXT_TYPES = new Set(['library', 'playlist', 'likes', 'search', 'artist', 'single']);
const LOCAL_STREAM_PATH_RE = /^\/api\/uploads\/\d+\/stream$/;

const TRACK_ALLOWLIST = [
  '_kind',
  'master_track_id',
  'provider',
  'external_id',
  'title',
  'artists',
  'album_title',
  'genre_name',
  'duration_seconds',
  'duration_ms',
  'isrc',
  'artwork_url',
  'cover_art_url',
  'canonical_url',
  'embed_url',
  'playable',
  'is_demo',
  'is_local_upload',
  'upload_id',
  'source_scope',
  'sources',
];

const URL_FIELDS = new Set(['artwork_url', 'cover_art_url', 'canonical_url', 'embed_url']);

export function getPlaybackSessionKey(userId) {
  const scope = userId != null && String(userId).trim() !== '' ? String(userId).trim() : 'guest';
  return `${PLAYBACK_SESSION_PREFIX}${scope}`;
}

export function sanitizeSessionUrl(value) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('/')) {
    if (trimmed.includes('?') || trimmed.includes('#')) return undefined;
    return LOCAL_STREAM_PATH_RE.test(trimmed) ? trimmed : undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      for (const paramKey of parsed.searchParams.keys()) {
        if (SENSITIVE_QUERY_KEYS.has(paramKey.toLowerCase())) {
          return undefined;
        }
      }
      return parsed.href;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function sanitizeSourceItem(source) {
  if (!source || typeof source !== 'object') return null;
  const platform = typeof source.platform === 'string' && VALID_PLATFORMS.has(source.platform) && source.platform
    ? source.platform
    : null;
  if (!platform) return null;
  const out = { platform };
  if (source.external_track_id != null) out.external_track_id = String(source.external_track_id).slice(0, 255);
  if (source.source_id != null) out.source_id = String(source.source_id).slice(0, 128);
  const canonicalUrl = sanitizeSessionUrl(source.canonical_url);
  if (canonicalUrl) out.canonical_url = canonicalUrl;
  const embedUrl = sanitizeSessionUrl(source.embed_url);
  if (embedUrl) out.embed_url = embedUrl;
  if (typeof source.is_available === 'boolean' || source.is_available === 0 || source.is_available === 1) {
    out.is_available = Boolean(source.is_available);
  }
  return out;
}

export function sanitizeTrack(track, options = {}) {
  if (!track || typeof track !== 'object') return null;
  const out = {};
  for (const field of TRACK_ALLOWLIST) {
    if (!(field in track) || track[field] === undefined || track[field] === null) continue;
    const value = track[field];
    if (URL_FIELDS.has(field)) {
      const safe = sanitizeSessionUrl(value);
      if (safe) out[field] = safe;
    } else if (field === 'sources') {
      if (!options.omitSources && Array.isArray(value)) {
        const sanitizedSources = value.map(sanitizeSourceItem).filter(Boolean).slice(0, 8);
        if (sanitizedSources.length > 0) out.sources = sanitizedSources;
      }
    } else if (field === 'artists') {
      if (Array.isArray(value)) {
        out.artists = value.map((a) => String(a).trim()).filter(Boolean).slice(0, 12).join(', ');
      } else {
        out.artists = String(value).slice(0, 255);
      }
    } else if (field === 'title' || field === 'album_title' || field === 'genre_name' || field === 'isrc' || field === 'external_id' || field === 'source_scope') {
      out[field] = String(value).slice(0, 255);
    } else if (field === '_kind') {
      if (value === 'live' || value === 'local') out._kind = value;
    } else if (field === 'provider') {
      if (typeof value === 'string' && VALID_PLATFORMS.has(value) && value) out.provider = value;
    } else if (field === 'master_track_id' || field === 'upload_id') {
      const num = Number(value);
      if (Number.isInteger(num) && num > 0) out[field] = num;
    } else if (field === 'duration_seconds' || field === 'duration_ms') {
      const num = Number(value);
      if (Number.isFinite(num) && num >= 0) out[field] = num;
    } else if (field === 'playable' || field === 'is_demo' || field === 'is_local_upload') {
      out[field] = value === true || value === 1 || value === '1';
    }
  }
  if (!out.title && out.master_track_id == null && !out.external_id) return null;
  return out;
}

function sanitizeLastResolved(lastResolved) {
  if (!lastResolved || typeof lastResolved !== 'object') return null;
  const platform = typeof lastResolved.platform === 'string' && VALID_PLATFORMS.has(lastResolved.platform) && lastResolved.platform
    ? lastResolved.platform
    : null;
  if (!platform) return null;
  return {
    platform,
    externalTrackId: lastResolved.externalTrackId != null ? String(lastResolved.externalTrackId).slice(0, 255) : '',
    sourceId: lastResolved.sourceId != null ? String(lastResolved.sourceId).slice(0, 128) : '',
  };
}

function sanitizeContext(context) {
  if (!context || typeof context !== 'object') return null;
  if (!VALID_CONTEXT_TYPES.has(context.type)) return null;
  const out = { type: context.type };
  if (context.id != null && String(context.id).trim() !== '') {
    out.id = String(context.id).trim().slice(0, 128);
  }
  return out;
}

function utf8ByteLength(str) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).byteLength;
  }
  return unescape(encodeURIComponent(str)).length;
}

function sanitizeQueueEntries(input, options = {}) {
  const queueInput = Array.isArray(input) ? input.slice(0, MAX_QUEUE_ENTRIES) : [];
  const seenUids = new Set();
  const queue = [];
  for (const entry of queueInput) {
    if (!entry || typeof entry !== 'object') continue;
    const uid = typeof entry.uid === 'string' && entry.uid.trim() ? entry.uid.trim().slice(0, 160) : '';
    if (!uid || seenUids.has(uid)) continue;
    const track = sanitizeTrack(entry.track, options);
    if (!track) continue;
    seenUids.add(uid);
    queue.push({ uid, track });
  }
  return { queue, seenUids };
}

export function sanitizePlaybackSession(raw, now = Date.now(), options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  if (!SUPPORTED_SESSION_VERSIONS.has(raw.v)) return null;
  const savedAt = Number(raw.savedAt);
  if (!Number.isFinite(savedAt) || savedAt <= 0) return null;
  if (now - savedAt > MAX_SESSION_TTL_MS) return null;
  if (savedAt > now + 5 * 60 * 1000) return null;

  const { queue, seenUids } = sanitizeQueueEntries(raw.queue, options);
  const baseQueue = !options.omitBaseQueue && Array.isArray(raw.baseQueue)
    ? sanitizeQueueEntries(raw.baseQueue, { ...options, omitSources: true }).queue
    : null;

  const currentUid = typeof raw.currentUid === 'string' && seenUids.has(raw.currentUid)
    ? raw.currentUid
    : null;
  const activeTrack = sanitizeTrack(raw.activeTrack, options);
  const requestedPlatform = typeof raw.requestedPlatform === 'string' && VALID_PLATFORMS.has(raw.requestedPlatform)
    ? raw.requestedPlatform
    : '';
  const positionSeconds = Number.isFinite(Number(raw.positionSeconds)) && Number(raw.positionSeconds) >= 0
    ? Number(raw.positionSeconds)
    : 0;
  const repeat = VALID_REPEATS.has(raw.repeat) ? raw.repeat : 'off';
  const shuffle = Boolean(raw.shuffle);
  const volumeRaw = Number(raw.volume);
  const volume = Number.isFinite(volumeRaw) ? Math.min(Math.max(volumeRaw, 0), 1) : 1;
  const muted = Boolean(raw.muted);
  const lastNonZeroRaw = Number(raw.lastNonZeroVolume);
  const lastNonZeroVolume = Number.isFinite(lastNonZeroRaw) && lastNonZeroRaw >= 0.02
    ? Math.min(lastNonZeroRaw, 1)
    : (volume >= 0.02 ? volume : 0.8);
  const occurrenceId = typeof raw.occurrenceId === 'string' && /^[0-9a-f-]{16,64}$/i.test(raw.occurrenceId)
    ? raw.occurrenceId
    : null;
  const measuredSeconds = Number.isFinite(Number(raw.measuredSeconds)) && Number(raw.measuredSeconds) >= 0
    ? Number(raw.measuredSeconds)
    : 0;
  const ownerTabId = typeof raw.ownerTabId === 'string' && /^[a-zA-Z0-9._:-]{1,80}$/.test(raw.ownerTabId)
    ? raw.ownerTabId
    : null;
  const ownerEpochRaw = Number(raw.ownerEpoch);
  const ownerEpoch = Number.isInteger(ownerEpochRaw) && ownerEpochRaw >= 0 ? ownerEpochRaw : 0;
  const writeSeqRaw = Number(raw.writeSeq);
  const writeSeq = Number.isInteger(writeSeqRaw) && writeSeqRaw >= 0 ? writeSeqRaw : 0;
  const audioActive = raw.audioActive === true;
  const isPlaying = raw.isPlaying === true;
  const accountScope = typeof raw.accountScope === 'string' && /^[a-zA-Z0-9._:-]{1,80}$/.test(raw.accountScope)
    ? raw.accountScope
    : undefined;

  return {
    v: PLAYBACK_SESSION_VERSION,
    savedAt,
    ownerTabId,
    ownerEpoch,
    writeSeq,
    audioActive,
    isPlaying,
    ...(accountScope ? { accountScope } : {}),
    queue,
    ...(baseQueue && baseQueue.length > 0 ? { baseQueue } : {}),
    currentUid,
    activeTrack,
    requestedPlatform,
    lastResolved: sanitizeLastResolved(raw.lastResolved),
    positionSeconds,
    repeat,
    shuffle,
    volume,
    muted,
    lastNonZeroVolume,
    context: sanitizeContext(raw.context),
    occurrenceId,
    measuredSeconds,
  };
}

export function serializePlaybackSession(session, now = Date.now()) {
  const candidate = {
    ...session,
    v: PLAYBACK_SESSION_VERSION,
    savedAt: Number.isFinite(Number(session?.savedAt)) ? Number(session.savedAt) : now,
  };
  let sanitized = sanitizePlaybackSession(candidate, now);
  if (!sanitized) return null;
  let encoded = JSON.stringify(sanitized);
  if (utf8ByteLength(encoded) <= MAX_SESSION_BYTES) return encoded;

  // Strip optional per-track sources first to preserve queue entries
  sanitized = sanitizePlaybackSession(candidate, now, { omitSources: true });
  encoded = JSON.stringify(sanitized);
  if (utf8ByteLength(encoded) <= MAX_SESSION_BYTES) return encoded;

  // Drop optional baseQueue copy next to protect active queue
  sanitized = sanitizePlaybackSession(candidate, now, { omitSources: true, omitBaseQueue: true });
  encoded = JSON.stringify(sanitized);
  if (utf8ByteLength(encoded) <= MAX_SESSION_BYTES) return encoded;

  // Trim queue entries farthest from currentUid until within budget
  const hadCurrentUid = sanitized.currentUid != null;
  let entries = [...sanitized.queue];
  while (entries.length > 0 && utf8ByteLength(encoded) > MAX_SESSION_BYTES) {
    const currentIdx = hadCurrentUid
      ? entries.findIndex((e) => e.uid === sanitized.currentUid)
      : -1;
    if (currentIdx >= 0 && entries.length - 1 > currentIdx) {
      entries.pop();
    } else if (currentIdx > 0) {
      entries.shift();
    } else {
      entries.pop();
    }
    const nextCurrentUid = hadCurrentUid && entries.some((e) => e.uid === sanitized.currentUid)
      ? sanitized.currentUid
      : null;
    sanitized = {
      ...sanitized,
      queue: entries,
      currentUid: nextCurrentUid,
    };
    encoded = JSON.stringify(sanitized);
  }

  return utf8ByteLength(encoded) <= MAX_SESSION_BYTES ? encoded : null;
}

function getDefaultStorage() {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function loadPlaybackSession(userId, storage = getDefaultStorage(), now = Date.now()) {
  if (!storage) return null;
  const key = getPlaybackSessionKey(userId);
  let rawText = null;
  try {
    rawText = storage.getItem(key);
  } catch {
    return null;
  }
  if (!rawText) return null;
  if (utf8ByteLength(rawText) > MAX_SESSION_BYTES) {
    try { storage.removeItem(key); } catch {}
    return null;
  }
  try {
    const parsed = JSON.parse(rawText);
    const sanitized = sanitizePlaybackSession(parsed, now);
    if (!sanitized) {
      storage.removeItem(key);
      return null;
    }
    return sanitized;
  } catch {
    try { storage.removeItem(key); } catch {}
    return null;
  }
}

export function savePlaybackSession(userId, session, storage = getDefaultStorage(), now = Date.now()) {
  if (!storage) return false;
  const serialized = serializePlaybackSession(session, now);
  if (!serialized) return false;
  try {
    storage.setItem(getPlaybackSessionKey(userId), serialized);
    return true;
  } catch {
    return false;
  }
}

export function clearPlaybackSession(userId, storage = getDefaultStorage()) {
  if (!storage) return;
  try {
    storage.removeItem(getPlaybackSessionKey(userId));
  } catch {
    // Ignore storage errors
  }
}

export function isSameResolvedSource(lastResolved, stream) {
  if (!lastResolved || !stream) return false;
  if (!lastResolved.platform || lastResolved.platform !== stream.platform) return false;
  const extId = stream.external_track_id != null ? String(stream.external_track_id) : '';
  const srcId = stream.source_id != null ? String(stream.source_id) : '';
  if (lastResolved.externalTrackId && extId) {
    return lastResolved.externalTrackId === extId;
  }
  if (lastResolved.sourceId && srcId) {
    return lastResolved.sourceId === srcId;
  }
  if (lastResolved.platform === 'Local_Upload') {
    return Boolean(stream.stream_uri);
  }
  return false;
}
