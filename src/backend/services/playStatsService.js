const db = require('../config/db');
const { LRUCache } = require('../../dsa');
const spotifyAdapter = require('../providers/spotifyAdapter');
const spotifyPlayCountAdapter = require('../providers/spotifyPlayCountAdapter');
const youtubeAdapter = require('../providers/youtubeAdapter');
const soundcloudAdapter = require('../providers/soundcloudAdapter');

const REPORTED_COUNTS_CACHE_TTL_MS = 5 * 60 * 1000;
const reportedCountsCache = new LRUCache(500);
const VALID_PROVIDERS = new Set(['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload']);
const DECIMAL_STRING_RE = /^\d+$/;

function resetPlayStatsCache() {
  reportedCountsCache.clear();
  spotifyPlayCountAdapter.resetSpotifyPlayCountCache();
}

function getCachedCount(provider, externalId) {
  const key = `${provider}:${externalId}`;
  const entry = reportedCountsCache.get(key);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    reportedCountsCache.delete(key);
    return undefined;
  }
  return entry.value;
}

function putCachedCount(provider, externalId, value, ttlMs = REPORTED_COUNTS_CACHE_TTL_MS) {
  const key = `${provider}:${externalId}`;
  reportedCountsCache.put(key, {
    value: value || null,
    expiresAt: Date.now() + ttlMs,
  });
}

function canonicalizeSourceExternalId(provider, rawExternalId, streamUri = null) {
  if (provider === 'Spotify') {
    return spotifyAdapter.extractSpotifyTrackId(rawExternalId, streamUri) || String(rawExternalId || '').trim();
  }
  if (provider === 'YouTube') {
    return youtubeAdapter.extractYouTubeVideoId(rawExternalId, streamUri) || String(rawExternalId || '').trim();
  }
  return String(rawExternalId || '').trim();
}

async function getTrackPlayCounts({ tracks = [], userId = null, includeReported = true } = {}) {
  if (typeof includeReported !== 'boolean') {
    const err = new Error('include_reported must be a boolean');
    err.statusCode = 400;
    throw err;
  }
  if (!Array.isArray(tracks) || tracks.length > 50) {
    const err = new Error('tracks must be an array of at most 50 entries');
    err.statusCode = 400;
    throw err;
  }
  if (tracks.length === 0) {
    return { counts: [] };
  }

  const normalized = tracks.map((entry) => {
    const rawMtId = entry?.master_track_id != null ? Number(entry.master_track_id) : null;
    const masterTrackId = Number.isInteger(rawMtId) && rawMtId > 0 ? rawMtId : null;
    const provider = typeof entry?.provider === 'string' && VALID_PROVIDERS.has(entry.provider)
      ? entry.provider
      : null;
    const externalId = typeof entry?.external_id === 'string' && entry.external_id.trim()
      ? entry.external_id.trim().slice(0, 255)
      : null;

    if (masterTrackId == null && !(provider && externalId)) {
      const err = new Error('Each track entry must include master_track_id or both provider and external_id');
      err.statusCode = 400;
      throw err;
    }

    const key = masterTrackId != null
      ? `mt:${masterTrackId}`
      : `${provider}:${externalId}`;
    return {
      key,
      master_track_id: masterTrackId,
      provider,
      external_id: externalId,
    };
  });

  // 1. Resolve canonical master_track_id for live (provider, external_id) entries if already cataloged
  const livePairs = [];
  const seenPairs = new Set();
  for (const item of normalized) {
    if (item.master_track_id == null && item.provider && item.external_id) {
      const pairKey = `${item.provider}:${item.external_id}`;
      if (!seenPairs.has(pairKey)) {
        seenPairs.add(pairKey);
        livePairs.push({ provider: item.provider, external_id: item.external_id, pairKey });
      }
    }
  }

  const pairToMasterId = new Map();
  if (livePairs.length > 0) {
    try {
      const clauses = livePairs.map(() => '(ps.platform = ? AND ps.external_track_id = ?)').join(' OR ');
      const pairParams = livePairs.flatMap((p) => [p.provider, p.external_id]);
      const rows = await db.query(
        `SELECT ps.platform, ps.external_track_id, ps.master_track_id
         FROM Platform_Sources ps
         INNER JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
         WHERE mt.status = 'Active' AND mt.is_demo = FALSE AND ps.is_available = TRUE AND (${clauses})`,
        pairParams
      );
      for (const row of rows || []) {
        pairToMasterId.set(`${row.platform}:${row.external_track_id}`, Number(row.master_track_id));
      }
    } catch {
      // Non-fatal fallback if lookup unavailable
    }
  }

  // 2. Enforce private upload ownership across all candidate master_track_ids (fail-closed)
  const candidateMasterIds = new Set();
  for (const item of normalized) {
    if (item.master_track_id != null) {
      candidateMasterIds.add(item.master_track_id);
    } else if (item.provider && item.external_id) {
      const mapped = pairToMasterId.get(`${item.provider}:${item.external_id}`);
      if (mapped != null) candidateMasterIds.add(mapped);
    }
  }

  const blockedMasterIds = new Set();
  if (candidateMasterIds.size > 0) {
    const ids = [...candidateMasterIds];
    const placeholders = ids.map(() => '?').join(', ');
    try {
      const uploadRows = await db.query(
        `SELECT master_track_id, owner_id FROM Local_Uploads WHERE master_track_id IN (${placeholders})`,
        ids
      );
      for (const row of uploadRows || []) {
        if (!userId || Number(row.owner_id) !== Number(userId)) {
          blockedMasterIds.add(Number(row.master_track_id));
        }
      }
    } catch {
      // A failed ownership check cannot authorize a count lookup.
      for (const id of ids) blockedMasterIds.add(id);
    }
  }

  const accessibleMasterIds = [...candidateMasterIds].filter((id) => !blockedMasterIds.has(id));

  // 3. Query qualified OmniStream local_listens for active non-demo master_track_ids
  const localCountsByMaster = new Map();
  if (accessibleMasterIds.length > 0) {
    const placeholders = accessibleMasterIds.map(() => '?').join(', ');
    const rows = await db.query(
      `SELECT lh.master_track_id, COUNT(*) AS local_listens
       FROM Listening_History lh
       WHERE lh.occurrence_id IS NOT NULL
         AND lh.master_track_id IN (${placeholders})
         AND EXISTS (
           SELECT 1 FROM Master_Tracks mt
           WHERE mt.master_track_id = lh.master_track_id
             AND mt.status = 'Active'
             AND mt.is_demo = FALSE
         )
       GROUP BY lh.master_track_id`,
      accessibleMasterIds
    );
    for (const row of rows || []) {
      localCountsByMaster.set(Number(row.master_track_id), Number(row.local_listens) || 0);
    }
  }

  // 4. Gather verified/available linked Platform_Sources for accessible active non-demo master tracks
  //    (Executed before null-master history query so canonical alias aggregation is exact in one query.)
  const sourcesByMaster = new Map();
  const aliasKeysByMaster = new Map();
  const addMasterSource = (mtId, provider, rawExternalId, streamUri = null) => {
    const extId = String(rawExternalId || '').trim();
    if (!provider || !extId) return;
    if (!sourcesByMaster.has(mtId)) sourcesByMaster.set(mtId, []);
    if (!aliasKeysByMaster.has(mtId)) aliasKeysByMaster.set(mtId, new Set());
    const aliasSet = aliasKeysByMaster.get(mtId);
    const exactKey = `${provider}:${extId}`;
    if (!aliasSet.has(exactKey)) {
      aliasSet.add(exactKey);
      sourcesByMaster.get(mtId).push({
        provider,
        external_id: extId,
        stream_uri: streamUri || null,
      });
    }
    const canonicalId = canonicalizeSourceExternalId(provider, extId, streamUri);
    if (canonicalId && canonicalId !== extId) {
      aliasSet.add(`${provider}:${canonicalId}`);
    }
  };

  if (accessibleMasterIds.length > 0) {
    const placeholders = accessibleMasterIds.map(() => '?').join(', ');
    try {
      const srcRows = await db.query(
        `SELECT master_track_id, platform, external_track_id, stream_uri
         FROM Platform_Sources
         WHERE master_track_id IN (${placeholders})
           AND platform IN ('Spotify', 'YouTube', 'SoundCloud')
           AND is_available = TRUE
           AND EXISTS (
             SELECT 1 FROM Master_Tracks mt
             WHERE mt.master_track_id = Platform_Sources.master_track_id
               AND mt.status = 'Active'
               AND mt.is_demo = FALSE
           )
         ORDER BY FIELD(platform, 'Spotify', 'YouTube', 'SoundCloud'), source_id ASC`,
        accessibleMasterIds
      );
      for (const row of srcRows || []) {
        addMasterSource(Number(row.master_track_id), row.platform, row.external_track_id, row.stream_uri);
      }
    } catch {
      // Non-fatal
    }
  }

  // Also ensure any DB-verified (platform, external_track_id) -> accessible master mapping is tracked
  const accessibleMasterSet = new Set(accessibleMasterIds);
  for (const [pairKey, mtId] of pairToMasterId.entries()) {
    if (!accessibleMasterSet.has(mtId)) continue;
    const sep = pairKey.indexOf(':');
    if (sep > 0) {
      addMasterSource(mtId, pairKey.slice(0, sep), pairKey.slice(sep + 1), null);
    }
  }

  // 5. Query disjoint historical qualified listens (master_track_id IS NULL) for:
  //    (a) all verified/available linked aliases of accessible master tracks, AND
  //    (b) unmatched live provider tracks (never untrusted caller aliases for a passed master_track_id).
  const nullMasterPairs = [];
  const seenNullMasterPairs = new Set();
  const enqueueNullMasterPair = (provider, externalId) => {
    if (!provider || !externalId || provider === 'Local_Upload') return;
    const pk = `${provider}:${externalId}`;
    if (seenNullMasterPairs.has(pk)) return;
    seenNullMasterPairs.add(pk);
    nullMasterPairs.push({ provider, external_id: externalId });
  };

  for (const mtId of accessibleMasterIds) {
    for (const pairKey of aliasKeysByMaster.get(mtId) || []) {
      const sep = pairKey.indexOf(':');
      if (sep > 0) {
        enqueueNullMasterPair(pairKey.slice(0, sep), pairKey.slice(sep + 1));
      }
    }
  }

  for (const item of normalized) {
    const resolvedMasterId = item.master_track_id != null
      ? item.master_track_id
      : (item.provider && item.external_id ? pairToMasterId.get(`${item.provider}:${item.external_id}`) ?? null : null);
    if (resolvedMasterId == null && item.provider && item.external_id) {
      enqueueNullMasterPair(item.provider, item.external_id);
    }
  }

  const localCountsByLivePair = new Map();
  if (nullMasterPairs.length > 0) {
    const clauses = nullMasterPairs.map(() => '(source_used = ? AND external_id = ?)').join(' OR ');
    const params = nullMasterPairs.flatMap((p) => [p.provider, p.external_id]);
    const rows = await db.query(
      `SELECT source_used, external_id, COUNT(*) AS local_listens
       FROM Listening_History
       WHERE occurrence_id IS NOT NULL
         AND master_track_id IS NULL
         AND (${clauses})
       GROUP BY source_used, external_id`,
      params
    );
    for (const row of rows || []) {
      localCountsByLivePair.set(`${row.source_used}:${row.external_id}`, Number(row.local_listens) || 0);
    }
  }

  // 6. Gather provider targets and fetch per-provider reported_counts only when includeReported === true
  const spotifyIdsToFetch = new Set();
  const youtubeIdsToFetch = new Set();
  const soundcloudIdsToFetch = new Set();

  const entrySources = normalized.map((item) => {
    const resolvedMasterId = item.master_track_id != null
      ? item.master_track_id
      : (item.provider && item.external_id ? pairToMasterId.get(`${item.provider}:${item.external_id}`) ?? null : null);

    if (resolvedMasterId != null && blockedMasterIds.has(resolvedMasterId)) {
      return { item, resolvedMasterId, blocked: true, providerTargets: [] };
    }

    if (!includeReported) {
      return { item, resolvedMasterId, blocked: false, providerTargets: [] };
    }

    const targets = [];
    const seenTarget = new Set();
    const addTarget = (provider, rawExtId, streamUri = null) => {
      if (provider === 'Spotify') {
        const spId = spotifyAdapter.extractSpotifyTrackId(rawExtId, streamUri);
        if (!spId || seenTarget.has(`Spotify:${spId}`)) return;
        seenTarget.add(`Spotify:${spId}`);
        targets.push({ provider: 'Spotify', external_id: spId });
        if (spotifyPlayCountAdapter.isConfigured()) {
          spotifyIdsToFetch.add(spId);
        }
      } else if (provider === 'YouTube') {
        const vid = youtubeAdapter.extractYouTubeVideoId(rawExtId, streamUri);
        if (!vid || seenTarget.has(`YouTube:${vid}`)) return;
        seenTarget.add(`YouTube:${vid}`);
        targets.push({ provider: 'YouTube', external_id: vid });
        if (getCachedCount('YouTube', vid) === undefined) {
          youtubeIdsToFetch.add(vid);
        }
      } else if (provider === 'SoundCloud') {
        const scId = String(rawExtId || '').trim();
        if (!/^\d+$/.test(scId) || seenTarget.has(`SoundCloud:${scId}`)) return;
        seenTarget.add(`SoundCloud:${scId}`);
        targets.push({ provider: 'SoundCloud', external_id: scId });
        if (getCachedCount('SoundCloud', scId) === undefined) {
          soundcloudIdsToFetch.add(scId);
        }
      }
    };

    if (resolvedMasterId != null) {
      // Only trust verified/available Platform_Sources linked to the master track.
      for (const src of sourcesByMaster.get(resolvedMasterId) || []) {
        addTarget(src.provider, src.external_id, src.stream_uri);
      }
    } else if (item.provider && item.external_id) {
      addTarget(item.provider, item.external_id);
    }

    return { item, resolvedMasterId, blocked: false, providerTargets: targets };
  });

  let spotifyCountsMap = new Map();
  if (includeReported) {
    const fetchTasks = [];
    if (spotifyIdsToFetch.size > 0 && spotifyPlayCountAdapter.isConfigured()) {
      const ids = [...spotifyIdsToFetch];
      fetchTasks.push(
        spotifyPlayCountAdapter
          .fetchTrackPlayCounts(ids, { signal: AbortSignal.timeout(8000) })
          .then((map) => {
            spotifyCountsMap = map || new Map();
          })
          .catch(() => {})
      );
    }
    if (youtubeIdsToFetch.size > 0 && youtubeAdapter.isSearchConfigured()) {
      const ids = [...youtubeIdsToFetch];
      fetchTasks.push(
        youtubeAdapter
          .fetchVideoViewCounts(ids, { signal: AbortSignal.timeout(6000) })
          .then((map) => {
            for (const id of ids) {
              putCachedCount('YouTube', id, map.get(id) || null);
            }
          })
          .catch(() => {})
      );
    }
    if (soundcloudIdsToFetch.size > 0 && soundcloudAdapter.isConfigured()) {
      const ids = [...soundcloudIdsToFetch];
      fetchTasks.push(
        soundcloudAdapter
          .fetchTrackPlayCounts(ids, { signal: AbortSignal.timeout(6000) })
          .then((map) => {
            for (const id of ids) {
              putCachedCount('SoundCloud', id, map.get(id) || null);
            }
          })
          .catch(() => {})
      );
    }
    if (fetchTasks.length > 0) {
      await Promise.allSettled(fetchTasks);
    }
  }

  // 7. Assemble response with strict separation of local_listens and per-provider reported_counts
  const counts = entrySources.map(({ item, resolvedMasterId, blocked, providerTargets }) => {
    if (blocked) {
      return {
        key: item.key,
        master_track_id: item.master_track_id,
        provider: item.provider,
        external_id: item.external_id,
        local_listens: 0,
        reported_counts: [],
      };
    }

    let localListens = 0;
    if (resolvedMasterId != null) {
      localListens += localCountsByMaster.get(resolvedMasterId) || 0;
      for (const pairKey of aliasKeysByMaster.get(resolvedMasterId) || []) {
        localListens += localCountsByLivePair.get(pairKey) || 0;
      }
    } else if (item.provider && item.external_id) {
      localListens += localCountsByLivePair.get(`${item.provider}:${item.external_id}`) || 0;
    }

    const reportedCounts = [];
    if (includeReported) {
      for (const target of providerTargets) {
        const entry = target.provider === 'Spotify'
          ? spotifyCountsMap.get(target.external_id)
          : getCachedCount(target.provider, target.external_id);
        if (entry && entry.value != null) {
          const valStr = String(entry.value).trim();
          if (DECIMAL_STRING_RE.test(valStr)) {
            reportedCounts.push({
              provider: entry.provider,
              external_id: entry.external_id,
              kind: entry.kind,
              value: valStr,
              as_of: entry.as_of,
            });
          }
        }
      }
    }

    return {
      key: item.key,
      master_track_id: item.master_track_id != null ? item.master_track_id : resolvedMasterId,
      provider: item.provider,
      external_id: item.external_id,
      local_listens: localListens,
      reported_counts: reportedCounts,
    };
  });

  return { counts };
}

module.exports = {
  REPORTED_COUNTS_CACHE_TTL_MS,
  resetPlayStatsCache,
  getTrackPlayCounts,
};
