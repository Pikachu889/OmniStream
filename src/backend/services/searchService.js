const db = require('../config/db');
const { getSearchTrie, getSearchCatalogRows } = require('./dsaRegistry');
const {
  normalizeText,
  tokenOverlapRatio,
  extractVersionTags,
  hasVersionMismatch,
} = require('./trackMatcher');

const PROVIDER_TIE_ORDER = {
  Spotify: 1,
  YouTube: 2,
  SoundCloud: 3,
  Local_Upload: 4,
};

const MAX_QUERY_LENGTH = 100;
const MAX_QUERY_TOKENS = 8;
const MAX_CANDIDATE_TOKENS = 24;
const MAX_SCANNED_CANDIDATES = 500;

const LATIN_FOLD_MAP = {
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
};
const LATIN_FOLD_RE = /[øłđßæœ]/g;
const INTRA_WORD_APOSTROPHE_RE = /(?<=[\p{L}\p{N}\p{M}])['’](?=[\p{L}\p{N}\p{M}])/gu;
const STANDALONE_FEAT_RE = /(?<![\p{L}\p{N}\p{M}])(?:feat\.?|ft\.?|featuring)(?![\p{L}\p{N}\p{M}])/gu;
const NON_WORD_UNICODE_RE = /[^\p{L}\p{N}\p{M}]+/gu;
const TRAILING_VERSION_RE = /\s+(?:live|in\s+concert|unplugged|remix|rmx|rework|bootleg|club\s+mix|dub\s+mix|karaoke|instrumental|acoustic|cover|sped\s+up|speed\s+up|nightcore|slowed(?:\s+and\s+reverb|\s+reverb)?|tribute|original\s+mix|radio\s+edit|remastered|remaster|extended\s+mix|demo|version|edit)\s*$/i;
const DASH_SUFFIX_HINT_RE = /\b(?:live|in\s+concert|unplugged|remix|rmx|rework|bootleg|club\s+mix|dub\s+mix|karaoke|instrumental|acoustic|cover|sped[\s-]*up|speed[\s-]*up|nightcore|slowed|tribute|remaster(?:ed)?|radio\s+edit|original\s+mix|extended|bonus\s+track|version|edit|feat\.?|ft\.?|featuring)\b/i;

function escapeSqlLike(value) {
  return String(value || '').replace(/[\\%_]/g, '\\$&');
}

function foldSearchText(value) {
  if (!value || typeof value !== 'string') return '';
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(LATIN_FOLD_RE, (ch) => LATIN_FOLD_MAP[ch] || ch)
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeSearchText(value) {
  const folded = foldSearchText(value);
  if (!folded) return '';
  return folded
    .replace(INTRA_WORD_APOSTROPHE_RE, '')
    .replace(STANDALONE_FEAT_RE, 'feat')
    .replace(NON_WORD_UNICODE_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractCoreSearchTokens(value, maxTokens = MAX_CANDIDATE_TOKENS) {
  const normalized = normalizeSearchText(value);
  if (!normalized) return [];
  const cap = Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0
    ? Math.floor(Number(maxTokens))
    : MAX_CANDIDATE_TOKENS;
  const rawTokens = normalized.split(' ').filter(Boolean);
  if (rawTokens.length === 0) return [];
  const core = rawTokens.filter((token) => token !== 'feat');
  return (core.length > 0 ? core : rawTokens).slice(0, cap);
}

function getTokenMaxDistance(token) {
  const len = String(token || '').length;
  if (len <= 2) return 0;
  if (len <= 5) return 1;
  return 2;
}

function computeBaseTitle(rawTitle) {
  if (!rawTitle || typeof rawTitle !== 'string') return '';
  let text = rawTitle.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').trim();
  const dashMatch = text.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dashMatch && DASH_SUFFIX_HINT_RE.test(dashMatch[2])) {
    text = dashMatch[1].trim();
  }
  const inlineFeat = text.match(/\s+(?:feat\.?|ft\.?|featuring)\s+.+$/i);
  if (inlineFeat) {
    text = text.slice(0, inlineFeat.index).trim();
  }
  let norm = normalizeSearchText(text);
  let prev;
  do {
    prev = norm;
    const stripped = norm.replace(TRAILING_VERSION_RE, '').trim();
    if (stripped) norm = stripped;
  } while (norm !== prev);
  return norm;
}

function normalizeIsrc(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return cleaned.length >= 10 ? cleaned : '';
}

function damerauLevenshtein(a, b, maxDistance = 2) {
  const s = String(a || '');
  const t = String(b || '');
  const m = s.length;
  const n = t.length;
  if (s === t) return 0;
  if (Math.abs(m - n) > maxDistance) return maxDistance + 1;
  if (m === 0) return n <= maxDistance ? n : maxDistance + 1;
  if (n === 0) return m <= maxDistance ? m : maxDistance + 1;

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;

  for (let i = 1; i <= m; i += 1) {
    let rowMin = maxDistance + 1;
    for (let j = 1; j <= n; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDistance) return maxDistance + 1;
  }
  return dp[m][n];
}

function encodeSearchPageToken(cursors = {}) {
  const clean = {};
  for (const [provider, cursor] of Object.entries(cursors)) {
    if (PROVIDER_TIE_ORDER[provider] && typeof cursor === 'string' && cursor.trim()) {
      clean[provider] = cursor.trim();
    }
  }
  if (Object.keys(clean).length === 0) return null;
  return Buffer.from(JSON.stringify({ v: 1, c: clean }), 'utf8').toString('base64url');
}

function decodeSearchPageToken(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 512) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw.trim(), 'base64url').toString('utf8'));
    if (!parsed || parsed.v !== 1 || !parsed.c || typeof parsed.c !== 'object' || Array.isArray(parsed.c)) {
      return null;
    }
    const cursors = {};
    for (const [provider, cursor] of Object.entries(parsed.c)) {
      if (!PROVIDER_TIE_ORDER[provider] || typeof cursor !== 'string' || cursor.length > 200) {
        return null;
      }
      if (cursor.trim()) cursors[provider] = cursor.trim();
    }
    return cursors;
  } catch {
    return null;
  }
}

function artistsToString(artists) {
  if (Array.isArray(artists)) return artists.map((a) => String(a || '').trim()).filter(Boolean).join(', ');
  return String(artists || '').trim();
}

function splitArtistNames(artists) {
  const raw = Array.isArray(artists) ? artists : String(artists || '').split(',');
  return [...new Map(
    raw
      .map((name) => String(name || '').trim())
      .filter(Boolean)
      .map((name) => [foldSearchText(name), name])
  ).values()];
}

function getDurationMs(track) {
  if (Number(track?.duration_ms) > 0) return Number(track.duration_ms);
  if (Number(track?.duration_seconds) > 0) return Number(track.duration_seconds) * 1000;
  return 0;
}

function areIsrcCompatible(a, b) {
  const isrcA = normalizeIsrc(a?.isrc || a?.isrc_code);
  const isrcB = normalizeIsrc(b?.isrc || b?.isrc_code);
  if (!isrcA || !isrcB || isrcA !== isrcB) return false;
  if (hasVersionMismatch(a, b)) return false;

  const titleA = normalizeText(a?.title);
  const titleB = normalizeText(b?.title);
  if (!titleA || !titleB) return false;
  if (titleA !== titleB && tokenOverlapRatio(titleA, titleB) < 0.6) return false;

  const durA = getDurationMs(a);
  const durB = getDurationMs(b);
  if (durA > 0 && durB > 0 && Math.abs(durA - durB) > 8000) return false;
  return true;
}

function providerRank(provider) {
  return PROVIDER_TIE_ORDER[provider] || 99;
}

function matchTokenList(queryTokens, candidateTokens, candidateTags = null) {
  if (!queryTokens.length || !candidateTokens.length) {
    return { matched: false, distance: Infinity, allExact: false, usedFuzzy: false };
  }
  const totalBudget = Math.min(3, queryTokens.length + 1);
  let totalDistance = 0;
  let allExact = true;
  let usedFuzzy = false;

  for (const qToken of queryTokens) {
    const maxDist = getTokenMaxDistance(qToken);
    let bestDist = Infinity;
    let bestIsExact = false;
    let bestIsPrefix = false;

    for (const cToken of candidateTokens) {
      if (cToken === qToken) {
        bestDist = 0;
        bestIsExact = true;
        bestIsPrefix = false;
        break;
      }
      if (cToken.startsWith(qToken)) {
        if (bestDist > 0 || (!bestIsExact && !bestIsPrefix)) {
          bestDist = 0;
          bestIsPrefix = true;
        }
        continue;
      }
      if (maxDist > 0 && bestDist > 0) {
        const d = damerauLevenshtein(qToken, cToken, maxDist);
        if (d <= maxDist && d < bestDist) {
          bestDist = d;
        }
      }
    }

    if (bestDist > maxDist && candidateTags && candidateTags.size > 0) {
      const qTokenTags = extractVersionTags(qToken);
      if (qTokenTags.size > 0 && [...qTokenTags].every((tag) => candidateTags.has(tag))) {
        bestDist = 0;
        bestIsPrefix = true;
      }
    }

    if (bestDist > maxDist) {
      return { matched: false, distance: Infinity, allExact: false, usedFuzzy: false };
    }

    if (!bestIsExact) allExact = false;
    if (bestDist > 0) {
      usedFuzzy = true;
      totalDistance += bestDist;
      if (totalDistance > totalBudget) {
        return { matched: false, distance: Infinity, allExact: false, usedFuzzy: false };
      }
    }
  }

  return {
    matched: true,
    distance: totalDistance,
    allExact,
    usedFuzzy,
  };
}

function scoreLocalTrackMatch(query, track) {
  const rawQuery = typeof query === 'string' ? query.trim() : '';
  if (!rawQuery || rawQuery.length > MAX_QUERY_LENGTH) {
    return { matched: false, tier: 99, distance: Infinity, exactRaw: false, versionMatch: false };
  }

  const foldedQuery = foldSearchText(rawQuery);
  const normQuery = normalizeSearchText(rawQuery);
  const queryCoreTokens = extractCoreSearchTokens(rawQuery, MAX_QUERY_TOKENS);
  if (!foldedQuery || !normQuery || queryCoreTokens.length === 0) {
    return { matched: false, tier: 99, distance: Infinity, exactRaw: false, versionMatch: false };
  }

  const queryCoreJoined = queryCoreTokens.join(' ');
  const queryTags = extractVersionTags(rawQuery);
  const queryHasVersion = queryTags.size > 0;

  const rawTitle = String(track?.title || '').trim();
  const foldedTitle = foldSearchText(rawTitle);
  const normTitle = normalizeSearchText(rawTitle);
  const titleCoreTokens = extractCoreSearchTokens(rawTitle, MAX_CANDIDATE_TOKENS);
  const titleCoreJoined = titleCoreTokens.join(' ');
  const baseTitle = computeBaseTitle(rawTitle);
  const baseCoreTokens = extractCoreSearchTokens(baseTitle, MAX_CANDIDATE_TOKENS);
  const baseCoreJoined = baseCoreTokens.join(' ');

  const trackTags = extractVersionTags(rawTitle);
  const trackHasVersion = trackTags.size > 0;

  const exactRaw = Boolean(foldedTitle && foldedTitle === foldedQuery);
  const allQueryTagsMatched = queryHasVersion
    ? [...queryTags].every((tag) => trackTags.has(tag))
    : false;
  const exactTagSetMatch = allQueryTagsMatched && trackTags.size === queryTags.size;

  const rawArtists = artistsToString(track?.artists);
  const normArtists = normalizeSearchText(rawArtists);
  const artistCoreTokens = extractCoreSearchTokens(rawArtists, MAX_CANDIDATE_TOKENS);

  const rawAlbum = String(track?.album_title || '').trim();
  const normAlbum = normalizeSearchText(rawAlbum);
  const albumCoreTokens = extractCoreSearchTokens(rawAlbum, MAX_CANDIDATE_TOKENS);

  const rawFilename = String(track?.original_filename || '').trim();
  const normFilename = normalizeSearchText(rawFilename);
  const filenameCoreTokens = extractCoreSearchTokens(rawFilename, MAX_CANDIDATE_TOKENS);

  const combinedTokens = [
    ...titleCoreTokens,
    ...artistCoreTokens,
    ...albumCoreTokens,
    ...filenameCoreTokens,
  ].slice(0, MAX_CANDIDATE_TOKENS);

  const wholePhraseMaxDist = normQuery.length < 4
    ? 0
    : (normQuery.length >= 6 || queryCoreTokens.length >= 2 ? 2 : 1);

  function checkWholePhrase(candidateNorm) {
    if (!candidateNorm || wholePhraseMaxDist <= 0) return Infinity;
    const d = damerauLevenshtein(normQuery, candidateNorm, wholePhraseMaxDist);
    return d <= wholePhraseMaxDist ? d : Infinity;
  }

  const titleTokenMatch = matchTokenList(queryCoreTokens, titleCoreTokens, trackTags);
  const artistTokenMatch = matchTokenList(queryCoreTokens, artistCoreTokens);
  const albumTokenMatch = matchTokenList(queryCoreTokens, albumCoreTokens);
  const combinedTokenMatch = matchTokenList(queryCoreTokens, combinedTokens, trackTags);

  const titleExactNorm = Boolean(
    normTitle && (normTitle === normQuery || (titleCoreJoined && titleCoreJoined === queryCoreJoined))
  );
  const titleBaseExact = Boolean(
    baseTitle && (baseTitle === normQuery || (baseCoreJoined && baseCoreJoined === queryCoreJoined))
  );
  const titlePrefix = Boolean(
    (foldedTitle && foldedTitle.startsWith(foldedQuery)) ||
    (normTitle && normTitle.startsWith(normQuery)) ||
    (titleCoreJoined && titleCoreJoined.startsWith(queryCoreJoined))
  );

  // Explicit version query (e.g., "Midnight Remix", "Midnight (Acoustic)", "Midnight Live")
  if (queryHasVersion) {
    if (allQueryTagsMatched) {
      if (exactRaw && exactTagSetMatch) {
        return { matched: true, tier: 0, distance: 0, exactRaw: true, versionMatch: true };
      }
      if (titleExactNorm && exactTagSetMatch) {
        return { matched: true, tier: 1, distance: 0, exactRaw, versionMatch: true };
      }
      if ((titlePrefix || (titleTokenMatch.matched && !titleTokenMatch.usedFuzzy)) && exactTagSetMatch) {
        return { matched: true, tier: 2, distance: 0, exactRaw, versionMatch: true };
      }
      if (exactRaw || titleExactNorm || titlePrefix || (titleTokenMatch.matched && !titleTokenMatch.usedFuzzy)) {
        return { matched: true, tier: 3, distance: 0, exactRaw, versionMatch: true };
      }
      if (combinedTokenMatch.matched && !combinedTokenMatch.usedFuzzy) {
        return { matched: true, tier: exactTagSetMatch ? 4 : 5, distance: 0, exactRaw, versionMatch: true };
      }
      const titleTypoDist = Math.min(
        titleTokenMatch.matched ? titleTokenMatch.distance : Infinity,
        checkWholePhrase(normTitle)
      );
      if (Number.isFinite(titleTypoDist)) {
        return {
          matched: true,
          tier: exactTagSetMatch ? 6 : 7,
          distance: titleTypoDist,
          exactRaw: false,
          versionMatch: true,
        };
      }
      if (combinedTokenMatch.matched) {
        return {
          matched: true,
          tier: exactTagSetMatch ? 8 : 9,
          distance: combinedTokenMatch.distance,
          exactRaw: false,
          versionMatch: true,
        };
      }
    }

    if (combinedTokenMatch.matched && !combinedTokenMatch.usedFuzzy) {
      return {
        matched: true,
        tier: trackHasVersion ? 15 : 14,
        distance: 0,
        exactRaw,
        versionMatch: false,
      };
    }
    const fallbackTitleDist = Math.min(
      titleTokenMatch.matched ? titleTokenMatch.distance : Infinity,
      checkWholePhrase(normTitle)
    );
    if (Number.isFinite(fallbackTitleDist)) {
      return {
        matched: true,
        tier: trackHasVersion ? 17 : 16,
        distance: fallbackTitleDist,
        exactRaw: false,
        versionMatch: false,
      };
    }
    if (combinedTokenMatch.matched) {
      return {
        matched: true,
        tier: trackHasVersion ? 19 : 18,
        distance: combinedTokenMatch.distance,
        exactRaw: false,
        versionMatch: false,
      };
    }
    return { matched: false, tier: 99, distance: Infinity, exactRaw: false, versionMatch: false };
  }

  // Plain query (no version tag)
  if (exactRaw && !trackHasVersion) {
    return { matched: true, tier: 0, distance: 0, exactRaw: true, versionMatch: true };
  }
  if (titleExactNorm && !trackHasVersion) {
    return { matched: true, tier: 1, distance: 0, exactRaw, versionMatch: true };
  }
  if (titleBaseExact && !trackHasVersion) {
    return { matched: true, tier: 2, distance: 0, exactRaw, versionMatch: true };
  }
  if (trackHasVersion && (exactRaw || titleExactNorm || titleBaseExact)) {
    return { matched: true, tier: 3, distance: 0, exactRaw, versionMatch: false };
  }
  if (titlePrefix) {
    return { matched: true, tier: trackHasVersion ? 5 : 4, distance: 0, exactRaw: false, versionMatch: !trackHasVersion };
  }
  if (
    normArtists &&
    (normArtists === normQuery ||
      normArtists.startsWith(normQuery) ||
      normArtists.includes(normQuery) ||
      (artistTokenMatch.matched && !artistTokenMatch.usedFuzzy))
  ) {
    return { matched: true, tier: trackHasVersion ? 7 : 6, distance: 0, exactRaw: false, versionMatch: !trackHasVersion };
  }
  if (
    normAlbum &&
    (normAlbum === normQuery ||
      normAlbum.startsWith(normQuery) ||
      normAlbum.includes(normQuery) ||
      (albumTokenMatch.matched && !albumTokenMatch.usedFuzzy))
  ) {
    return { matched: true, tier: trackHasVersion ? 9 : 8, distance: 0, exactRaw: false, versionMatch: !trackHasVersion };
  }
  if (
    (normTitle && normTitle.includes(normQuery)) ||
    (foldedTitle && foldedTitle.includes(foldedQuery)) ||
    (normFilename && (normFilename.includes(normQuery) || foldSearchText(rawFilename).includes(foldedQuery))) ||
    (titleTokenMatch.matched && !titleTokenMatch.usedFuzzy) ||
    (combinedTokenMatch.matched && !combinedTokenMatch.usedFuzzy)
  ) {
    return { matched: true, tier: trackHasVersion ? 11 : 10, distance: 0, exactRaw: false, versionMatch: !trackHasVersion };
  }
  const titleTypoDist = Math.min(
    titleTokenMatch.matched ? titleTokenMatch.distance : Infinity,
    checkWholePhrase(normTitle),
    checkWholePhrase(baseTitle)
  );
  if (Number.isFinite(titleTypoDist)) {
    return {
      matched: true,
      tier: trackHasVersion ? 13 : 12,
      distance: titleTypoDist,
      exactRaw: false,
      versionMatch: !trackHasVersion,
    };
  }
  const otherTypoDist = Math.min(
    artistTokenMatch.matched ? artistTokenMatch.distance : Infinity,
    albumTokenMatch.matched ? albumTokenMatch.distance : Infinity,
    combinedTokenMatch.matched ? combinedTokenMatch.distance : Infinity,
    checkWholePhrase(normArtists),
    checkWholePhrase(normAlbum),
    checkWholePhrase(normFilename)
  );
  if (Number.isFinite(otherTypoDist)) {
    return {
      matched: true,
      tier: trackHasVersion ? 15 : 14,
      distance: otherTypoDist,
      exactRaw: false,
      versionMatch: !trackHasVersion,
    };
  }

  return { matched: false, tier: 99, distance: Infinity, exactRaw: false, versionMatch: false };
}

function filterAndRankLocalTracks(query, candidates = [], limit) {
  const rawQuery = typeof query === 'string' ? query.trim() : '';
  if (!rawQuery || rawQuery.length > MAX_QUERY_LENGTH) return [];
  if (!Array.isArray(candidates) || candidates.length === 0) return [];

  const bounded = candidates.slice(0, MAX_SCANNED_CANDIDATES);
  const safeLimit = limit === undefined
    ? bounded.length
    : Math.max(0, Math.min(Number(limit) || 0, MAX_SCANNED_CANDIDATES));
  if (safeLimit === 0) return [];

  const matched = [];
  for (const track of bounded) {
    if (!track || typeof track !== 'object') continue;
    const score = scoreLocalTrackMatch(rawQuery, track);
    if (!score.matched) continue;
    matched.push({
      track,
      score,
      isLocalUpload: Boolean(Number(track.is_local_upload)),
      totalPlays: Number(track.total_plays) || 0,
      masterTrackId: Number(track.master_track_id) || 0,
    });
  }

  matched.sort((a, b) => {
    if (a.score.tier !== b.score.tier) return a.score.tier - b.score.tier;
    if (a.score.distance !== b.score.distance) return a.score.distance - b.score.distance;
    if (a.isLocalUpload !== b.isLocalUpload) return b.isLocalUpload ? 1 : -1;
    if (b.totalPlays !== a.totalPlays) return b.totalPlays - a.totalPlays;
    if (a.masterTrackId !== b.masterTrackId) return a.masterTrackId - b.masterTrackId;
    return String(a.track.title || '').localeCompare(String(b.track.title || ''));
  });

  return matched.slice(0, safeLimit).map(({ track, score }) => ({
    ...track,
    distance: score.distance,
  }));
}

function computeMatchTier(query, track) {
  const rawQuery = typeof query === 'string' ? query.trim() : '';
  if (!rawQuery) return 25;
  const scored = scoreLocalTrackMatch(rawQuery, track);
  if (scored.matched) return scored.tier;

  const queryTags = extractVersionTags(rawQuery);
  const trackTags = extractVersionTags(track?.title);
  if (queryTags.size > 0) {
    const queryBase = computeBaseTitle(rawQuery);
    const trackBase = computeBaseTitle(track?.title);
    if (queryBase && trackBase && (trackBase === queryBase || trackBase.startsWith(queryBase))) {
      return trackTags.size === 0 ? 20 : 22;
    }
    return trackTags.size === 0 ? 23 : 24;
  }
  return 25;
}

function sortSourcesStable(sources) {
  return [...sources].sort((a, b) => {
    const rankDiff = providerRank(a.provider) - providerRank(b.provider);
    if (rankDiff !== 0) return rankDiff;
    return String(a.external_id || a.source_id || a.master_track_id || '').localeCompare(
      String(b.external_id || b.source_id || b.master_track_id || '')
    );
  });
}

function getBestProviderForGroup(group) {
  let best = 99;
  for (const s of group.sources) {
    const r = providerRank(s.provider);
    if (r < best) best = r;
  }
  return best;
}

function buildGroupedCatalogResults({
  query = '',
  localResults = [],
  providerResults = [],
  localSourcesByMasterId = new Map(),
}) {
  const groups = [];
  const masterIdToGroup = new Map();
  const providerExtToMasterId = new Map();

  for (const [mtId, srcs] of localSourcesByMasterId.entries()) {
    for (const src of srcs || []) {
      if (src.platform && src.external_track_id) {
        providerExtToMasterId.set(`${src.platform}:${src.external_track_id}`, Number(mtId));
      }
    }
  }

  function addSourceToGroup(group, sourceObj) {
    const dup = group.sources.find(
      (s) =>
        s.provider === sourceObj.provider &&
        String(s.external_id || '') === String(sourceObj.external_id || '')
    );
    if (!dup) {
      group.sources.push(sourceObj);
    } else {
      if (!dup.canonical_url && sourceObj.canonical_url) dup.canonical_url = sourceObj.canonical_url;
      if (!dup.embed_url && sourceObj.embed_url) dup.embed_url = sourceObj.embed_url;
      if (dup.source_id == null && sourceObj.source_id != null) dup.source_id = sourceObj.source_id;
      if (dup.master_track_id == null && sourceObj.master_track_id != null) dup.master_track_id = sourceObj.master_track_id;
      if (sourceObj.playable) dup.playable = true;
    }
  }

  // 1. Seed groups from local results
  for (const item of localResults || []) {
    const mtId = Number(item.master_track_id);
    const knownSources = localSourcesByMasterId.get(mtId) || [];
    const sources = [];
    for (const src of knownSources) {
      sources.push({
        provider: src.platform,
        external_id: src.external_track_id,
        source_id: src.source_id ?? null,
        master_track_id: mtId,
        canonical_url: src.canonical_url || src.stream_uri || null,
        embed_url: src.embed_url || null,
        playable: src.is_available !== false && src.is_available !== 0,
        is_local_upload: src.platform === 'Local_Upload',
        upload_id: src.platform === 'Local_Upload' ? (item.upload_id ?? null) : null,
        source_scope: src.platform === 'Local_Upload' ? 'local_upload' : 'local',
      });
    }
    if (sources.length === 0) {
      const provider = item.is_local_upload ? 'Local_Upload' : 'Local_Upload';
      sources.push({
        provider: item.is_local_upload ? 'Local_Upload' : (item.provider || 'Local_Upload'),
        external_id: item.upload_id != null ? String(item.upload_id) : String(mtId),
        source_id: null,
        master_track_id: mtId,
        canonical_url: item.upload_id != null ? `/api/uploads/${item.upload_id}/stream` : null,
        embed_url: null,
        playable: true,
        is_local_upload: Boolean(item.is_local_upload),
        upload_id: item.upload_id ?? null,
        source_scope: item.source_scope || (item.is_local_upload ? 'local_upload' : 'local'),
      });
    }

    const group = {
      key: `mt:${mtId}`,
      master_track_id: mtId,
      track: {
        ...item,
        master_track_id: mtId,
        artwork_url: item.artwork_url || item.cover_art_url || null,
        cover_art_url: item.cover_art_url || item.artwork_url || null,
        playable: true,
      },
      sources,
    };
    groups.push(group);
    masterIdToGroup.set(mtId, group);
  }

  // 2. Merge or create groups for provider results using narrow conservative dedup
  for (const item of providerResults || []) {
    const provider = item.provider;
    const externalId = String(item.external_id || '');
    const sourceObj = {
      provider,
      external_id: externalId,
      source_id: null,
      master_track_id: item.master_track_id ?? null,
      canonical_url: item.canonical_url || null,
      embed_url: item.embed_url || null,
      playable: item.playable !== false,
      is_local_upload: false,
      upload_id: null,
      source_scope: 'live_provider',
    };

    let targetGroup = null;

    // Rule A: Known same master_track_id
    const knownMtId = item.master_track_id != null
      ? Number(item.master_track_id)
      : providerExtToMasterId.get(`${provider}:${externalId}`) ?? null;
    if (knownMtId != null && masterIdToGroup.has(knownMtId)) {
      targetGroup = masterIdToGroup.get(knownMtId);
    }

    // Rule B: Exact authoritative matching ISRC + matching version tags + compatible title/duration
    if (!targetGroup && normalizeIsrc(item.isrc)) {
      for (const candidateGroup of groups) {
        if (areIsrcCompatible(candidateGroup.track, item)) {
          targetGroup = candidateGroup;
          break;
        }
      }
    }

    if (targetGroup) {
      addSourceToGroup(targetGroup, {
        ...sourceObj,
        master_track_id: targetGroup.master_track_id ?? sourceObj.master_track_id,
      });
      // Enrich missing display metadata on primary track without overriding existing values
      if (!targetGroup.track.artwork_url && item.artwork_url) {
        targetGroup.track.artwork_url = item.artwork_url;
        targetGroup.track.cover_art_url = targetGroup.track.cover_art_url || item.artwork_url;
      }
      if (!targetGroup.track.album_title && item.album_title) {
        targetGroup.track.album_title = item.album_title;
      }
      if (!targetGroup.track.isrc && item.isrc) {
        targetGroup.track.isrc = item.isrc;
      }
      if (item.playable !== false) {
        targetGroup.track.playable = true;
      }
      // If primary was a live provider with lower tie rank than incoming live provider, prefer better provider
      if (
        targetGroup.master_track_id == null &&
        providerRank(provider) < providerRank(targetGroup.track.provider)
      ) {
        targetGroup.track = {
          ...item,
          artwork_url: item.artwork_url || targetGroup.track.artwork_url || null,
          cover_art_url: item.artwork_url || targetGroup.track.cover_art_url || null,
          album_title: item.album_title || targetGroup.track.album_title || null,
          isrc: item.isrc || targetGroup.track.isrc || null,
          playable: targetGroup.track.playable || item.playable !== false,
        };
      }
    } else {
      const key = `${provider}:${externalId}`;
      const group = {
        key,
        master_track_id: knownMtId,
        track: {
          ...item,
          artwork_url: item.artwork_url || item.cover_art_url || null,
          cover_art_url: item.cover_art_url || item.artwork_url || null,
          playable: item.playable !== false,
        },
        sources: [sourceObj],
      };
      groups.push(group);
      if (knownMtId != null) masterIdToGroup.set(knownMtId, group);
    }
  }

  // Finalize and sort groups deterministically
  const finalizedGroups = groups.map((g) => {
    const sortedSources = sortSourcesStable(g.sources);
    return {
      key: g.key,
      track: {
        ...g.track,
        sources: sortedSources,
      },
      sources: sortedSources,
      _tier: computeMatchTier(query, g.track),
      _playable: sortedSources.some((s) => s.playable !== false) ? 0 : 1,
      _providerRank: getBestProviderForGroup({ sources: sortedSources }),
      _id: String(g.track.master_track_id ?? g.track.external_id ?? g.key),
    };
  });

  finalizedGroups.sort((a, b) => {
    if (a._tier !== b._tier) return a._tier - b._tier;
    if (a._playable !== b._playable) return a._playable - b._playable;
    if (a._providerRank !== b._providerRank) return a._providerRank - b._providerRank;
    return a._id.localeCompare(b._id);
  });

  const cleanGroups = finalizedGroups.map(({ key, track, sources }) => ({
    key,
    track,
    sources,
  }));

  // Aggregate artist_results and album_results from grouped results
  const artistMap = new Map();
  const albumMap = new Map();
  const qFold = foldSearchText(query);
  const qNorm = normalizeSearchText(query);

  for (const group of cleanGroups) {
    const track = group.track;
    const providers = [...new Set(group.sources.map((s) => s.provider).filter(Boolean))];
    const artists = splitArtistNames(track.artists);
    const artwork = track.artist_image_url || track.cover_art_url || track.artwork_url || null;

    for (const name of artists) {
      const k = foldSearchText(name);
      if (!k) continue;
      let entry = artistMap.get(k);
      if (!entry) {
        entry = {
          name,
          artwork_url: artwork,
          track_count: 0,
          providers: new Set(),
        };
        artistMap.set(k, entry);
      }
      entry.track_count += 1;
      if (!entry.artwork_url && artwork) entry.artwork_url = artwork;
      for (const p of providers) entry.providers.add(p);
    }

    const albumTitle = typeof track.album_title === 'string' ? track.album_title.trim() : '';
    if (albumTitle) {
      const primaryArtist = artists[0] || '';
      const ak = `${foldSearchText(albumTitle)}|${foldSearchText(primaryArtist)}`;
      let entry = albumMap.get(ak);
      if (!entry) {
        entry = {
          title: albumTitle,
          artist: primaryArtist || null,
          artwork_url: track.cover_art_url || track.artwork_url || null,
          track_count: 0,
          providers: new Set(),
        };
        albumMap.set(ak, entry);
      }
      entry.track_count += 1;
      if (!entry.artwork_url && (track.cover_art_url || track.artwork_url)) {
        entry.artwork_url = track.cover_art_url || track.artwork_url;
      }
      for (const p of providers) entry.providers.add(p);
    }
  }

  function nameRelevance(label) {
    const f = foldSearchText(label);
    const n = normalizeSearchText(label);
    if (!qFold && !qNorm) return 4;
    if (qFold && f === qFold) return 0;
    if (qNorm && n === qNorm) return 1;
    if ((qFold && f.startsWith(qFold)) || (qNorm && n.startsWith(qNorm))) return 2;
    if ((qFold && f.includes(qFold)) || (qNorm && n.includes(qNorm))) return 3;
    return 4;
  }

  const artist_results = [...artistMap.values()]
    .map((e) => ({
      name: e.name,
      artwork_url: e.artwork_url,
      track_count: e.track_count,
      providers: [...e.providers].sort((a, b) => providerRank(a) - providerRank(b)),
    }))
    .sort((a, b) => {
      const rDiff = nameRelevance(a.name) - nameRelevance(b.name);
      if (rDiff !== 0) return rDiff;
      if (b.track_count !== a.track_count) return b.track_count - a.track_count;
      return a.name.localeCompare(b.name);
    })
    .slice(0, 10);

  const album_results = [...albumMap.values()]
    .map((e) => ({
      title: e.title,
      artist: e.artist,
      artwork_url: e.artwork_url,
      track_count: e.track_count,
      providers: [...e.providers].sort((a, b) => providerRank(a) - providerRank(b)),
    }))
    .sort((a, b) => {
      const rDiff = nameRelevance(a.title) - nameRelevance(b.title);
      if (rDiff !== 0) return rDiff;
      if (b.track_count !== a.track_count) return b.track_count - a.track_count;
      return a.title.localeCompare(b.title);
    })
    .slice(0, 10);

  return {
    groups: cleanGroups,
    artist_results,
    album_results,
  };
}

function canSeeMetadata(metadata, userId) {
  const ownerId = metadata?.local_upload_owner_id;
  if (ownerId == null) return true;
  return Boolean(userId) && Number(ownerId) === Number(userId);
}

function stripOwnerMetadata(metadata = {}) {
  const { local_upload_owner_id, ...safe } = metadata;
  return safe;
}

function scoreEntityTextMatch(rawQuery, label, kind) {
  const foldedQuery = foldSearchText(rawQuery);
  const normQuery = normalizeSearchText(rawQuery);
  const queryCoreTokens = extractCoreSearchTokens(rawQuery, MAX_QUERY_TOKENS);
  const foldedLabel = foldSearchText(label);
  const normLabel = normalizeSearchText(label);
  if (!foldedQuery || !normQuery || !foldedLabel || !normLabel) {
    return { matched: false, score: 99, distance: Infinity };
  }

  const offset = kind === 'artist' ? 0.5 : 0.8;
  const labelCoreTokens = extractCoreSearchTokens(label, MAX_CANDIDATE_TOKENS);
  const queryCoreJoined = queryCoreTokens.join(' ');
  const labelCoreJoined = labelCoreTokens.join(' ');

  if (foldedLabel === foldedQuery) {
    return { matched: true, score: offset, distance: 0 };
  }
  if (normLabel === normQuery || (labelCoreJoined && labelCoreJoined === queryCoreJoined)) {
    return { matched: true, score: 1 + offset, distance: 0 };
  }
  if (
    foldedLabel.startsWith(foldedQuery) ||
    normLabel.startsWith(normQuery) ||
    (labelCoreJoined && labelCoreJoined.startsWith(queryCoreJoined))
  ) {
    return { matched: true, score: 4 + offset, distance: 0 };
  }

  const tokenMatch = matchTokenList(queryCoreTokens, labelCoreTokens);
  if (
    foldedLabel.includes(foldedQuery) ||
    normLabel.includes(normQuery) ||
    (tokenMatch.matched && !tokenMatch.usedFuzzy)
  ) {
    return { matched: true, score: 8 + offset, distance: 0 };
  }

  const wholePhraseMaxDist = normQuery.length < 4
    ? 0
    : (normQuery.length >= 6 || queryCoreTokens.length >= 2 ? 2 : 1);
  const phraseDist = wholePhraseMaxDist > 0
    ? damerauLevenshtein(normQuery, normLabel, wholePhraseMaxDist)
    : Infinity;
  const bestDist = Math.min(
    tokenMatch.matched ? tokenMatch.distance : Infinity,
    phraseDist <= wholePhraseMaxDist ? phraseDist : Infinity
  );
  if (Number.isFinite(bestDist)) {
    return { matched: true, score: 12 + offset + bestDist, distance: bestDist };
  }
  return { matched: false, score: 99, distance: Infinity };
}

async function getLocalSearchSuggestions({ query, limit = 8, userId = 0 }) {
  const rawQuery = typeof query === 'string' ? query.trim() : '';
  const safeLimit = Math.min(Math.max(Number(limit) || 8, 1), 20);
  if (!rawQuery) {
    return { query: '', suggestions: [], did_you_mean: null };
  }
  if (rawQuery.length > MAX_QUERY_LENGTH) {
    return { query: rawQuery.slice(0, MAX_QUERY_LENGTH), suggestions: [], did_you_mean: null };
  }

  const foldedQuery = foldSearchText(rawQuery);
  const normQuery = normalizeSearchText(rawQuery);
  if (!foldedQuery || !normQuery) {
    return { query: rawQuery, suggestions: [], did_you_mean: null };
  }

  const trie = await getSearchTrie();
  const catalogRows = (await getSearchCatalogRows()).filter((row) => canSeeMetadata(row, userId));

  // Bounded local SQL fallback for substring/artist/album matches (zero remote provider calls)
  const escaped = escapeSqlLike(rawQuery);
  const likePattern = `%${escaped}%`;
  let dbTracks = [];
  try {
    dbTracks = await db.query(
      `SELECT mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name,
              MAX(al.title) AS album_title,
              COALESCE(MAX(al.cover_art_url), MAX(mt.artwork_url)) AS cover_art_url,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists
       FROM Master_Tracks mt
       INNER JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Albums al ON al.album_id = mt.album_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       WHERE mt.status = 'Active'
         AND NOT EXISTS (
           SELECT 1 FROM Local_Uploads lu
           WHERE lu.master_track_id = mt.master_track_id AND lu.owner_id <> ?
         )
         AND (
           mt.title LIKE ?
           OR al.title LIKE ?
           OR EXISTS (
             SELECT 1
             FROM Track_Artists ta_match
             INNER JOIN Artists a_match ON a_match.artist_id = ta_match.artist_id
             WHERE ta_match.master_track_id = mt.master_track_id
               AND a_match.name LIKE ?
           )
         )
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name
       ORDER BY (mt.title = ?) DESC, mt.total_plays DESC, mt.master_track_id ASC
       LIMIT 30`,
      [userId, likePattern, likePattern, likePattern, rawQuery]
    );
  } catch {
    dbTracks = [];
  }

  // Reserve room for targeted SQL hits, then fill the bounded fuzzy scan from the catalog.
  const trackById = new Map();
  for (const row of dbTracks || []) {
    if (row.master_track_id != null) {
      trackById.set(Number(row.master_track_id), stripOwnerMetadata(row));
    }
  }
  for (const row of catalogRows) {
    if (trackById.size >= MAX_SCANNED_CANDIDATES) break;
    if (row.master_track_id != null && !trackById.has(Number(row.master_track_id))) {
      trackById.set(Number(row.master_track_id), stripOwnerMetadata(row));
    }
  }

  const scoredByKey = new Map();

  function addSuggestion(kind, title, trackObj, score, distance = 0) {
    const dedupKey = `${kind}:${foldSearchText(title)}:${trackObj?.master_track_id ?? ''}`;
    const existing = scoredByKey.get(dedupKey);
    if (existing) {
      if (score < existing._score || (score === existing._score && distance < existing._distance)) {
        existing._score = score;
        existing._distance = distance;
      }
      return;
    }
    scoredByKey.set(dedupKey, {
      kind,
      title,
      query: title,
      track: trackObj || null,
      _score: score,
      _distance: distance,
    });
  }

  // 1. Trie prefix hits (scored consistently through scoreLocalTrackMatch)
  const triePrefixHits = [
    ...trie.searchPrefix(foldedQuery, safeLimit * 3),
    ...(normQuery !== foldedQuery ? trie.searchPrefix(normQuery, safeLimit * 2) : []),
  ];
  for (const hit of triePrefixHits) {
    if (!canSeeMetadata(hit.metadata, userId)) continue;
    const safe = stripOwnerMetadata(hit.metadata);
    const match = scoreLocalTrackMatch(rawQuery, safe);
    if (match.matched) {
      addSuggestion('track', safe.title, safe, match.tier, match.distance);
    }
  }

  // 2. Evaluate all visible tracks, artists, and albums (Unicode/punctuation/feat/version-aware + bounded DL)
  const artistNames = new Map();
  const albumTitles = new Map();
  const didYouMeanCandidates = [];

  for (const track of trackById.values()) {
    const title = String(track.title || '').trim();
    const titleFold = foldSearchText(title);
    if (titleFold) {
      const match = scoreLocalTrackMatch(rawQuery, track);
      if (match.matched) {
        addSuggestion('track', title, track, match.tier, match.distance);
        if (match.distance > 0) {
          didYouMeanCandidates.push({ label: title, dist: match.distance, folded: titleFold });
        }
      }
    }

    for (const artist of splitArtistNames(track.artists)) {
      const af = foldSearchText(artist);
      if (af && !artistNames.has(af)) artistNames.set(af, artist);
    }

    const album = typeof track.album_title === 'string' ? track.album_title.trim() : '';
    const alf = foldSearchText(album);
    if (alf && !albumTitles.has(alf)) albumTitles.set(alf, album);
  }

  for (const [af, artist] of artistNames.entries()) {
    const match = scoreEntityTextMatch(rawQuery, artist, 'artist');
    if (match.matched) {
      addSuggestion('artist', artist, null, match.score, match.distance);
      if (match.distance > 0) {
        didYouMeanCandidates.push({ label: artist, dist: match.distance, folded: af });
      }
    }
  }

  for (const [alf, album] of albumTitles.entries()) {
    const match = scoreEntityTextMatch(rawQuery, album, 'album');
    if (match.matched) {
      addSuggestion('album', album, null, match.score, match.distance);
      if (match.distance > 0) {
        didYouMeanCandidates.push({ label: album, dist: match.distance, folded: alf });
      }
    }
  }

  // 3. Trie fuzzy search fallback (respecting bounded token distance budget)
  const trieFuzzyMaxDist = getTokenMaxDistance(normQuery);
  if (scoredByKey.size < safeLimit && trieFuzzyMaxDist > 0) {
    for (const hit of trie.fuzzySearch(foldedQuery, trieFuzzyMaxDist, safeLimit * 2)) {
      if (!canSeeMetadata(hit.metadata, userId)) continue;
      const safe = stripOwnerMetadata(hit.metadata);
      const match = scoreLocalTrackMatch(rawQuery, safe);
      if (match.matched) {
        addSuggestion('track', safe.title, safe, match.tier, match.distance);
        if (match.distance > 0) {
          didYouMeanCandidates.push({
            label: safe.title,
            dist: match.distance,
            folded: foldSearchText(safe.title),
          });
        }
      }
    }
  }

  const scored = [...scoredByKey.values()];
  scored.sort((a, b) => {
    if (a._score !== b._score) return a._score - b._score;
    if (a._distance !== b._distance) return a._distance - b._distance;
    return a.title.localeCompare(b.title);
  });

  const hasDirectMatch = scored.some((item) => item._distance === 0 && item._score <= 11);
  let did_you_mean = null;
  if (!hasDirectMatch && didYouMeanCandidates.length > 0) {
    didYouMeanCandidates.sort((a, b) => {
      if (a.dist !== b.dist) return a.dist - b.dist;
      if (a.label.length !== b.label.length) return a.label.length - b.label.length;
      return a.label.localeCompare(b.label);
    });
    const best = didYouMeanCandidates.find((c) => c.folded !== foldedQuery);
    if (best) did_you_mean = best.label;
  }

  return {
    query: rawQuery,
    suggestions: scored.slice(0, safeLimit).map(({ kind, title, query: q, track }) => ({
      kind,
      title,
      query: q,
      track,
    })),
    did_you_mean,
  };
}

const ENTITY_PROVIDER_ORDER = {
  Local: 0,
  Spotify: 1,
  YouTube: 2,
  SoundCloud: 3,
};

function normalizeEntityItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const provider = String(raw.provider || '').trim();
  const kind = String(raw.kind || '').trim().toLowerCase();
  const externalId = String(raw.external_id ?? '').trim();
  if (!provider || !kind || !externalId) return null;

  const key = `${provider}:${kind}:${externalId}`;
  const name = String(raw.name || raw.title || '').trim();
  const title = String(raw.title || raw.name || '').trim();
  if (!name && !title) return null;

  const artists = Array.isArray(raw.artists)
    ? raw.artists.map((a) => String(a || '').trim()).filter(Boolean)
    : (raw.artist ? [String(raw.artist).trim()].filter(Boolean) : []);
  const artist = raw.artist != null
    ? (String(raw.artist).trim() || null)
    : (artists[0] || null);
  const canonicalUrl = typeof raw.canonical_url === 'string' && raw.canonical_url.trim()
    ? raw.canonical_url.trim()
    : null;
  const artworkUrl = typeof raw.artwork_url === 'string' && raw.artwork_url.trim()
    ? raw.artwork_url.trim()
    : null;
  const rawCount = raw.track_count;
  const trackCount = rawCount != null && Number.isFinite(Number(rawCount)) && Number(rawCount) >= 0
    ? Math.floor(Number(rawCount))
    : null;

  return {
    key,
    kind,
    name: name || title,
    title: title || name,
    artists,
    artist,
    artwork_url: artworkUrl,
    provider,
    providers: [provider],
    external_id: externalId,
    canonical_url: canonicalUrl,
    track_count: trackCount,
    sources: [
      {
        provider,
        kind,
        external_id: externalId,
        canonical_url: canonicalUrl,
      },
    ],
  };
}

function mergeCatalogEntities({
  query = '',
  localArtists = [],
  localAlbums = [],
  providerArtists = [],
  providerAlbums = [],
  providerChannels = [],
  maxPerKind = 15,
} = {}) {
  const qFold = foldSearchText(query);
  const qNorm = normalizeSearchText(query);

  function entityRelevance(label) {
    const f = foldSearchText(label);
    const n = normalizeSearchText(label);
    if (!qFold && !qNorm) return 4;
    if (qFold && f === qFold) return 0;
    if (qNorm && n === qNorm) return 1;
    if ((qFold && f.startsWith(qFold)) || (qNorm && n.startsWith(qNorm))) return 2;
    if ((qFold && f.includes(qFold)) || (qNorm && n.includes(qNorm))) return 3;
    return 4;
  }

  function dedupeAndSort(items, expectedKind) {
    // Merge/dedupe strictly by authoritative exact (provider, kind, external_id) — never merge homonyms.
    const byKey = new Map();
    for (const raw of items || []) {
      const normalized = normalizeEntityItem({ ...raw, kind: expectedKind });
      if (!normalized) continue;
      const existing = byKey.get(normalized.key);
      if (!existing) {
        byKey.set(normalized.key, normalized);
      } else {
        if (!existing.artwork_url && normalized.artwork_url) existing.artwork_url = normalized.artwork_url;
        if (!existing.canonical_url && normalized.canonical_url) {
          existing.canonical_url = normalized.canonical_url;
          existing.sources[0].canonical_url = normalized.canonical_url;
        }
        if (existing.track_count == null && normalized.track_count != null) {
          existing.track_count = normalized.track_count;
        }
      }
    }

    return [...byKey.values()]
      .sort((a, b) => {
        const relDiff = entityRelevance(a.name) - entityRelevance(b.name);
        if (relDiff !== 0) return relDiff;
        const pDiff = (ENTITY_PROVIDER_ORDER[a.provider] ?? 99) - (ENTITY_PROVIDER_ORDER[b.provider] ?? 99);
        if (pDiff !== 0) return pDiff;
        const countA = a.track_count ?? -1;
        const countB = b.track_count ?? -1;
        if (countB !== countA) return countB - countA;
        const nameDiff = a.name.localeCompare(b.name);
        if (nameDiff !== 0) return nameDiff;
        return a.key.localeCompare(b.key);
      })
      .slice(0, maxPerKind);
  }

  return {
    artist_results: dedupeAndSort([...(localArtists || []), ...(providerArtists || [])], 'artist'),
    album_results: dedupeAndSort([...(localAlbums || []), ...(providerAlbums || [])], 'album'),
    channel_results: dedupeAndSort([...(providerChannels || [])], 'channel'),
  };
}

module.exports = {
  escapeSqlLike,
  foldSearchText,
  normalizeSearchText,
  extractCoreSearchTokens,
  damerauLevenshtein,
  scoreLocalTrackMatch,
  filterAndRankLocalTracks,
  encodeSearchPageToken,
  decodeSearchPageToken,
  buildGroupedCatalogResults,
  mergeCatalogEntities,
  getLocalSearchSuggestions,
};
