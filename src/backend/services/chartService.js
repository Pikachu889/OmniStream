const db = require('../config/db');
const { LRUCache } = require('../../dsa');
const youtubeAdapter = require('../providers/youtubeAdapter');
const spotifyChartsAdapter = require('../providers/spotifyChartsAdapter');

const SUPPORTED_REGIONS = ['US', 'GLOBAL', 'GB', 'CA', 'AU', 'DE', 'FR', 'JP', 'KR', 'BR', 'IN', 'MX'];
const SUPPORTED_TIMEFRAMES = ['current', 'weekly'];
const SUPPORTED_REGION_SET = new Set(SUPPORTED_REGIONS);
const SUPPORTED_TIMEFRAME_SET = new Set(SUPPORTED_TIMEFRAMES);

const FRESH_TTL_MS = 10 * 60 * 1000;
const STALE_TTL_MS = 2 * 60 * 60 * 1000;

const panelCache = new LRUCache(64);
const previousSnapshots = new LRUCache(64);
const inFlightPanels = new Map();

function resetChartsCache() {
  panelCache.clear();
  previousSnapshots.clear();
  inFlightPanels.clear();
  spotifyChartsAdapter.resetSpotifyChartsState();
}

function validateChartParams(rawRegion, rawTimeframe) {
  const region = rawRegion === undefined || rawRegion === null || String(rawRegion).trim() === ''
    ? 'US'
    : String(rawRegion).trim().toUpperCase();
  const timeframe = rawTimeframe === undefined || rawTimeframe === null || String(rawTimeframe).trim() === ''
    ? 'current'
    : String(rawTimeframe).trim().toLowerCase();

  if (!SUPPORTED_REGION_SET.has(region)) {
    return {
      valid: false,
      error: `Unsupported region "${region}"`,
    };
  }
  if (!SUPPORTED_TIMEFRAME_SET.has(timeframe)) {
    return {
      valid: false,
      error: `Unsupported timeframe "${timeframe}"`,
    };
  }
  return { valid: true, region, timeframe };
}

function cloneItems(items) {
  return (items || []).map((item) => ({
    ...item,
    track: {
      ...item.track,
      artists: Array.isArray(item.track?.artists) ? [...item.track.artists] : [],
    },
    ...(item.counts ? { counts: { ...item.counts } } : {}),
  }));
}

function parsePositiveRank(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseFiniteDelta(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function applyRankDeltas(cacheKey, items) {
  const prevMap = previousSnapshots.get(cacheKey);
  const currentMap = new Map();
  const withDeltas = items.map((item) => {
    const extId = item.track?.external_id;
    const currentRank = parsePositiveRank(item.rank ?? item.position);
    if (extId && currentRank !== null) {
      currentMap.set(extId, currentRank);
    }

    const publishedDelta = parseFiniteDelta(item.rankDelta);
    if (publishedDelta !== null) {
      return { ...item, rankDelta: publishedDelta };
    }

    const prevRank = prevMap && extId ? prevMap.get(extId) : undefined;
    if (currentRank !== null && Number.isInteger(prevRank) && prevRank > 0) {
      return { ...item, rankDelta: prevRank - currentRank };
    }

    if (Object.hasOwn(item, 'rankDelta')) {
      const cleaned = { ...item };
      delete cleaned.rankDelta;
      return cleaned;
    }
    return item;
  });
  previousSnapshots.put(cacheKey, currentMap);
  return withDeltas;
}

async function enrichChartItemsWithCatalog(provider, items) {
  if (!Array.isArray(items) || items.length === 0) return items;
  const externalIds = [...new Set(items.map((item) => item.track?.external_id).filter(Boolean))];
  if (externalIds.length === 0) return items;

  try {
    const placeholders = externalIds.map(() => '?').join(', ');
    const rows = await db.query(
      `SELECT ps.external_track_id, mt.master_track_id, mt.isrc_code
       FROM Platform_Sources ps
       INNER JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
       WHERE ps.platform = ?
         AND ps.external_track_id IN (${placeholders})
         AND ps.is_available = TRUE
         AND mt.status = 'Active'
         AND mt.is_demo = FALSE
         AND NOT EXISTS (
           SELECT 1 FROM Local_Uploads lu WHERE lu.master_track_id = mt.master_track_id
         )`,
      [provider, ...externalIds]
    );
    const byExtId = new Map(
      rows.map((row) => [
        String(row.external_track_id),
        {
          master_track_id: Number(row.master_track_id),
          isrc_code: row.isrc_code ? String(row.isrc_code) : null,
        },
      ])
    );
    if (byExtId.size === 0) return items;

    return items.map((item) => {
      const match = byExtId.get(String(item.track?.external_id || ''));
      if (!match) return item;
      return {
        ...item,
        track: {
          ...item.track,
          master_track_id: match.master_track_id,
          isrc: item.track.isrc || match.isrc_code || null,
        },
      };
    });
  } catch {
    return items;
  }
}

async function resolveCachedPanel(cacheKey, fetcher, buildFallbackPanel) {
  const now = Date.now();
  const cached = panelCache.get(cacheKey);
  if (cached && now - cached.fetchedAt < FRESH_TTL_MS) {
    return {
      ...cached.panel,
      items: cloneItems(cached.panel.items),
    };
  }

  if (inFlightPanels.has(cacheKey)) {
    const shared = await inFlightPanels.get(cacheKey);
    return {
      ...shared,
      items: cloneItems(shared.items),
    };
  }

  const work = (async () => {
    try {
      const freshPanel = await fetcher();
      if (freshPanel && (freshPanel.status === 'fresh' || freshPanel.status === 'empty')) {
        panelCache.put(cacheKey, {
          fetchedAt: Date.now(),
          panel: freshPanel,
        });
        return freshPanel;
      }

      if (cached && Date.now() - cached.fetchedAt < STALE_TTL_MS && cached.panel.items.length > 0) {
        return {
          ...cached.panel,
          status: 'stale',
          reason: freshPanel?.reason || 'Serving cached chart snapshot while provider is unavailable.',
          ...(freshPanel?.error_code ? { error_code: freshPanel.error_code } : {}),
          ...(freshPanel?.retry_after_seconds ? { retry_after_seconds: freshPanel.retry_after_seconds } : {}),
          items: cloneItems(cached.panel.items),
        };
      }
      return freshPanel || buildFallbackPanel('Chart lookup failed.');
    } catch {
      if (cached && Date.now() - cached.fetchedAt < STALE_TTL_MS && cached.panel.items.length > 0) {
        return {
          ...cached.panel,
          status: 'stale',
          reason: 'Serving cached chart snapshot while provider is unavailable.',
          items: cloneItems(cached.panel.items),
        };
      }
      return buildFallbackPanel('Chart provider request failed.');
    }
  })().finally(() => {
    inFlightPanels.delete(cacheKey);
  });

  inFlightPanels.set(cacheKey, work);
  const result = await work;
  return {
    ...result,
    items: cloneItems(result.items),
  };
}

async function getYouTubePanel(region, timeframe) {
  const scope = { region, timeframe };
  const sourceUrl = 'https://charts.youtube.com/';

  if (region === 'GLOBAL' || timeframe !== 'current') {
    return {
      provider: 'YouTube',
      kind: 'youtube_music_most_popular',
      title: 'YouTube Music — Most Popular',
      status: 'unsupported',
      scope,
      sourceUrl,
      reason: 'YouTube Music Most Popular charts support per-region current rankings only.',
      items: [],
    };
  }

  if (!youtubeAdapter.isSearchConfigured()) {
    return {
      provider: 'YouTube',
      kind: 'youtube_music_most_popular',
      title: `YouTube Music — Most Popular (${region})`,
      status: 'unconfigured',
      scope,
      sourceUrl,
      reason: 'YOUTUBE_API_KEY is not configured.',
      items: [],
    };
  }

  const cacheKey = `YouTube:${region}:${timeframe}`;
  return resolveCachedPanel(
    cacheKey,
    async () => {
      try {
        const result = await youtubeAdapter.fetchMusicChart(region, { limit: 50 });
        const rawItems = Array.isArray(result?.items) ? result.items.slice(0, 50) : [];
        if (rawItems.length === 0) {
          previousSnapshots.delete(cacheKey);
          return {
            provider: 'YouTube',
            kind: 'youtube_music_most_popular',
            title: result?.title || `YouTube Music — Most Popular (${region})`,
            status: 'empty',
            scope,
            sourceUrl: result?.sourceUrl || sourceUrl,
            asOf: result?.asOf || new Date().toISOString(),
            items: [],
          };
        }

        const enriched = await enrichChartItemsWithCatalog('YouTube', rawItems);
        const withDeltas = applyRankDeltas(cacheKey, enriched);

        return {
          provider: 'YouTube',
          kind: 'youtube_music_most_popular',
          title: result.title || `YouTube Music — Most Popular (${region})`,
          status: 'fresh',
          scope,
          sourceUrl: result.sourceUrl || sourceUrl,
          asOf: result.asOf || new Date().toISOString(),
          items: withDeltas,
        };
      } catch (err) {
        const safeReason = err?.code === 'RATE_LIMITED' || err?.code === 'QUOTA_EXCEEDED'
          ? 'YouTube API quota or rate limit reached.'
          : 'Unable to load YouTube Music chart.';
        return {
          provider: 'YouTube',
          kind: 'youtube_music_most_popular',
          title: `YouTube Music — Most Popular (${region})`,
          status: 'failed',
          scope,
          sourceUrl,
          reason: safeReason,
          items: [],
        };
      }
    },
    (reason) => ({
      provider: 'YouTube',
      kind: 'youtube_music_most_popular',
      title: `YouTube Music — Most Popular (${region})`,
      status: 'failed',
      scope,
      sourceUrl,
      reason,
      items: [],
    })
  );
}

function describeSpotifyChartFailure(errorCode, rateLimited) {
  if (rateLimited || errorCode === 'rate_limited') {
    return 'Spotify charts temporarily rate limited.';
  }
  switch (errorCode) {
    case 'metadata_only':
      return 'Spotify returned playlist metadata without chart tracks.';
    case 'invalid_chart_rows':
      return 'Spotify chart entries could not be parsed cleanly.';
    case 'auth_error':
      return 'Spotify blocked anonymous access to this chart playlist.';
    case 'timeout':
      return 'Spotify chart lookup timed out.';
    case 'network_error':
      return 'Unable to reach Spotify charts upstream.';
    case 'package_unavailable':
      return 'Spotify chart worker dependency is not installed in the configured Python environment.';
    case 'not_found':
      return 'Spotify editorial chart playlist was not found.';
    default:
      return 'Unable to load Spotify editorial chart.';
  }
}

async function getSpotifyPanel(region, timeframe) {
  const scope = { region, timeframe };
  const resolvedScope = spotifyChartsAdapter.resolveChartScope(region, timeframe);

  if (!resolvedScope) {
    return {
      provider: 'Spotify',
      kind: 'spotify_editorial_playlist',
      title: 'Spotify Editorial Charts',
      status: 'unsupported',
      scope,
      sourceUrl: 'https://charts.spotify.com/',
      reason: 'Spotify editorial charts are available for US current, Global current, and Global weekly.',
      items: [],
    };
  }

  if (!spotifyChartsAdapter.isConfigured()) {
    return {
      provider: 'Spotify',
      kind: 'spotify_editorial_playlist',
      title: resolvedScope.defaultTitle,
      status: 'unconfigured',
      scope,
      sourceUrl: resolvedScope.sourceUrl,
      reason: 'SPOTIFY_CHARTS_ENABLED is disabled.',
      items: [],
    };
  }

  const cacheKey = `Spotify:${region}:${timeframe}`;
  return resolveCachedPanel(
    cacheKey,
    async () => {
      const outcome = await spotifyChartsAdapter.fetchSpotifyChart(region, timeframe);
      if (!outcome.ok) {
        const errorCode = typeof outcome.error === 'string' && outcome.error ? outcome.error : 'lookup_failed';
        const safeReason = describeSpotifyChartFailure(errorCode, outcome.rateLimited);
        const retryAfter = Number.isInteger(outcome.retry_after_seconds) && outcome.retry_after_seconds > 0
          ? outcome.retry_after_seconds
          : null;
        return {
          provider: 'Spotify',
          kind: 'spotify_editorial_playlist',
          title: outcome.title || resolvedScope.defaultTitle,
          status: 'failed',
          scope,
          sourceUrl: outcome.sourceUrl || resolvedScope.sourceUrl,
          reason: safeReason,
          error_code: errorCode,
          ...(retryAfter !== null ? { retry_after_seconds: retryAfter } : {}),
          items: [],
        };
      }

      const rawItems = Array.isArray(outcome.items) ? outcome.items.slice(0, 50) : [];
      if (rawItems.length === 0) {
        previousSnapshots.delete(cacheKey);
        return {
          provider: 'Spotify',
          kind: 'spotify_editorial_playlist',
          title: outcome.title || resolvedScope.defaultTitle,
          status: 'empty',
          scope,
          sourceUrl: outcome.sourceUrl || resolvedScope.sourceUrl,
          asOf: outcome.asOf || new Date().toISOString(),
          items: [],
        };
      }

      const enriched = await enrichChartItemsWithCatalog('Spotify', rawItems);
      const withDeltas = applyRankDeltas(cacheKey, enriched);

      return {
        provider: 'Spotify',
        kind: 'spotify_editorial_playlist',
        title: outcome.title || resolvedScope.defaultTitle,
        status: 'fresh',
        scope,
        sourceUrl: outcome.sourceUrl || resolvedScope.sourceUrl,
        asOf: outcome.asOf || new Date().toISOString(),
        items: withDeltas,
      };
    },
    (reason) => ({
      provider: 'Spotify',
      kind: 'spotify_editorial_playlist',
      title: resolvedScope.defaultTitle,
      status: 'failed',
      scope,
      sourceUrl: resolvedScope.sourceUrl,
      reason,
      items: [],
    })
  );
}

async function getCharts({ region = 'US', timeframe = 'current' } = {}) {
  const checked = validateChartParams(region, timeframe);
  if (!checked.valid) {
    return {
      statusCode: 400,
      body: {
        error: checked.error,
        code: 'INVALID_CHART_PARAMS',
        supported: {
          regions: SUPPORTED_REGIONS,
          timeframes: SUPPORTED_TIMEFRAMES,
        },
      },
    };
  }

  const [ytOutcome, spOutcome] = await Promise.allSettled([
    getYouTubePanel(checked.region, checked.timeframe),
    getSpotifyPanel(checked.region, checked.timeframe),
  ]);

  const panels = [];
  if (ytOutcome.status === 'fulfilled') {
    panels.push(ytOutcome.value);
  } else {
    panels.push({
      provider: 'YouTube',
      kind: 'youtube_music_most_popular',
      title: 'YouTube Music — Most Popular',
      status: 'failed',
      scope: { region: checked.region, timeframe: checked.timeframe },
      sourceUrl: 'https://charts.youtube.com/',
      reason: 'Unable to load YouTube Music chart.',
      items: [],
    });
  }

  if (spOutcome.status === 'fulfilled') {
    panels.push(spOutcome.value);
  } else {
    panels.push({
      provider: 'Spotify',
      kind: 'spotify_editorial_playlist',
      title: 'Spotify Editorial Charts',
      status: 'failed',
      scope: { region: checked.region, timeframe: checked.timeframe },
      sourceUrl: 'https://charts.spotify.com/',
      reason: 'Unable to load Spotify editorial chart.',
      items: [],
    });
  }

  return {
    statusCode: 200,
    body: {
      requested: {
        region: checked.region,
        timeframe: checked.timeframe,
      },
      supported: {
        regions: SUPPORTED_REGIONS,
        timeframes: SUPPORTED_TIMEFRAMES,
      },
      panels,
    },
  };
}

module.exports = {
  SUPPORTED_REGIONS,
  SUPPORTED_TIMEFRAMES,
  validateChartParams,
  getCharts,
  resetChartsCache,
};
