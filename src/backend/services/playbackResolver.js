const db = require('../config/db');
const { getProviderAdapter } = require('../providers');
const spotifyAdapter = require('../providers/spotifyAdapter');
const youtubeAdapter = require('../providers/youtubeAdapter');
const soundcloudAdapter = require('../providers/soundcloudAdapter');
const { getCachedFallback, putCachedFallback } = require('./dsaRegistry');
const { normalizeText, findBestPlaybackMatch } = require('./trackMatcher');

const MIN_FALLBACK_CONFIDENCE = 85.0;
const FALLBACK_AGGREGATE_TIMEOUT_MS = 5000;
const SEARCH_PROVIDER_ORDER = ['Spotify', 'YouTube', 'SoundCloud'];

function buildPlaybackMetadata(resolved) {
  const { platform, external_track_id, stream_uri } = resolved;

  if (platform === 'Spotify') {
    const id = spotifyAdapter.extractSpotifyTrackId(external_track_id, stream_uri);
    return {
      adapter_type: 'spotify_embed',
      canonical_url: id ? `https://open.spotify.com/track/${id}` : null,
      embed_url: id ? `https://open.spotify.com/embed/track/${id}` : null,
      embed_valid: Boolean(id),
    };
  }

  if (platform === 'YouTube') {
    const id = youtubeAdapter.extractYouTubeVideoId(external_track_id, stream_uri);
    return {
      adapter_type: 'youtube_iframe',
      canonical_url: id ? `https://www.youtube.com/watch?v=${id}` : null,
      embed_url: id ? `https://www.youtube.com/embed/${id}` : null,
      embed_valid: Boolean(id),
    };
  }

  if (platform === 'SoundCloud') {
    const url = soundcloudAdapter.extractSoundCloudUrl(stream_uri);
    return {
      adapter_type: 'soundcloud_widget',
      canonical_url: url,
      embed_url: url
        ? `https://w.soundcloud.com/player/?url=${encodeURIComponent(url)}&color=%2310b981&auto_play=false`
        : null,
      embed_valid: Boolean(url),
    };
  }

  // Local_Upload
  return {
    adapter_type: 'html5_audio',
    canonical_url: stream_uri || null,
    embed_url: null,
    embed_valid: Boolean(stream_uri),
  };
}

async function verifyPlatformSourceRow(sourceRow, options = {}) {
  if (sourceRow.platform === 'Local_Upload') {
    const playable = Boolean(sourceRow.stream_uri);
    return {
      source_id: sourceRow.source_id,
      platform: 'Local_Upload',
      playable,
      reason: playable ? 'Local upload URI present' : 'Missing local stream URI',
      canonical_url: sourceRow.stream_uri || null,
      embed_url: null,
      checked_at: new Date().toISOString(),
    };
  }

  const adapter = getProviderAdapter(sourceRow.platform);
  if (!adapter || typeof adapter.verifySource !== 'function') {
    return {
      source_id: sourceRow.source_id,
      platform: sourceRow.platform,
      playable: false,
      reason: 'Unsupported provider',
      canonical_url: null,
      embed_url: null,
      checked_at: new Date().toISOString(),
    };
  }

  const verification = await adapter.verifySource(
    sourceRow.external_track_id,
    sourceRow.stream_uri,
    options
  );
  return {
    source_id: sourceRow.source_id,
    platform: sourceRow.platform,
    ...verification,
  };
}

async function getOptionalUserAccessToken(userId, platform) {
  if (!userId) return null;
  try {
    // Lazy require avoids circular dependency with providerSyncService.
    const { getValidAccessToken } = require('./providerSyncService');
    const result = await getValidAccessToken(userId, platform);
    return result?.accessToken || null;
  } catch {
    return null;
  }
}

async function getConnectedPlatformsForUser(userId) {
  if (!userId) return new Set();
  try {
    const rows = await db.query(
      `SELECT platform_name FROM Connected_Accounts WHERE user_id = ?`,
      [userId]
    );
    return new Set((rows || []).map((r) => r.platform_name).filter(Boolean));
  } catch {
    return new Set();
  }
}

function isProviderConfiguredForVerification(platform) {
  const adapter = getProviderAdapter(platform);
  if (!adapter) return false;
  if (platform === 'YouTube') {
    return Boolean(adapter.isSearchConfigured?.() || adapter.isConfigured?.());
  }
  if (platform === 'SoundCloud') {
    return Boolean(adapter.isConfigured?.() || adapter.isScrapeEnabled?.());
  }
  return Boolean(adapter.isConfigured?.());
}

function isProviderReadyForSearch(platform, connectedPlatforms) {
  const adapter = getProviderAdapter(platform);
  if (!adapter) return false;
  if (connectedPlatforms.has(platform) && adapter.isConfigured?.()) return true;
  if (typeof adapter.isSearchConfigured === 'function') {
    return Boolean(adapter.isSearchConfigured());
  }
  return Boolean(adapter.isConfigured?.());
}

function buildFallbackCacheKey({
  masterTrackId,
  targetTrack,
  userId,
  connectedPlatforms,
  excludedSet,
  failedExternalId,
}) {
  const trackKey =
    masterTrackId != null
      ? `mt:${masterTrackId}`
      : `live:${normalizeText(targetTrack.title)}:${normalizeText(
          Array.isArray(targetTrack.artists)
            ? targetTrack.artists.join(' ')
            : String(targetTrack.artists || '')
        )}:${Math.round((Number(targetTrack.duration_ms) || 0) / 1000)}:${String(targetTrack.isrc || '').trim().toUpperCase()}`;

  const readinessSig = SEARCH_PROVIDER_ORDER.map(
    (p) => `${p}:${isProviderReadyForSearch(p, connectedPlatforms) ? '1' : '0'}`
  ).join(',');
  const sortedExclusions = [...excludedSet].sort().join(',');
  const userScope = userId ? String(userId) : 'anon';
  return `${trackKey}|u:${userScope}|p:${readinessSig}|ex:${sortedExclusions}|fid:${failedExternalId || ''}`;
}

function buildSearchQuery(targetTrack, platform, preferIsrc = false) {
  const isrc = typeof targetTrack.isrc === 'string' ? targetTrack.isrc.trim() : '';
  if (preferIsrc && platform === 'Spotify' && isrc) {
    return `isrc:${isrc}`;
  }
  const title = String(targetTrack.title || '').trim();
  const artists = Array.isArray(targetTrack.artists)
    ? targetTrack.artists.filter(Boolean).join(' ')
    : String(targetTrack.artists || '').trim();
  return `${title} ${artists}`.trim();
}

async function resolvePlaybackFallback({
  masterTrackId = null,
  track = null,
  failedPlatform,
  failedExternalTrackId = null,
  excludedPlatforms = [],
  reason,
  userId = null,
}) {
  const excludedSet = new Set(excludedPlatforms);
  if (failedPlatform) excludedSet.add(failedPlatform);
  const failedExternalId =
    typeof failedExternalTrackId === 'string' && failedExternalTrackId.trim()
      ? failedExternalTrackId.trim()
      : null;

  let targetTrack;
  if (masterTrackId != null) {
    const trackRows = await db.query(
      `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.status, mt.is_demo,
              (
                SELECT GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ')
                FROM Track_Artists ta
                INNER JOIN Artists a ON a.artist_id = ta.artist_id
                WHERE ta.master_track_id = mt.master_track_id
              ) AS artists,
              (
                SELECT MAX(lu.owner_id)
                FROM Local_Uploads lu
                WHERE lu.master_track_id = mt.master_track_id
              ) AS local_upload_owner_id
       FROM Master_Tracks mt
       WHERE mt.master_track_id = ?
       LIMIT 1`,
      [masterTrackId]
    );
    const row = trackRows[0];
    if (!row || row.status !== 'Active') return null;
    if (Boolean(row.is_demo)) return null;
    if (row.local_upload_owner_id != null) return null;

    targetTrack = {
      master_track_id: Number(row.master_track_id),
      title: row.title || '',
      artists: row.artists || '',
      duration_ms: (Number(row.duration_seconds) || 0) * 1000,
      isrc: row.isrc_code || null,
    };
  } else {
    targetTrack = {
      master_track_id: null,
      title: String(track?.title || '').trim(),
      artists: track?.artists || [],
      duration_ms: Number(track?.duration_ms) || 0,
      isrc: typeof track?.isrc === 'string' && track.isrc.trim() ? track.isrc.trim() : null,
    };
  }

  if (!targetTrack.title) return null;

  const connectedPlatforms = await getConnectedPlatformsForUser(userId);
  const cacheKey = buildFallbackCacheKey({
    masterTrackId: targetTrack.master_track_id,
    targetTrack,
    userId,
    connectedPlatforms,
    excludedSet,
    failedExternalId,
  });

  // 1. Positive-TTL bounded LRU cache (never serve excluded or failed source).
  const cached = getCachedFallback(cacheKey);
  if (
    cached &&
    !excludedSet.has(cached.platform) &&
    !(failedExternalId && String(cached.external_track_id) === failedExternalId)
  ) {
    return {
      ...cached,
      cached: true,
      fallback_triggered: true,
      fallback_from_platform: failedPlatform,
      fallback_reason: reason,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FALLBACK_AGGREGATE_TIMEOUT_MS);

  let requestedSourceId = null;

  try {
    // 2. For master_track_id, inspect existing real same-master Platform_Sources first.
    if (targetTrack.master_track_id != null) {
      if (failedPlatform) {
        const primaryRows = await db.query(
          `SELECT source_id
           FROM Platform_Sources
           WHERE master_track_id = ? AND platform = ?
           ORDER BY (external_track_id = ?) DESC, source_id ASC
           LIMIT 1`,
          [targetTrack.master_track_id, failedPlatform, failedExternalId || '']
        );
        requestedSourceId = primaryRows[0]?.source_id ?? null;
      }

      const fallbackMap = new Map();
      if (requestedSourceId != null) {
        const fbRows = await db.query(
          `SELECT backup_source_id, priority_rank, match_confidence
           FROM Track_Fallbacks
           WHERE primary_source_id = ?
           ORDER BY priority_rank ASC`,
          [requestedSourceId]
        );
        for (const fb of fbRows || []) {
          fallbackMap.set(Number(fb.backup_source_id), {
            priority_rank: Number(fb.priority_rank) || 99,
            match_confidence: Number(fb.match_confidence),
          });
        }
      }

      const sourceRows = await db.query(
        `SELECT ps.source_id, ps.master_track_id, ps.platform, ps.external_track_id, ps.stream_uri,
                (
                  SELECT sp.origin_type
                  FROM Source_Provenance sp
                  WHERE sp.source_id = ps.source_id
                  ORDER BY sp.provenance_id DESC
                  LIMIT 1
                ) AS origin_type,
                (
                  SELECT lu.owner_id
                  FROM Local_Uploads lu
                  WHERE lu.source_id = ps.source_id
                  LIMIT 1
                ) AS local_upload_owner_id
         FROM Platform_Sources ps
         WHERE ps.master_track_id = ? AND ps.is_available = TRUE
         ORDER BY FIELD(ps.platform, 'Spotify', 'YouTube', 'SoundCloud', 'Local_Upload'), ps.source_id ASC`,
        [targetTrack.master_track_id]
      );

      const eligibleSources = [];
      for (const src of sourceRows || []) {
        if (excludedSet.has(src.platform)) continue;
        if (failedExternalId && String(src.external_track_id) === failedExternalId) continue;
        if (src.origin_type === 'demo_fixture') continue;
        if (src.platform === 'Local_Upload') {
          if (userId == null || Number(src.local_upload_owner_id) !== Number(userId)) continue;
        }
        const fb = fallbackMap.get(Number(src.source_id));
        if (fb && fb.match_confidence < MIN_FALLBACK_CONFIDENCE) continue;

        const meta = buildPlaybackMetadata(src);
        if (!meta.embed_valid) continue;

        eligibleSources.push({
          src,
          meta,
          fb: fb || null,
        });
      }

      eligibleSources.sort((a, b) => {
        if (a.fb && !b.fb) return -1;
        if (!a.fb && b.fb) return 1;
        if (a.fb && b.fb && a.fb.priority_rank !== b.fb.priority_rank) {
          return a.fb.priority_rank - b.fb.priority_rank;
        }
        return 0;
      });

      for (const { src, meta, fb } of eligibleSources) {
        if (controller.signal.aborted) break;
        let resolvedUri = src.stream_uri;
        let resolvedMeta = meta;

        if (src.platform !== 'Local_Upload') {
          const accessToken = await getOptionalUserAccessToken(userId, src.platform);
          const shouldVerifyLive = Boolean(accessToken || isProviderConfiguredForVerification(src.platform));
          if (shouldVerifyLive) {
            try {
              const verification = await verifyPlatformSourceRow(src, {
                accessToken: accessToken || undefined,
                signal: controller.signal,
              });
              if (!verification?.playable) continue;
              if (verification.canonical_url) {
                resolvedUri = verification.canonical_url;
                resolvedMeta = buildPlaybackMetadata({
                  platform: src.platform,
                  external_track_id: src.external_track_id,
                  stream_uri: resolvedUri,
                });
                if (!resolvedMeta.embed_valid) continue;
              }
            } catch {
              continue;
            }
          }
        }

        const payload = {
          source_id: src.source_id,
          master_track_id: targetTrack.master_track_id,
          platform: src.platform,
          external_track_id: src.external_track_id,
          stream_uri: resolvedUri,
          ...resolvedMeta,
          requested_source_id: requestedSourceId,
          cached: false,
          fallback_triggered: true,
          fallback_from_platform: failedPlatform,
          fallback_reason: reason,
          match_confidence: fb ? Number(fb.match_confidence) : 100.0,
        };
        putCachedFallback(cacheKey, payload);
        return payload;
      }
    }

    // 3. Search alternate configured/connected official providers in parallel within bounded timeout.
    const candidatePlatforms = SEARCH_PROVIDER_ORDER.filter((p) => !excludedSet.has(p));
    if (candidatePlatforms.length === 0 || controller.signal.aborted) {
      return null;
    }

    const searchTasks = candidatePlatforms.map(async (platform) => {
      const adapter = getProviderAdapter(platform);
      if (!adapter || typeof adapter.searchTracks !== 'function') return [];

      const accessToken = await getOptionalUserAccessToken(userId, platform);
      const canSearch = Boolean(
        accessToken ||
        (typeof adapter.isSearchConfigured === 'function'
          ? adapter.isSearchConfigured()
          : adapter.isConfigured?.())
      );
      if (!canSearch) return [];

      let results = [];
      if (platform === 'Spotify' && targetTrack.isrc) {
        const isrcQuery = buildSearchQuery(targetTrack, platform, true);
        if (isrcQuery) {
          results = await adapter.searchTracks(isrcQuery, 5, {
            accessToken: accessToken || undefined,
            signal: controller.signal,
          });
        }
      }

      if (!results.length && !controller.signal.aborted) {
        const query = buildSearchQuery(targetTrack, platform, false);
        if (!query) return [];
        results = await adapter.searchTracks(query, 5, {
          accessToken: accessToken || undefined,
          signal: controller.signal,
        });
      }

      return (results || []).filter((item) => {
        if (!item || item.playable === false) return false;
        if (failedExternalId && item.provider === failedPlatform && String(item.external_id) === failedExternalId) {
          return false;
        }
        const meta = buildPlaybackMetadata({
          platform: item.provider || platform,
          external_track_id: item.external_id,
          stream_uri: item.canonical_url,
        });
        return meta.embed_valid;
      });
    });

    const settled = await Promise.allSettled(searchTasks);
    const allCandidates = [];
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled' && Array.isArray(outcome.value)) {
        allCandidates.push(...outcome.value);
      }
    }

    if (allCandidates.length === 0) return null;

    const best = findBestPlaybackMatch(targetTrack, allCandidates, {
      minConfidence: MIN_FALLBACK_CONFIDENCE,
    });
    if (!best.matched || !best.candidate) return null;

    const winner = best.candidate;
    const winnerMeta = buildPlaybackMetadata({
      platform: winner.provider,
      external_track_id: winner.external_id,
      stream_uri: winner.canonical_url,
    });
    if (!winnerMeta.embed_valid) return null;

    const payload = {
      source_id: null,
      master_track_id: targetTrack.master_track_id,
      platform: winner.provider,
      external_track_id: winner.external_id,
      stream_uri: winnerMeta.canonical_url || winner.canonical_url,
      ...winnerMeta,
      requested_source_id: requestedSourceId,
      cached: false,
      fallback_triggered: true,
      fallback_from_platform: failedPlatform,
      fallback_reason: reason,
      match_confidence: Number(best.score),
    };
    putCachedFallback(cacheKey, payload);
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

async function resolvePlaybackForPlatform({
  track,
  platform,
  userId = null,
}) {
  if (!SEARCH_PROVIDER_ORDER.includes(platform)) return null;
  const targetTrack = {
    master_track_id: null,
    title: String(track?.title || '').trim(),
    artists: track?.artists || [],
    duration_ms: Number(track?.duration_ms) || 0,
    isrc: typeof track?.isrc === 'string' && track.isrc.trim() ? track.isrc.trim() : null,
  };
  if (!targetTrack.title) return null;

  const adapter = getProviderAdapter(platform);
  if (!adapter || typeof adapter.searchTracks !== 'function') return null;

  const accessToken = await getOptionalUserAccessToken(userId, platform);
  // Official metadata search ONLY: SoundCloud requires official credentials or connected OAuth token (never scrape).
  const canSearchOfficial = platform === 'SoundCloud'
    ? Boolean(accessToken || adapter.isConfigured?.())
    : platform === 'YouTube'
      ? Boolean(accessToken || adapter.isSearchConfigured?.())
      : Boolean(accessToken || adapter.isConfigured?.());
  if (!canSearchOfficial) return null;

  const artistStr = Array.isArray(targetTrack.artists)
    ? targetTrack.artists.join(' ')
    : String(targetTrack.artists || '');
  const userScope = userId ? String(userId) : 'anon';
  const cacheKey = `resolve:${platform}|live:${normalizeText(targetTrack.title)}:${normalizeText(artistStr)}:${Math.round(targetTrack.duration_ms / 1000)}:${String(targetTrack.isrc || '').toUpperCase()}|u:${userScope}`;

  const cached = getCachedFallback(cacheKey);
  if (cached && cached.platform === platform) {
    return {
      ...cached,
      cached: true,
      fallback_triggered: false,
      requested_platform: platform,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FALLBACK_AGGREGATE_TIMEOUT_MS);
  try {
    let results = [];
    if (platform === 'Spotify' && targetTrack.isrc) {
      const isrcQuery = buildSearchQuery(targetTrack, platform, true);
      if (isrcQuery) {
        results = await adapter.searchTracks(isrcQuery, 5, {
          accessToken: accessToken || undefined,
          signal: controller.signal,
          officialOnly: true,
        });
      }
    }

    if (!results.length && !controller.signal.aborted) {
      const query = buildSearchQuery(targetTrack, platform, false);
      if (!query) return null;
      results = await adapter.searchTracks(query, 5, {
        accessToken: accessToken || undefined,
        signal: controller.signal,
        officialOnly: true,
      });
    }

    const candidates = (results || []).filter((item) => {
      if (!item || item.playable === false) return false;
      if (item.metadata_source === 'scrape') return false;
      if ((item.provider || platform) !== platform) return false;
      const meta = buildPlaybackMetadata({
        platform,
        external_track_id: item.external_id,
        stream_uri: item.canonical_url,
      });
      return meta.embed_valid;
    });

    if (!candidates.length) return null;

    const best = findBestPlaybackMatch(targetTrack, candidates, {
      minConfidence: MIN_FALLBACK_CONFIDENCE,
    });
    if (!best.matched || !best.candidate) return null;

    const winner = best.candidate;
    const winnerMeta = buildPlaybackMetadata({
      platform,
      external_track_id: winner.external_id,
      stream_uri: winner.canonical_url,
    });
    if (!winnerMeta.embed_valid) return null;

    const payload = {
      source_id: null,
      master_track_id: null,
      platform,
      external_track_id: winner.external_id,
      stream_uri: winnerMeta.canonical_url || winner.canonical_url,
      ...winnerMeta,
      requested_source_id: null,
      requested_platform: platform,
      fallback_triggered: false,
      match_confidence: Number(best.score),
      cached: false,
    };
    putCachedFallback(cacheKey, payload);
    return payload;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  MIN_FALLBACK_CONFIDENCE,
  FALLBACK_AGGREGATE_TIMEOUT_MS,
  buildPlaybackMetadata,
  verifyPlatformSourceRow,
  resolvePlaybackFallback,
  resolvePlaybackForPlatform,
};
