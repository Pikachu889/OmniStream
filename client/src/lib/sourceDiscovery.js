export const SOURCE_CACHE_MAX_ENTRIES = 64;
export const SOURCE_CACHE_POSITIVE_TTL_MS = 5 * 60 * 1000;
export const SOURCE_CACHE_MISS_TTL_MS = 30 * 1000;

const MATCHED_STATUSES = new Set(['default', 'matched']);

function normalizeText(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function normalizeViewerKey(viewerId) {
  if (viewerId == null) return 'guest';
  const trimmed = String(viewerId).trim();
  return trimmed || 'guest';
}

export function buildSourceDiscoveryKey(track) {
  if (!track || typeof track !== 'object') return '';
  if (track.master_track_id != null) {
    const id = Number(track.master_track_id);
    if (Number.isInteger(id) && id > 0) {
      return `mt:${id}`;
    }
  }
  const isrc = typeof track.isrc === 'string' ? track.isrc.trim().toUpperCase() : '';
  if (isrc) return `isrc:${isrc}`;

  const provider = String(track.provider || '').trim();
  const externalId = String(track.external_id || '').trim();
  if (provider && externalId) return `live:${provider}:${externalId}`;

  const title = normalizeText(track.title);
  if (!title) return '';
  const artistsRaw = Array.isArray(track.artists) ? track.artists.join(', ') : String(track.artists || '');
  const artists = normalizeText(artistsRaw);
  const durationMs = Number(track.duration_ms) || (Number(track.duration_seconds) ? Math.round(Number(track.duration_seconds) * 1000) : 0);
  const bucket = durationMs > 0 ? Math.round(durationMs / 2000) * 2000 : 0;
  return `meta:${title}|${artists}|${bucket}`;
}

export function buildSourceDiscoveryPayload(track) {
  if (!track || typeof track !== 'object') return null;
  if (track.master_track_id != null) {
    const id = Number(track.master_track_id);
    if (Number.isInteger(id) && id > 0) {
      return { master_track_id: id };
    }
  }
  const title = String(track.title || '').trim();
  const artists = Array.isArray(track.artists)
    ? track.artists.map((part) => String(part).trim()).filter(Boolean)
    : String(track.artists || '')
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean);
  const durationMs =
    Number(track.duration_ms) ||
    (Number(track.duration_seconds) ? Math.round(Number(track.duration_seconds) * 1000) : 0);
  const payloadTrack = {
    title,
    artists,
    duration_ms: Math.max(0, Math.round(durationMs)),
    ...(track.isrc ? { isrc: String(track.isrc).trim() } : {}),
    ...(track.provider ? { provider: String(track.provider).trim() } : {}),
    ...(track.external_id ? { external_id: String(track.external_id).trim() } : {}),
    ...(track.canonical_url ? { canonical_url: String(track.canonical_url).trim() } : {}),
  };
  if (!payloadTrack.title && !payloadTrack.external_id) return null;
  return { track: payloadTrack };
}

export function isMatchedAvailableSource(source) {
  if (!source || typeof source !== 'object' || !source.platform) return false;
  const available =
    source.available === true ||
    source.is_available === true ||
    source.is_available === 1 ||
    source.is_available === '1';
  if (!available) return false;
  if (source.status != null && !MATCHED_STATUSES.has(String(source.status))) {
    return false;
  }
  return true;
}

export function isPositiveDiscoveryResult(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.sources)) return false;
  return data.sources.some(isMatchedAvailableSource);
}

export function createSourceDiscoveryCache({
  maxEntries = SOURCE_CACHE_MAX_ENTRIES,
  positiveTtlMs = SOURCE_CACHE_POSITIVE_TTL_MS,
  missTtlMs = SOURCE_CACHE_MISS_TTL_MS,
} = {}) {
  const entries = new Map();
  const limit = Math.max(1, Number(maxEntries) || SOURCE_CACHE_MAX_ENTRIES);

  function compositeKey(viewerId, identityKey) {
    if (!identityKey) return '';
    return `${normalizeViewerKey(viewerId)}::${String(identityKey)}`;
  }

  return {
    get(viewerId, identityKey, now = Date.now()) {
      const key = compositeKey(viewerId, identityKey);
      if (!key || !entries.has(key)) return null;
      const entry = entries.get(key);
      if (!entry || now >= entry.expiresAt) {
        entries.delete(key);
        return null;
      }
      // Refresh LRU order
      entries.delete(key);
      entries.set(key, entry);
      return entry.data;
    },

    set(viewerId, identityKey, data, now = Date.now()) {
      const key = compositeKey(viewerId, identityKey);
      if (!key || !data || typeof data !== 'object') return false;
      // Never cache error payloads or partial responses containing a provider error
      if (data.error || data.status === 'error') return false;
      if (
        data.providers &&
        typeof data.providers === 'object' &&
        Object.values(data.providers).some((entry) => entry?.status === 'error')
      ) {
        return false;
      }
      const positive = isPositiveDiscoveryResult(data);
      const ttl = positive ? positiveTtlMs : missTtlMs;
      if (ttl <= 0) return false;

      if (entries.has(key)) {
        entries.delete(key);
      } else if (entries.size >= limit) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey !== undefined) entries.delete(oldestKey);
      }
      entries.set(key, {
        data,
        positive,
        expiresAt: now + ttl,
      });
      return true;
    },

    clearViewer(viewerId) {
      const prefix = `${normalizeViewerKey(viewerId)}::`;
      for (const key of Array.from(entries.keys())) {
        if (key.startsWith(prefix)) entries.delete(key);
      }
    },

    clear() {
      entries.clear();
    },

    get size() {
      return entries.size;
    },
  };
}

export function deriveSourceDropdownOptions({
  discovery = null,
  fallbackSources = [],
  preferredPlatform = '',
} = {}) {
  const rawList =
    discovery && discovery.status === 'ready'
      ? (Array.isArray(discovery.sources) ? discovery.sources : [])
      : (Array.isArray(discovery?.sources) && discovery.sources.length > 0
          ? discovery.sources
          : (Array.isArray(fallbackSources) ? fallbackSources : []));

  const byPlatform = new Map();
  for (const source of rawList) {
    if (!isMatchedAvailableSource(source)) continue;
    const platform = String(source.platform);
    if (!byPlatform.has(platform)) {
      byPlatform.set(platform, {
        ...source,
        platform,
        available: true,
        is_available: true,
        isDefault: source.status === 'default' || (Boolean(discovery?.defaultPlatform) && discovery.defaultPlatform === platform),
      });
    }
  }

  const options = Array.from(byPlatform.values());
  const defaultSource = options.find((opt) => opt.isDefault) || null;
  const defaultPlatform =
    (discovery?.defaultPlatform && byPlatform.has(discovery.defaultPlatform) ? discovery.defaultPlatform : '') ||
    defaultSource?.platform ||
    '';

  const normalizedPreferred = String(preferredPlatform || '').trim();
  const unavailablePreferred = Boolean(normalizedPreferred && !byPlatform.has(normalizedPreferred));

  const unavailableProviders = [];
  if (discovery?.providers && typeof discovery.providers === 'object') {
    for (const [platform, info] of Object.entries(discovery.providers)) {
      if (!platform || !info || typeof info !== 'object') continue;
      if (info.available === false || !MATCHED_STATUSES.has(String(info.status || ''))) {
        if (info.available !== true && !byPlatform.has(platform)) {
          unavailableProviders.push({
            platform,
            status: info.status || 'unavailable',
            reason: info.reason || '',
          });
        }
      }
    }
  }

  return {
    options,
    defaultPlatform,
    unavailablePreferred,
    unavailableProviders,
  };
}
