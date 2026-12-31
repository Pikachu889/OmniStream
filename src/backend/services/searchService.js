const db = require('../config/db');
const { getSearchTrie, getSearchCatalogRows } = require('./dsaRegistry');
const {
  stripDiacritics,
  normalizeText,
  tokenOverlapRatio,
  hasVersionMismatch,
} = require('./trackMatcher');

const PROVIDER_TIE_ORDER = {
  Spotify: 1,
  YouTube: 2,
  SoundCloud: 3,
  Local_Upload: 4,
};

function escapeSqlLike(value) {
  return String(value || '').replace(/[\\%_]/g, '\\$&');
}

function foldSearchText(value) {
  if (!value || typeof value !== 'string') return '';
  return stripDiacritics(value)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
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

function computeMatchTier(query, track) {
  const q = foldSearchText(query);
  if (!q) return 5;
  const normTitle = foldSearchText(track?.title);
  const cleanTitle = normalizeText(track?.title);
  const cleanQ = normalizeText(query);
  const normArtists = foldSearchText(artistsToString(track?.artists));
  const normAlbum = foldSearchText(track?.album_title);

  if (normTitle === q || (cleanQ && cleanTitle === cleanQ)) return 0;
  if (normTitle.startsWith(q) || (cleanQ && cleanTitle.startsWith(cleanQ))) return 1;
  if (normArtists && (normArtists === q || normArtists.startsWith(q) || normArtists.includes(q))) return 2;
  if (normAlbum && (normAlbum === q || normAlbum.startsWith(q) || normAlbum.includes(q))) return 3;
  if (normTitle.includes(q) || (cleanQ && cleanTitle.includes(cleanQ))) return 4;
  return 5;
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
    if (!qFold) return 3;
    if (f === qFold) return 0;
    if (f.startsWith(qFold)) return 1;
    if (f.includes(qFold)) return 2;
    return 3;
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

async function getLocalSearchSuggestions({ query, limit = 8, userId = 0 }) {
  const rawQuery = typeof query === 'string' ? query.trim() : '';
  const safeLimit = Math.min(Math.max(Number(limit) || 8, 1), 20);
  if (!rawQuery) {
    return { query: '', suggestions: [], did_you_mean: null };
  }

  const foldedQuery = foldSearchText(rawQuery);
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
       ORDER BY mt.total_plays DESC, mt.master_track_id ASC
       LIMIT 30`,
      [userId, likePattern, likePattern, likePattern]
    );
  } catch {
    dbTracks = [];
  }

  // Merge visible catalog candidates (bounded to 500 for fast Damerau-Levenshtein)
  const trackById = new Map();
  for (const row of catalogRows.slice(0, 500)) {
    if (row.master_track_id != null) {
      trackById.set(Number(row.master_track_id), stripOwnerMetadata(row));
    }
  }
  for (const row of dbTracks || []) {
    if (row.master_track_id != null && !trackById.has(Number(row.master_track_id))) {
      trackById.set(Number(row.master_track_id), stripOwnerMetadata(row));
    }
  }

  const scored = [];
  const seenKeys = new Set();

  function addSuggestion(kind, title, trackObj, score, distance = 0) {
    const dedupKey = `${kind}:${foldSearchText(title)}:${trackObj?.master_track_id ?? ''}`;
    if (seenKeys.has(dedupKey)) return;
    seenKeys.add(dedupKey);
    scored.push({
      kind,
      title,
      query: title,
      track: trackObj || null,
      _score: score,
      _distance: distance,
    });
  }

  // 1. Trie prefix hits
  for (const hit of trie.searchPrefix(foldedQuery, safeLimit * 3)) {
    if (!canSeeMetadata(hit.metadata, userId)) continue;
    const safe = stripOwnerMetadata(hit.metadata);
    const titleFold = foldSearchText(safe.title);
    const score = titleFold === foldedQuery ? 0 : titleFold.startsWith(foldedQuery) ? 1 : 2;
    addSuggestion('track', safe.title, safe, score, 0);
  }

  // 2. Evaluate all visible tracks, artists, and albums (accent-folded exact/prefix/contains + Damerau-Levenshtein <= 2)
  const artistNames = new Map();
  const albumTitles = new Map();
  const didYouMeanCandidates = [];

  for (const track of trackById.values()) {
    const title = String(track.title || '').trim();
    const titleFold = foldSearchText(title);
    if (titleFold) {
      if (titleFold === foldedQuery) {
        addSuggestion('track', title, track, 0, 0);
      } else if (titleFold.startsWith(foldedQuery)) {
        addSuggestion('track', title, track, 1, 0);
      } else if (titleFold.includes(foldedQuery)) {
        addSuggestion('track', title, track, 3, 0);
      } else {
        const fullDist = damerauLevenshtein(foldedQuery, titleFold, 2);
        const words = titleFold.split(' ').filter((w) => w.length >= 2);
        let bestWordDist = fullDist;
        for (const w of words) {
          const d = damerauLevenshtein(foldedQuery, w, 2);
          if (d < bestWordDist) bestWordDist = d;
        }
        if (bestWordDist <= 2) {
          addSuggestion('track', title, track, 4 + bestWordDist, bestWordDist);
          didYouMeanCandidates.push({ label: title, dist: bestWordDist, folded: titleFold });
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
    if (af === foldedQuery) {
      addSuggestion('artist', artist, null, 0.5, 0);
    } else if (af.startsWith(foldedQuery)) {
      addSuggestion('artist', artist, null, 1.5, 0);
    } else if (af.includes(foldedQuery)) {
      addSuggestion('artist', artist, null, 3.5, 0);
    } else {
      const fullDist = damerauLevenshtein(foldedQuery, af, 2);
      const words = af.split(' ').filter((w) => w.length >= 2);
      let bestDist = fullDist;
      for (const w of words) {
        const d = damerauLevenshtein(foldedQuery, w, 2);
        if (d < bestDist) bestDist = d;
      }
      if (bestDist <= 2) {
        addSuggestion('artist', artist, null, 4.5 + bestDist, bestDist);
        didYouMeanCandidates.push({ label: artist, dist: bestDist, folded: af });
      }
    }
  }

  for (const [alf, album] of albumTitles.entries()) {
    if (alf === foldedQuery) {
      addSuggestion('album', album, null, 0.8, 0);
    } else if (alf.startsWith(foldedQuery)) {
      addSuggestion('album', album, null, 1.8, 0);
    } else if (alf.includes(foldedQuery)) {
      addSuggestion('album', album, null, 3.8, 0);
    } else {
      const fullDist = damerauLevenshtein(foldedQuery, alf, 2);
      if (fullDist <= 2) {
        addSuggestion('album', album, null, 4.8 + fullDist, fullDist);
        didYouMeanCandidates.push({ label: album, dist: fullDist, folded: alf });
      }
    }
  }

  // 3. Trie fuzzy search fallback (Levenshtein <= 2)
  if (scored.length < safeLimit) {
    for (const hit of trie.fuzzySearch(foldedQuery, 2, safeLimit * 2)) {
      if (!canSeeMetadata(hit.metadata, userId)) continue;
      const safe = stripOwnerMetadata(hit.metadata);
      addSuggestion('track', safe.title, safe, 4 + hit.distance, hit.distance);
      didYouMeanCandidates.push({
        label: safe.title,
        dist: hit.distance,
        folded: foldSearchText(safe.title),
      });
    }
  }

  scored.sort((a, b) => {
    if (a._score !== b._score) return a._score - b._score;
    if (a._distance !== b._distance) return a._distance - b._distance;
    return a.title.localeCompare(b.title);
  });

  const hasDirectMatch = scored.some((item) => item._score <= 2);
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

  function entityRelevance(label) {
    const f = foldSearchText(label);
    if (!qFold) return 3;
    if (f === qFold) return 0;
    if (f.startsWith(qFold)) return 1;
    if (f.includes(qFold)) return 2;
    return 3;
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
  damerauLevenshtein,
  encodeSearchPageToken,
  decodeSearchPageToken,
  buildGroupedCatalogResults,
  mergeCatalogEntities,
  getLocalSearchSuggestions,
};
