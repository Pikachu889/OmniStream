const crypto = require('crypto');
const {
  DEFAULT_PLAYBACK_DURATION_TOLERANCE_MS,
  normalizeText,
  tokenOverlapRatio,
  cleanArtistName,
  extractVersionTags,
  hasVersionMismatch,
} = require('./trackMatcher');

const VALID_SURFACES = new Set([
  'home',
  'search',
  'library',
  'playlist',
  'blend',
  'artist',
  'track',
  'queue',
]);

const VALID_PROVIDERS = new Set(['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload']);
const DEFAULT_LIMIT = 12;
const MIN_LIMIT = 1;
const MAX_LIMIT = 24;
const MAX_ROTATION = 9999;
const MAX_PAGE = 50;
const MAX_QUERY_LENGTH = 120;
const MAX_EXCLUDE_ITEMS = 100;
const CLOSE_CANDIDATE_BAND_WIDTH = 4.0;

const VALID_ORIGINS = new Set([
  'external_similar',
  'external_artist_catalog',
  'catalog_similar',
  'catalog_artist',
  'co_occurrence',
  'profile_discovery',
  'familiar_fallback',
]);

const VALID_RELATIONS = new Set([
  'similar_artist',
  'same_artist',
  'similar_track',
  'co_occurrence',
  'genre_match',
  'profile_match',
  'familiar_fallback',
]);

const VALID_PROVIDER_STATUSES = new Set([
  'ok',
  'cached',
  'stale_cache',
  'rate_limited',
  'quota_exceeded',
  'unsupported',
  'auth_error',
  'timeout',
  'unavailable',
  'unconfigured',
  'skipped_budget',
  'skipped_private_seed',
  'skipped_not_needed',
]);

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeIsrc(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return cleaned.length >= 10 ? cleaned : '';
}

function parseOptionalPositiveInt(raw, fieldName) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'boolean' || typeof raw === 'object' || (typeof raw === 'string' && raw.trim() === '')) {
    throw badRequest(`${fieldName} must be a positive integer`);
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    throw badRequest(`${fieldName} must be a positive integer`);
  }
  return num;
}

function parseOptionalString(raw, fieldName, maxLen = 255) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw badRequest(`${fieldName} must be a string`);
  }
  const trimmed = raw.trim();
  if (trimmed.length > maxLen) {
    throw badRequest(`${fieldName} must be at most ${maxLen} characters`);
  }
  return trimmed || null;
}

function parseOptionalArtists(raw, fieldName) {
  if (raw === undefined || raw === null) return [];
  if (typeof raw === 'string') {
    if (raw.length > 500) {
      throw badRequest(`${fieldName} is too long`);
    }
    return raw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20);
  }
  if (Array.isArray(raw)) {
    if (raw.length > 20) {
      throw badRequest(`${fieldName} must contain at most 20 entries`);
    }
    const list = [];
    for (const item of raw) {
      if (typeof item !== 'string') {
        throw badRequest(`${fieldName} entries must be strings`);
      }
      const trimmed = item.trim();
      if (trimmed.length > 200) {
        throw badRequest(`${fieldName} entry is too long`);
      }
      if (trimmed) list.push(trimmed);
    }
    return list;
  }
  throw badRequest(`${fieldName} must be a string or an array of strings`);
}

function parseOptionalDurationMs(obj, prefix) {
  let durationMs = 0;
  if (obj.duration_ms !== undefined && obj.duration_ms !== null) {
    if (
      typeof obj.duration_ms === 'boolean'
      || typeof obj.duration_ms === 'object'
      || (typeof obj.duration_ms === 'string' && obj.duration_ms.trim() === '')
    ) {
      throw badRequest(`${prefix}.duration_ms must be a non-negative number`);
    }
    const num = Number(obj.duration_ms);
    if (!Number.isFinite(num) || num < 0 || num > 86_400_000) {
      throw badRequest(`${prefix}.duration_ms must be a finite non-negative number`);
    }
    durationMs = Math.round(num);
  }
  if (obj.duration_seconds !== undefined && obj.duration_seconds !== null) {
    if (
      typeof obj.duration_seconds === 'boolean'
      || typeof obj.duration_seconds === 'object'
      || (typeof obj.duration_seconds === 'string' && obj.duration_seconds.trim() === '')
    ) {
      throw badRequest(`${prefix}.duration_seconds must be a non-negative number`);
    }
    const num = Number(obj.duration_seconds);
    if (!Number.isFinite(num) || num < 0 || num > 86_400) {
      throw badRequest(`${prefix}.duration_seconds must be a finite non-negative number`);
    }
    if (durationMs <= 0) {
      durationMs = Math.round(num * 1000);
    }
  }
  return durationMs;
}

function parseOptionalProvider(raw, fieldName) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !VALID_PROVIDERS.has(raw.trim())) {
    throw badRequest(`${fieldName} must be one of Spotify, YouTube, SoundCloud, Local_Upload`);
  }
  return raw.trim();
}

function parseOptionalLimit(raw) {
  if (raw === undefined) return DEFAULT_LIMIT;
  if (
    raw === null
    || typeof raw === 'boolean'
    || typeof raw === 'object'
    || (typeof raw === 'string' && raw.trim() === '')
  ) {
    throw badRequest('limit must be a positive finite number');
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw badRequest('limit must be a positive finite number');
  }
  return Math.min(Math.max(Math.floor(parsed), MIN_LIMIT), MAX_LIMIT);
}

function parseOptionalRotation(raw) {
  if (raw === undefined) return 0;
  if (
    raw === null
    || typeof raw === 'boolean'
    || typeof raw === 'object'
    || (typeof raw === 'string' && raw.trim() === '')
  ) {
    throw badRequest(`rotation must be an integer between 0 and ${MAX_ROTATION}`);
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_ROTATION) {
    throw badRequest(`rotation must be an integer between 0 and ${MAX_ROTATION}`);
  }
  return parsed;
}

function parseOptionalPage(raw) {
  if (raw === undefined) return 0;
  if (
    raw === null
    || typeof raw === 'boolean'
    || typeof raw === 'object'
    || (typeof raw === 'string' && raw.trim() === '')
  ) {
    throw badRequest(`page must be an integer between 0 and ${MAX_PAGE}`);
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_PAGE) {
    throw badRequest(`page must be an integer between 0 and ${MAX_PAGE}`);
  }
  return parsed;
}

function parseOptionalBoolean(raw, fieldName, defaultValue = false) {
  if (raw === undefined) return defaultValue;
  if (typeof raw !== 'boolean') {
    throw badRequest(`${fieldName} must be a boolean`);
  }
  return raw;
}

function parseOptionalExclude(raw) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw badRequest('exclude must be an array');
  }
  if (raw.length > MAX_EXCLUDE_ITEMS) {
    throw badRequest(`exclude may contain at most ${MAX_EXCLUDE_ITEMS} entries`);
  }
  return raw.map((entry, idx) => {
    if (!isPlainObject(entry)) {
      throw badRequest(`exclude[${idx}] must be an object`);
    }
    const masterTrackId = parseOptionalPositiveInt(entry.master_track_id, `exclude[${idx}].master_track_id`);
    const provider = parseOptionalProvider(entry.provider, `exclude[${idx}].provider`);
    const externalId = parseOptionalString(entry.external_id, `exclude[${idx}].external_id`, 255);
    const isrc = parseOptionalString(entry.isrc, `exclude[${idx}].isrc`, 40);
    const title = parseOptionalString(entry.title, `exclude[${idx}].title`, 300);
    const artists = parseOptionalArtists(entry.artists, `exclude[${idx}].artists`);
    const durationMs = parseOptionalDurationMs(entry, `exclude[${idx}]`);
    return {
      master_track_id: masterTrackId,
      provider,
      external_id: externalId,
      isrc: normalizeIsrc(isrc) || null,
      title,
      artists,
      duration_ms: durationMs,
    };
  });
}

function validateHomeRefreshRequest(body) {
  if (!isPlainObject(body)) {
    throw badRequest('Request body must be a JSON object');
  }
  return {
    limit: parseOptionalLimit(body.limit),
    rotation: parseOptionalRotation(body.rotation),
    page: parseOptionalPage(body.page),
    exclude: parseOptionalExclude(body.exclude),
  };
}

function validateSuggestionsRequest(body) {
  if (!isPlainObject(body)) {
    throw badRequest('Request body must be a JSON object');
  }

  const rawSurface = typeof body.surface === 'string' ? body.surface.trim() : '';
  if (!VALID_SURFACES.has(rawSurface)) {
    throw badRequest('surface must be one of home, search, library, playlist, blend, artist, track, queue');
  }

  const limit = parseOptionalLimit(body.limit);
  const rotation = parseOptionalRotation(body.rotation);
  const forceRefresh = parseOptionalBoolean(body.forceRefresh, 'forceRefresh', false);
  const page = parseOptionalPage(body.page);

  let query = '';
  if (body.query !== undefined && body.query !== null) {
    if (typeof body.query !== 'string') {
      throw badRequest('query must be a string');
    }
    query = body.query.trim();
    if (query.length > MAX_QUERY_LENGTH) {
      throw badRequest(`query must be at most ${MAX_QUERY_LENGTH} characters`);
    }
  }

  const playlistId = parseOptionalPositiveInt(body.playlist_id, 'playlist_id');
  const exclude = parseOptionalExclude(body.exclude);

  let seed = null;
  if (body.seed !== undefined && body.seed !== null) {
    if (!isPlainObject(body.seed)) {
      throw badRequest('seed must be a plain object');
    }
    const masterTrackId = parseOptionalPositiveInt(body.seed.master_track_id, 'seed.master_track_id');
    const provider = parseOptionalProvider(body.seed.provider, 'seed.provider');
    const externalId = parseOptionalString(body.seed.external_id, 'seed.external_id', 255);
    const artistName = parseOptionalString(body.seed.artist_name, 'seed.artist_name', 200);
    const title = parseOptionalString(body.seed.title, 'seed.title', 300);
    const artists = parseOptionalArtists(body.seed.artists, 'seed.artists');
    const genreName = parseOptionalString(body.seed.genre_name, 'seed.genre_name', 120);
    const isrc = parseOptionalString(body.seed.isrc, 'seed.isrc', 40);
    const durationMs = parseOptionalDurationMs(body.seed, 'seed');

    seed = {
      master_track_id: masterTrackId,
      provider,
      external_id: externalId,
      artist_name: artistName,
      title,
      artists,
      genre_name: genreName,
      isrc: normalizeIsrc(isrc) || null,
      duration_ms: durationMs,
    };
  }

  return {
    surface: rawSurface,
    seed,
    query,
    playlistId,
    exclude,
    limit,
    rotation,
    forceRefresh,
    page,
  };
}

function buildResultMix(items) {
  const list = Array.isArray(items) ? items : [];
  let similar_artist_count = 0;
  let same_artist_count = 0;
  let similar_track_count = 0;
  let external_count = 0;
  let unseen_count = 0;
  let familiar_fallback_count = 0;

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.relation === 'similar_artist') similar_artist_count += 1;
    if (item.relation === 'same_artist') same_artist_count += 1;
    if (item.relation === 'similar_track') similar_track_count += 1;
    if (
      item.track?._kind === 'live'
      || item.origin === 'external_similar'
      || item.origin === 'external_artist_catalog'
    ) {
      external_count += 1;
    }
    if (item.is_familiar_fallback) {
      familiar_fallback_count += 1;
    } else if (item.is_discovery) {
      unseen_count += 1;
    }
  }

  return {
    similar_artist_count,
    same_artist_count,
    similar_track_count,
    external_count,
    unseen_count,
    familiar_fallback_count,
  };
}

function buildContextKey({ surface, seed = null, query = '', playlistId = null }) {
  const parts = [surface];
  if (playlistId != null) {
    parts.push(`pl:${playlistId}`);
  }
  if (seed) {
    if (seed.master_track_id != null) {
      parts.push(`mt:${seed.master_track_id}`);
    } else if (seed.provider && seed.external_id) {
      parts.push(`src:${seed.provider}:${seed.external_id}`);
    } else if (seed.isrc) {
      parts.push(`isrc:${seed.isrc}`);
    }
    if (seed.artist_name) {
      const a = normalizeText(seed.artist_name);
      if (a) parts.push(`a:${a}`);
    } else if (Array.isArray(seed.artists) && seed.artists.length > 0 && !seed.master_track_id && !seed.external_id) {
      const a = normalizeText(seed.artists[0]);
      if (a) parts.push(`a:${a}`);
    }
    if (seed.title && !seed.master_track_id && !seed.external_id) {
      const t = normalizeText(seed.title);
      if (t) parts.push(`t:${t}`);
    }
    if (seed.genre_name) {
      const g = normalizeText(seed.genre_name);
      if (g) parts.push(`g:${g}`);
    }
  }
  if (query) {
    const q = normalizeText(query) || query.toLowerCase();
    parts.push(`q:${q}`);
  }

  const raw = parts.join('|');
  if (raw.length <= 80) return raw;
  const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
  return `${surface}|${digest}`;
}

function splitArtistTokens(rawArtists) {
  if (Array.isArray(rawArtists)) {
    return rawArtists
      .flatMap((entry) => String(entry || '').split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*/i))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (typeof rawArtists === 'string') {
    return rawArtists
      .split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*/i)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function stripFeatFromTitle(title) {
  if (typeof title !== 'string' || !title.trim()) return { title: '', featured: [] };
  const featured = [];
  let cleaned = title.replace(/\(([^)]*)\)|\[([^\]]*)\]/g, (full, p1, p2) => {
    const inner = p1 || p2 || '';
    const m = inner.match(/^(?:feat\.?|ft\.?|featuring)\s+(.+)$/i);
    if (m) {
      featured.push(m[1].trim());
      return ' ';
    }
    return full;
  });
  const inline = cleaned.match(/\s+(?:feat\.?|ft\.?|featuring)\s+(.+)$/i);
  if (inline) {
    featured.push(inline[1].trim());
    cleaned = cleaned.slice(0, inline.index);
  }
  return {
    title: cleaned.trim(),
    featured: featured.flatMap(splitArtistTokens),
  };
}

function splitArtistDashTitle(rawTitle) {
  const text = String(rawTitle || '').trim();
  const match = text.match(/^(.+?)\s+[-–—|]\s+(.+)$/);
  if (!match) return null;
  const left = match[1].trim();
  const right = match[2].trim();
  if (!left || !right) return null;
  return { left, right };
}

function addCanonicalSourceKey(sourceKeys, provider, rawExternalId) {
  if (!provider || !rawExternalId || provider === 'Local_Upload') return;
  const ext = String(rawExternalId).trim();
  if (!ext) return;
  sourceKeys.add(`${provider}:${ext}`);
  if (provider === 'Spotify') {
    const m = ext.match(/(?:spotify:track:|open\.spotify\.com\/track\/)([A-Za-z0-9]{22})/);
    if (m) sourceKeys.add(`Spotify:${m[1]}`);
  } else if (provider === 'YouTube') {
    const m =
      ext.match(/[?&]v=([A-Za-z0-9_-]{11})/)
      || ext.match(/youtu\.be\/([A-Za-z0-9_-]{11})/)
      || ext.match(/youtube\.com\/embed\/([A-Za-z0-9_-]{11})/);
    if (m) sourceKeys.add(`YouTube:${m[1]}`);
  }
}

function normalizeTrackDescriptor(track) {
  if (!track || typeof track !== 'object') {
    return {
      master_track_id: null,
      sourceKeys: new Set(),
      isrc: '',
      title: '',
      normTitle: '',
      splitTitle: null,
      artists: [],
      cleanArtists: [],
      duration_ms: 0,
      versionTags: new Set(),
    };
  }

  const mtId = track.master_track_id != null && Number.isInteger(Number(track.master_track_id)) && Number(track.master_track_id) > 0
    ? Number(track.master_track_id)
    : null;

  const sourceKeys = new Set();
  if (track.provider && track.external_id) {
    addCanonicalSourceKey(sourceKeys, track.provider, track.external_id);
  }
  if (Array.isArray(track.linked_sources)) {
    for (const src of track.linked_sources) {
      if (src?.provider && src?.external_id) {
        addCanonicalSourceKey(sourceKeys, src.provider, src.external_id);
      }
    }
  }
  if (track.sourceKeys instanceof Set) {
    for (const key of track.sourceKeys) sourceKeys.add(key);
  }

  const isrc = normalizeIsrc(track.isrc || track.isrc_code);
  const rawTitle = typeof track.title === 'string' ? track.title.trim() : '';
  const { title: titleNoFeat, featured } = stripFeatFromTitle(rawTitle);
  const normTitle = normalizeText(titleNoFeat);
  const split = splitArtistDashTitle(rawTitle);
  const splitTitle = split
    ? {
        leftArtists: splitArtistTokens(split.left).map(cleanArtistName).filter(Boolean),
        rightNormTitle: normalizeText(stripFeatFromTitle(split.right).title),
        rightRawTitle: split.right,
      }
    : null;

  const rawArtists = Array.isArray(track.artist_list) && track.artist_list.length > 0
    ? track.artist_list
    : (track.artists ?? (track.primary_artist_name ? [track.primary_artist_name] : []));
  const rawArtistList = [...splitArtistTokens(rawArtists), ...featured];
  const cleanArtists = [...new Set(rawArtistList.map(cleanArtistName).filter(Boolean))];

  const durationMs = Number(track.duration_ms) > 0
    ? Number(track.duration_ms)
    : (Number(track.duration_seconds) > 0 ? Number(track.duration_seconds) * 1000 : 0);

  return {
    master_track_id: mtId,
    sourceKeys,
    isrc,
    title: rawTitle,
    normTitle,
    splitTitle,
    artists: rawArtistList,
    cleanArtists,
    duration_ms: durationMs,
    versionTags: extractVersionTags(rawTitle),
  };
}

function artistsAreCompatible(cleanA, cleanB) {
  if (!cleanA.length || !cleanB.length) return false;

  const compactA = cleanA.map((a) => a.replace(/\s+/g, '')).filter((s) => s.length >= 2);
  const compactB = cleanB.map((a) => a.replace(/\s+/g, '')).filter((s) => s.length >= 2);
  if (compactA.length === 1 && compactB.some((c) => c === compactA[0])) return true;
  if (compactB.length === 1 && compactA.some((c) => c === compactB[0])) return true;

  const tokensA = new Set(cleanA.flatMap((a) => a.split(' ')).filter(Boolean));
  const tokensB = new Set(cleanB.flatMap((a) => a.split(' ')).filter(Boolean));
  if (tokensA.size === 0 || tokensB.size === 0) return false;

  let shared = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) shared += 1;
  }
  const unionRatio = shared / Math.max(tokensA.size, tokensB.size);
  if (unionRatio >= 0.65) return true;

  const smallerSize = Math.min(tokensA.size, tokensB.size);
  const largerSize = Math.max(tokensA.size, tokensB.size);
  if (shared === smallerSize && smallerSize / largerSize >= 0.5) return true;

  return false;
}

function titlesAreCompatible(descA, descB) {
  if (!descA.normTitle || !descB.normTitle) return false;
  if (descA.normTitle === descB.normTitle) return true;
  if (tokenOverlapRatio(descA.normTitle, descB.normTitle) >= 0.85) return true;
  return false;
}

function areTracksAliases(rawA, rawB) {
  const a = rawA && rawA.sourceKeys instanceof Set ? rawA : normalizeTrackDescriptor(rawA);
  const b = rawB && rawB.sourceKeys instanceof Set ? rawB : normalizeTrackDescriptor(rawB);

  // Rule 1: Same master_track_id
  if (a.master_track_id != null && b.master_track_id != null && a.master_track_id === b.master_track_id) {
    return true;
  }

  // Rule 2: Same (provider, external_id) including verified linked Platform_Sources
  if (a.sourceKeys.size > 0 && b.sourceKeys.size > 0) {
    for (const key of a.sourceKeys) {
      if (b.sourceKeys.has(key)) return true;
    }
  }

  // Rule 3: Same normalized ISRC
  if (a.isrc && b.isrc && a.isrc === b.isrc) {
    return true;
  }

  // Rule 4: Compatible normalized title + credited artist + duration (<= 8s when both known),
  // strictly preserving distinct versions (live, remix, acoustic, instrumental, karaoke, cover, sped_up, slowed, tribute).
  if (!a.title || !b.title) return false;
  if (hasVersionMismatch(a, b) || hasVersionMismatch(b, a)) {
    return false;
  }

  if (a.duration_ms > 0 && b.duration_ms > 0) {
    if (Math.abs(a.duration_ms - b.duration_ms) > DEFAULT_PLAYBACK_DURATION_TOLERANCE_MS) {
      return false;
    }
  }

  // Direct title + artist match
  if (titlesAreCompatible(a, b) && artistsAreCompatible(a.cleanArtists, b.cleanArtists)) {
    return true;
  }

  // YouTube-style "Artist - Title" split on either side
  if (b.splitTitle && b.splitTitle.rightNormTitle && a.normTitle) {
    const rightMatches =
      a.normTitle === b.splitTitle.rightNormTitle
      || tokenOverlapRatio(a.normTitle, b.splitTitle.rightNormTitle) >= 0.85;
    if (rightMatches) {
      const combinedBArtists = [...new Set([...b.cleanArtists, ...b.splitTitle.leftArtists])];
      if (artistsAreCompatible(a.cleanArtists, combinedBArtists)) return true;
    }
  }
  if (a.splitTitle && a.splitTitle.rightNormTitle && b.normTitle) {
    const rightMatches =
      b.normTitle === a.splitTitle.rightNormTitle
      || tokenOverlapRatio(b.normTitle, a.splitTitle.rightNormTitle) >= 0.85;
    if (rightMatches) {
      const combinedAArtists = [...new Set([...a.cleanArtists, ...a.splitTitle.leftArtists])];
      if (artistsAreCompatible(combinedAArtists, b.cleanArtists)) return true;
    }
  }

  return false;
}

function isAliasedToAny(candidateDesc, exclusionDescs) {
  for (const excluded of exclusionDescs) {
    if (areTracksAliases(candidateDesc, excluded)) return true;
  }
  return false;
}

function rotateCloseCandidates(candidates, contextKey, rotation = 0) {
  if (!Array.isArray(candidates) || candidates.length <= 1 || !rotation) {
    return Array.isArray(candidates) ? [...candidates] : [];
  }

  const bands = [];
  let currentBand = [candidates[0]];
  for (let i = 1; i < candidates.length; i += 1) {
    const cand = candidates[i];
    if (currentBand[0].score - cand.score <= CLOSE_CANDIDATE_BAND_WIDTH) {
      currentBand.push(cand);
    } else {
      bands.push(currentBand);
      currentBand = [cand];
    }
  }
  bands.push(currentBand);

  const rotated = [];
  for (let bIdx = 0; bIdx < bands.length; bIdx += 1) {
    const band = bands[bIdx];
    const m = band.length;
    if (m <= 1) {
      rotated.push(...band);
      continue;
    }
    const shift = rotation % m;
    if (shift === 0) {
      rotated.push(...band);
    } else {
      rotated.push(...band.slice(shift), ...band.slice(0, shift));
    }
  }
  return rotated;
}

function primaryPlatformOf(track) {
  if (track.provider && track.provider !== 'Local_Upload') return track.provider;
  if (Array.isArray(track.available_platforms) && track.available_platforms.length > 0) {
    return track.available_platforms[0];
  }
  return 'local';
}

function primaryArtistKeyOf(track) {
  const raw = track.primary_artist_name
    || (Array.isArray(track.artist_list) ? track.artist_list[0] : '')
    || (Array.isArray(track.artists) ? track.artists[0] : String(track.artists || '').split(',')[0])
    || '';
  return cleanArtistName(raw)
    || normalizeText(raw)
    || `track:${track.master_track_id ?? `${track.provider}:${track.external_id}`}`;
}

function spaceAdjacentByArtist(entries) {
  if (entries.length <= 2) return entries;
  const remaining = [...entries];
  const ordered = [];
  while (remaining.length > 0) {
    const lastArtist = ordered.length > 0 ? primaryArtistKeyOf(ordered[ordered.length - 1].track) : null;
    const nextIdx = remaining.findIndex((e) => primaryArtistKeyOf(e.track) !== lastArtist);
    const pickIdx = nextIdx !== -1 ? nextIdx : 0;
    ordered.push(remaining.splice(pickIdx, 1)[0]);
  }
  return ordered;
}

function selectDiverseSuggestions(candidates, {
  limit = DEFAULT_LIMIT,
  maxPerArtist = 2,
  seedArtistKey = null,
  surface = 'home',
  rotation = 0,
} = {}) {
  const remaining = candidates.map((entry, idx) => ({
    ...entry,
    _rankIndex: idx,
    _aliasDesc: entry._aliasDesc || normalizeTrackDescriptor(entry.track),
    _artistKey: primaryArtistKeyOf(entry.track),
    _platforms: Array.isArray(entry.track.available_platforms) && entry.track.available_platforms.length > 0
      ? entry.track.available_platforms
      : [primaryPlatformOf(entry.track)],
  }));

  const chosen = [];
  const chosenDescs = [];
  const artistCounts = new Map();
  const platformCounts = new Map();

  // Check if multiple providers exist in the candidate pool
  const availablePlatformSet = new Set();
  for (const cand of remaining) {
    for (const p of cand._platforms) {
      if (p && p !== 'Local_Upload') availablePlatformSet.add(p);
    }
  }
  const hasMultiplePlatforms = availablePlatformSet.size > 1;

  while (chosen.length < limit && remaining.length > 0) {
    // Drop any alias-duplicates of already chosen tracks or artist-cap-exceeded items
    let bestIdx = -1;
    let bestEffective = -Infinity;
    let topCandidateScore = null;

    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i];
      if (isAliasedToAny(cand._aliasDesc, chosenDescs)) continue;

      const cap = surface === 'artist' && seedArtistKey && cand._artistKey === seedArtistKey
        ? Math.max(maxPerArtist, 3)
        : maxPerArtist;
      const artistUsed = artistCounts.get(cand._artistKey) || 0;
      if (artistUsed >= cap) continue;

      if (topCandidateScore === null) {
        topCandidateScore = cand.score;
      }

      // Only apply provider-diversity promotion among close candidates (preserve rotation & relevance)
      let bonus = 0;
      const withinCloseBand = Math.abs(topCandidateScore - cand.score) <= 2.5;
      if (hasMultiplePlatforms && withinCloseBand && i < Math.min(remaining.length, limit * 2)) {
        const primaryPlat = cand._platforms[0];
        const platUsed = platformCounts.get(primaryPlat) || 0;
        if (platUsed === 0) {
          bonus += 1.25;
        } else {
          const minUsed = Math.min(...[...availablePlatformSet].map((p) => platformCounts.get(p) || 0));
          if (platUsed === minUsed) bonus += 0.45;
        }
      }

      // When rotation > 0, preserve the rotated close-candidate rank order strictly
      const effective = rotation > 0
        ? -i + (withinCloseBand ? bonus * 0.5 : 0)
        : cand.score + bonus - i * 0.001;

      if (effective > bestEffective) {
        bestEffective = effective;
        bestIdx = i;
      }
      // Once we are far past the close-score window, stop scanning further
      if (rotation === 0 && topCandidateScore - cand.score > 3.5 && bestIdx !== -1) break;
      if (rotation > 0 && i >= 6 && bestIdx !== -1) break;
    }

    if (bestIdx === -1) break;

    const picked = remaining.splice(bestIdx, 1)[0];
    chosen.push(picked);
    chosenDescs.push(picked._aliasDesc);
    artistCounts.set(picked._artistKey, (artistCounts.get(picked._artistKey) || 0) + 1);
    const primaryPlat = picked._platforms[0];
    if (primaryPlat) {
      platformCounts.set(primaryPlat, (platformCounts.get(primaryPlat) || 0) + 1);
    }
  }

  return spaceAdjacentByArtist(chosen);
}

module.exports = {
  VALID_SURFACES,
  VALID_PROVIDERS,
  VALID_ORIGINS,
  VALID_RELATIONS,
  VALID_PROVIDER_STATUSES,
  DEFAULT_LIMIT,
  MIN_LIMIT,
  MAX_LIMIT,
  MAX_ROTATION,
  MAX_PAGE,
  MAX_QUERY_LENGTH,
  MAX_EXCLUDE_ITEMS,
  normalizeIsrc,
  validateSuggestionsRequest,
  validateHomeRefreshRequest,
  buildContextKey,
  buildResultMix,
  splitArtistTokens,
  stripFeatFromTitle,
  normalizeTrackDescriptor,
  areTracksAliases,
  isAliasedToAny,
  rotateCloseCandidates,
  selectDiverseSuggestions,
  primaryArtistKeyOf,
};
