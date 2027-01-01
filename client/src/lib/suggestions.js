export const VERSION_TAGS = Object.freeze([
  'live',
  'remix',
  'acoustic',
  'instrumental',
  'karaoke',
  'cover',
  'sped_up',
  'slowed',
  'tribute',
]);

const VERSION_PATTERNS = [
  { tag: 'live', re: /\b(?:live(?:\s+(?:at|from|in|version|session|recording|performance))?)\b/i },
  { tag: 'remix', re: /\b(?:remix|rework|bootleg|vip\s*mix|club\s*mix|dub\s*mix|extended\s*mix)\b/i },
  { tag: 'acoustic', re: /\b(?:acoustic|unplugged|stripped)\b/i },
  { tag: 'instrumental', re: /\b(?:instrumental)\b/i },
  { tag: 'karaoke', re: /\b(?:karaoke)\b/i },
  { tag: 'cover', re: /\b(?:cover)\b/i },
  { tag: 'sped_up', re: /\b(?:sped[\s_-]*up|speed[\s_-]*up|nightcore)\b/i },
  { tag: 'slowed', re: /\b(?:slowed(?:\s*(?:\+|and|&)\s*reverb)?)\b/i },
  { tag: 'tribute', re: /\b(?:tribute)\b/i },
];

const DURATION_TOLERANCE_SECONDS = 8;
const VALID_PROVIDERS = new Set(['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload']);

export function normalizeIsrc(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return cleaned.length >= 10 && cleaned.length <= 15 ? cleaned : '';
}

export function extractVersionTags(title) {
  if (!title || typeof title !== 'string') return [];
  const tags = new Set();
  for (const { tag, re } of VERSION_PATTERNS) {
    if (re.test(title)) {
      tags.add(tag);
    }
  }
  return Array.from(tags).sort();
}

export function normalizeBaseTitle(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw.toLowerCase();
  // Remove common feat/ft markers so artist credits don't split matching titles
  text = text.replace(/\(\s*(?:feat|ft|featuring)\b[^)]*\)/gi, ' ');
  text = text.replace(/\[\s*(?:feat|ft|featuring)\b[^\]]*\]/gi, ' ');
  text = text.replace(/\s+(?:feat|ft|featuring)\.?\s+.*$/i, ' ');
  // Remove parenthetical/bracketed version or remaster notes (version tags compared separately!)
  text = text.replace(/\(([^)]*)\)/g, (match, inner) => {
    if (/\b(?:remaster(?:ed)?|radio\s*edit|single\s*version|album\s*version|explicit|clean|official\s*(?:audio|video|music\s*video|lyric\s*video|visualizer)|lyrics?|hd|4k|audio)\b/i.test(inner)) {
      return ' ';
    }
    if (VERSION_PATTERNS.some(({ re }) => re.test(inner))) {
      return ' ';
    }
    return ` ${inner} `;
  });
  text = text.replace(/\[([^\]]*)\]/g, (match, inner) => {
    if (/\b(?:remaster(?:ed)?|radio\s*edit|single\s*version|album\s*version|explicit|clean|official\s*(?:audio|video|music\s*video|lyric\s*video|visualizer)|lyrics?|hd|4k|audio)\b/i.test(inner)) {
      return ' ';
    }
    if (VERSION_PATTERNS.some(({ re }) => re.test(inner))) {
      return ' ';
    }
    return ` ${inner} `;
  });
  // Strip trailing hyphenated noise like "- Remastered 2009" or "- Live"
  text = text.replace(/\s+-\s+(?:\d{4}\s+)?(?:remaster(?:ed)?|radio\s*edit|single\s*version|album\s*version|explicit|clean|official\s*(?:audio|video)|live|remix|acoustic|instrumental|karaoke|cover|sped[\s_-]*up|slowed|tribute).*$/i, ' ');
  text = text.replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return text;
}

export function normalizeArtistList(artists) {
  const parts = Array.isArray(artists)
    ? artists.map((part) => String(part || ''))
    : String(artists || '').split(/[,&;]/);
  return parts
    .map((p) => p.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

export function areArtistsCompatible(a, b) {
  const listA = normalizeArtistList(a);
  const listB = normalizeArtistList(b);
  if (listA.length === 0 || listB.length === 0) return false;
  const setA = new Set(listA);
  for (const artist of listB) {
    if (setA.has(artist)) return true;
  }
  const joinedA = listA.join(' ');
  const joinedB = listB.join(' ');
  if (joinedA === joinedB) return true;
  if (joinedA.length >= 4 && joinedB.includes(joinedA)) return true;
  if (joinedB.length >= 4 && joinedA.includes(joinedB)) return true;
  return false;
}

export function getTrackDurationSeconds(track) {
  if (!track || typeof track !== 'object') return null;
  const sec = Number(track.duration_seconds);
  if (Number.isFinite(sec) && sec > 0) return sec;
  const ms = Number(track.duration_ms);
  if (Number.isFinite(ms) && ms > 0) return ms / 1000;
  return null;
}

export function getNormalizedMasterTrackId(track) {
  const num = Number(track?.master_track_id);
  return Number.isInteger(num) && num > 0 ? num : null;
}

export function getProviderExternalPair(track) {
  const provider = typeof track?.provider === 'string' ? track.provider.trim().toLowerCase() : '';
  const externalId = track?.external_id != null ? String(track.external_id).trim() : '';
  if (!provider || !externalId) return null;
  return { provider, externalId };
}

export function areTracksAliases(trackA, trackB) {
  if (!trackA || !trackB) return false;

  // 1. Same master_track_id
  const mtA = getNormalizedMasterTrackId(trackA);
  const mtB = getNormalizedMasterTrackId(trackB);
  if (mtA !== null && mtB !== null && mtA === mtB) {
    return true;
  }

  // 2. Same (provider, external_id)
  const peA = getProviderExternalPair(trackA);
  const peB = getProviderExternalPair(trackB);
  if (peA && peB && peA.provider === peB.provider && peA.externalId === peB.externalId) {
    return true;
  }

  // 3. Same normalized ISRC
  const isrcA = normalizeIsrc(trackA.isrc);
  const isrcB = normalizeIsrc(trackB.isrc);
  if (isrcA && isrcB && isrcA === isrcB) {
    return true;
  }

  // 4. Compatible normalized title + credited artist + duration (8s tolerance)
  //    STRICTLY preserving distinct version tags!
  const tagsA = extractVersionTags(trackA.title);
  const tagsB = extractVersionTags(trackB.title);
  if (tagsA.join('|') !== tagsB.join('|')) {
    return false;
  }

  const baseA = normalizeBaseTitle(trackA.title);
  const baseB = normalizeBaseTitle(trackB.title);
  if (!baseA || !baseB || baseA !== baseB) {
    return false;
  }

  const artistsA = trackA.artists ?? trackA.artist_name ?? '';
  const artistsB = trackB.artists ?? trackB.artist_name ?? '';
  if (!areArtistsCompatible(artistsA, artistsB)) {
    return false;
  }

  const durA = getTrackDurationSeconds(trackA);
  const durB = getTrackDurationSeconds(trackB);
  if (durA !== null && durB !== null && Math.abs(durA - durB) > DURATION_TOLERANCE_SECONDS) {
    return false;
  }

  return true;
}

export function getSuggestionTrackKey(track) {
  if (!track || typeof track !== 'object') return '';
  const mt = getNormalizedMasterTrackId(track);
  if (mt !== null) return `mt:${mt}`;
  const pe = getProviderExternalPair(track);
  if (pe) return `live:${pe.provider}:${pe.externalId}`;
  const isrc = normalizeIsrc(track.isrc);
  if (isrc) return `isrc:${isrc}`;
  const base = normalizeBaseTitle(track.title);
  const tags = extractVersionTags(track.title).join(',');
  const artist = normalizeArtistList(track.artists ?? track.artist_name ?? '')[0] || '';
  if (!base) return '';
  return `meta:${base}|${tags}|${artist}`;
}

export function buildExcludeDescriptor(track) {
  if (!track || typeof track !== 'object') return null;
  const descriptor = {};
  const mt = getNormalizedMasterTrackId(track);
  if (mt !== null) descriptor.master_track_id = mt;
  const rawProvider = typeof track.provider === 'string' ? track.provider.trim() : '';
  const rawExternalId = track.external_id != null ? String(track.external_id).trim() : '';
  if (rawProvider && rawExternalId && VALID_PROVIDERS.has(rawProvider)) {
    descriptor.provider = rawProvider;
    descriptor.external_id = rawExternalId;
  }
  const isrc = normalizeIsrc(track.isrc);
  if (isrc) descriptor.isrc = isrc;
  if (typeof track.title === 'string' && track.title.trim()) {
    descriptor.title = track.title.trim().slice(0, 200);
  }
  if (Array.isArray(track.artists) && track.artists.length > 0) {
    descriptor.artists = track.artists.map((a) => String(a).trim()).filter(Boolean).slice(0, 6);
  } else if (typeof track.artists === 'string' && track.artists.trim()) {
    descriptor.artists = track.artists.trim().slice(0, 200);
  } else if (typeof track.artist_name === 'string' && track.artist_name.trim()) {
    descriptor.artists = track.artist_name.trim().slice(0, 200);
  }
  const durMs = Number(track.duration_ms);
  const durSec = Number(track.duration_seconds);
  if (Number.isFinite(durMs) && durMs > 0) {
    descriptor.duration_ms = Math.round(durMs);
  } else if (Number.isFinite(durSec) && durSec > 0) {
    descriptor.duration_seconds = Math.round(durSec);
  }
  return Object.keys(descriptor).length > 0 ? descriptor : null;
}

export function buildExcludeDescriptors(tracks = [], max = 100) {
  const safeMax = Math.min(Math.max(Number(max) || 100, 1), 100);
  const out = [];
  const seen = new Set();
  for (const item of tracks || []) {
    const track = item?.track || item;
    if (!track || typeof track !== 'object') continue;
    const key = getSuggestionTrackKey(track);
    if (key && seen.has(key)) continue;
    const descriptor = buildExcludeDescriptor(track);
    if (!descriptor) continue;
    if (key) seen.add(key);
    out.push(descriptor);
    if (out.length >= safeMax) break;
  }
  return out;
}

export function buildSuggestionSeed(track, extra = {}) {
  const seed = {};
  if (track && typeof track === 'object') {
    const mt = getNormalizedMasterTrackId(track);
    if (mt !== null) seed.master_track_id = mt;
    const rawProvider = typeof track.provider === 'string' ? track.provider.trim() : '';
    const rawExternalId = track.external_id != null ? String(track.external_id).trim() : '';
    if (rawProvider && VALID_PROVIDERS.has(rawProvider)) {
      seed.provider = rawProvider;
      if (rawExternalId) {
        seed.external_id = rawExternalId;
      }
    }
    if (typeof track.title === 'string' && track.title.trim()) {
      seed.title = track.title.trim().slice(0, 200);
    }
    if (Array.isArray(track.artists) && track.artists.length > 0) {
      seed.artists = track.artists.map((a) => String(a).trim()).filter(Boolean).slice(0, 6);
      seed.artist_name = seed.artists[0];
    } else if (typeof track.artists === 'string' && track.artists.trim()) {
      seed.artists = track.artists.trim().slice(0, 200);
      seed.artist_name = seed.artists.split(',')[0].trim();
    }
    if (typeof track.genre_name === 'string' && track.genre_name.trim()) {
      seed.genre_name = track.genre_name.trim().slice(0, 100);
    }
    const durMs = Number(track.duration_ms);
    const durSec = Number(track.duration_seconds);
    if (Number.isFinite(durMs) && durMs > 0) {
      seed.duration_ms = Math.round(durMs);
    } else if (Number.isFinite(durSec) && durSec > 0) {
      seed.duration_seconds = Math.round(durSec);
    }
    const isrc = normalizeIsrc(track.isrc);
    if (isrc) seed.isrc = isrc;
  }
  if (extra && typeof extra === 'object') {
    if (extra.artist_name && typeof extra.artist_name === 'string') {
      seed.artist_name = extra.artist_name.trim().slice(0, 200);
    }
    const extraProvider = typeof extra.provider === 'string' ? extra.provider.trim() : '';
    const extraExternalId = extra.external_id != null ? String(extra.external_id).trim() : '';
    if (extraProvider && VALID_PROVIDERS.has(extraProvider) && !seed.provider) {
      seed.provider = extraProvider;
      if (extraExternalId) {
        seed.external_id = extraExternalId;
      }
    } else if (extraExternalId && seed.provider && !seed.external_id) {
      seed.external_id = extraExternalId;
    }
    if (extra.genre_name && typeof extra.genre_name === 'string' && !seed.genre_name) {
      seed.genre_name = extra.genre_name.trim().slice(0, 100);
    }
  }
  return Object.keys(seed).length > 0 ? seed : undefined;
}

export function normalizeSuggestionItem(entry) {
  if (!entry || !entry.track) return null;
  const raw = entry.track;
  const isLive = raw._kind === 'live' || (raw.master_track_id == null && Boolean(raw.provider && raw.external_id));
  const origin = typeof entry.origin === 'string' && entry.origin ? entry.origin : null;
  const relation = typeof entry.relation === 'string' && entry.relation ? entry.relation : null;
  const isFamiliarFallback =
    entry.is_familiar_fallback === true ||
    origin === 'familiar_fallback' ||
    relation === 'familiar_fallback';
  const track = {
    ...raw,
    _kind: isLive ? 'live' : 'local',
    artists: Array.isArray(raw.artists) ? raw.artists.join(', ') : (raw.artists || ''),
    ...(entry.context_grant ? { context_grant: entry.context_grant } : {}),
  };
  return {
    track,
    reasons: Array.isArray(entry.reasons) ? entry.reasons : [],
    is_discovery: entry.is_discovery === true,
    origin,
    relation,
    is_familiar_fallback: isFamiliarFallback,
    ...(entry.context_grant ? { context_grant: entry.context_grant } : {}),
  };
}

export function buildRecentBatchScopeKey(viewerScope = 'guest', surface = 'home', contextKey = '') {
  const viewer = String(viewerScope || 'guest').trim() || 'guest';
  const surf = String(surface || 'home').trim() || 'home';
  const ctx = String(contextKey || '').trim();
  return `${viewer}::${surf}::${ctx}`;
}

export function createRecentBatchRing({ maxEntriesPerScope = 48, maxScopes = 24 } = {}) {
  const safeMaxEntries = Math.max(1, Math.min(Number(maxEntriesPerScope) || 48, 200));
  const safeMaxScopes = Math.max(1, Math.min(Number(maxScopes) || 24, 100));
  const scopes = new Map();

  function touchScope(scopeKey, entries) {
    if (scopes.has(scopeKey)) {
      scopes.delete(scopeKey);
    }
    scopes.set(scopeKey, entries);
    while (scopes.size > safeMaxScopes) {
      const oldestKey = scopes.keys().next().value;
      scopes.delete(oldestKey);
    }
  }

  return {
    record(scopeKey, items = []) {
      const key = String(scopeKey || '').trim();
      if (!key) return [];
      const current = scopes.get(key) ? [...scopes.get(key)] : [];
      for (const item of Array.isArray(items) ? items : []) {
        const track = item?.track || item;
        if (!track || typeof track !== 'object') continue;
        // Move/dedupe aliases to the front (most recent)
        const existingIdx = current.findIndex((prev) => areTracksAliases(prev, track));
        if (existingIdx >= 0) {
          current.splice(existingIdx, 1);
        }
        const descriptor = buildExcludeDescriptor(track);
        if (!descriptor) continue;
        current.unshift(descriptor);
      }
      const trimmed = current.slice(0, safeMaxEntries);
      touchScope(key, trimmed);
      return trimmed.map((entry) => ({ ...entry }));
    },
    getTracks(scopeKey) {
      const key = String(scopeKey || '').trim();
      if (!key || !scopes.has(key)) return [];
      return scopes.get(key).map((entry) => ({ ...entry }));
    },
    clearScope(scopeKey) {
      const key = String(scopeKey || '').trim();
      if (!key) return;
      scopes.delete(key);
    },
    clearViewer(viewerScope) {
      const viewer = String(viewerScope || 'guest').trim() || 'guest';
      const prefix = `${viewer}::`;
      for (const key of Array.from(scopes.keys())) {
        if (key === viewer || key.startsWith(prefix)) {
          scopes.delete(key);
        }
      }
    },
    clearAll() {
      scopes.clear();
    },
  };
}

export function mergePrioritizedExcludes({
  seedTracks = [],
  queueTracks = [],
  viewTracks = [],
  recentTracks = [],
  max = 100,
} = {}) {
  const safeMax = Math.min(Math.max(Number(max) || 100, 1), 100);
  const out = [];
  const acceptedTracks = [];
  const buckets = [seedTracks, queueTracks, viewTracks, recentTracks];

  for (const bucket of buckets) {
    if (!Array.isArray(bucket)) continue;
    for (const item of bucket) {
      const track = item?.track || item;
      if (!track || typeof track !== 'object') continue;
      if (acceptedTracks.some((existing) => areTracksAliases(existing, track))) {
        continue;
      }
      const descriptor = buildExcludeDescriptor(track);
      if (!descriptor) continue;
      acceptedTracks.push(track);
      out.push(descriptor);
      if (out.length >= safeMax) return out;
    }
  }
  return out;
}

export function diffAliasUniqueSuggestions(nextItems = [], previousItems = []) {
  const priorTracks = (Array.isArray(previousItems) ? previousItems : [])
    .map((item) => item?.track || item)
    .filter(Boolean);
  const newItems = [];
  const seenTracks = [...priorTracks];

  for (const item of Array.isArray(nextItems) ? nextItems : []) {
    const track = item?.track || item;
    if (!track || typeof track !== 'object') continue;
    if (seenTracks.some((existing) => areTracksAliases(existing, track))) {
      continue;
    }
    seenTracks.push(track);
    newItems.push(item);
  }
  return {
    newItems,
    newCount: newItems.length,
    hasNewItems: newItems.length > 0,
  };
}

export function classifySuggestionMix(items = [], seedArtistName = '') {
  const valid = (Array.isArray(items) ? items : []).filter((item) => item && (item.track || item.title));
  if (valid.length === 0) {
    return {
      mode: 'empty',
      similarCount: 0,
      sameArtistCount: 0,
      familiarFallbackCount: 0,
    };
  }

  let similarCount = 0;
  let sameArtistCount = 0;
  let familiarFallbackCount = 0;
  const trimmedSeedArtist = typeof seedArtistName === 'string' ? seedArtistName.trim() : '';

  for (const item of valid) {
    const track = item?.track || item;
    const origin = typeof item?.origin === 'string' ? item.origin : '';
    const relation = typeof item?.relation === 'string' ? item.relation : '';
    const isFallback =
      item?.is_familiar_fallback === true ||
      origin === 'familiar_fallback' ||
      relation === 'familiar_fallback';

    if (isFallback) {
      familiarFallbackCount += 1;
      continue;
    }

    if (
      relation === 'same_artist' ||
      origin === 'external_artist_catalog' ||
      origin === 'catalog_artist'
    ) {
      sameArtistCount += 1;
      continue;
    }

    if (
      relation === 'similar_artist' ||
      origin === 'external_similar' ||
      origin === 'catalog_similar' ||
      relation === 'similar_track' ||
      relation === 'co_occurrence' ||
      relation === 'genre_match' ||
      relation === 'profile_match'
    ) {
      similarCount += 1;
      continue;
    }

    if (trimmedSeedArtist) {
      const artists = track?.artists ?? track?.artist_name ?? '';
      if (areArtistsCompatible(artists, trimmedSeedArtist)) {
        sameArtistCount += 1;
      } else {
        similarCount += 1;
      }
    } else {
      similarCount += 1;
    }
  }

  let mode = 'similar';
  if (familiarFallbackCount === valid.length) {
    mode = 'familiar_fallback';
  } else if (sameArtistCount > 0 && similarCount === 0) {
    mode = 'same_artist';
  } else if (similarCount > 0 && sameArtistCount > 0) {
    mode = 'mixed';
  } else if (similarCount === 0 && sameArtistCount === 0 && familiarFallbackCount > 0) {
    mode = 'familiar_fallback';
  }

  return {
    mode,
    similarCount,
    sameArtistCount,
    familiarFallbackCount,
  };
}

function normalizeFenceScope(scope) {
  if (!scope || typeof scope !== 'object') {
    return { seedKey: '', mode: '', accountScope: '' };
  }
  return {
    seedKey: scope.seedKey != null ? String(scope.seedKey) : '',
    mode: scope.mode != null ? String(scope.mode) : '',
    accountScope: scope.accountScope != null ? String(scope.accountScope) : '',
  };
}

export function createSuggestionRaceFence() {
  let seq = 0;
  let activeTicket = null;
  return {
    next(contextKey, queueRevision = 0, scope = undefined) {
      seq += 1;
      const normScope = normalizeFenceScope(scope);
      const ticket = {
        seq,
        contextKey: String(contextKey || ''),
        queueRevision: Number(queueRevision) || 0,
        seedKey: normScope.seedKey,
        mode: normScope.mode,
        accountScope: normScope.accountScope,
        hasScope: Boolean(scope && typeof scope === 'object'),
      };
      activeTicket = ticket;
      return ticket;
    },
    isCurrent(ticket, contextKey, queueRevision = 0, scope = undefined) {
      if (!ticket || !activeTicket) return false;
      if (ticket.seq !== activeTicket.seq) return false;
      if (ticket.contextKey !== String(contextKey || '')) return false;
      if (ticket.queueRevision !== (Number(queueRevision) || 0)) return false;
      if (ticket.hasScope || (scope && typeof scope === 'object')) {
        const normScope = normalizeFenceScope(scope);
        if (ticket.seedKey !== normScope.seedKey) return false;
        if (ticket.mode !== normScope.mode) return false;
        if (ticket.accountScope !== normScope.accountScope) return false;
      }
      return true;
    },
    invalidate() {
      seq += 1;
      activeTicket = null;
    },
  };
}
