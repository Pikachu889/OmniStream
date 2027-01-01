const {
  ProviderError,
  normalizeProviderTrack,
  normalizeArtworkUrl,
  requestProviderJson,
  createPlaylistExportWriter,
} = require('./baseAdapter');

const PROVIDER = 'YouTube';
const YOUTUBE_CHANNEL_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;
const SCOPES = 'https://www.googleapis.com/auth/youtube.readonly';
const OAUTH_TIMEOUT_MS = 12_000;
const PROFILE_TIMEOUT_MS = 8_000;
const SEARCH_LIST_TIMEOUT_MS = 9_000;
const VIDEO_DETAILS_TIMEOUT_MS = 6_000;
const LIST_TIMEOUT_MS = 12_000;
const VERIFY_TIMEOUT_MS = 6_000;
const WRITE_TIMEOUT_MS = 15_000;

function getConfig() {
  return {
    clientId: (process.env.YOUTUBE_CLIENT_ID || '').trim(),
    clientSecret: (process.env.YOUTUBE_CLIENT_SECRET || '').trim(),
    redirectUri: (process.env.YOUTUBE_REDIRECT_URI || '').trim(),
  };
}

function isConfigured() {
  const { clientId, clientSecret, redirectUri } = getConfig();
  return Boolean(clientId && clientSecret && redirectUri);
}

function assertConfigured() {
  if (!isConfigured()) {
    throw new ProviderError(503, PROVIDER, 'NOT_CONFIGURED', 'YouTube OAuth is not configured');
  }
}

function getAuthorizationUrl(state, options = {}) {
  assertConfigured();
  const { clientId, redirectUri } = getConfig();
  const scope =
    options.action === 'export'
      ? 'https://www.googleapis.com/auth/youtube'
      : 'https://www.googleapis.com/auth/youtube.readonly';
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: options.scope || scope,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  if (options.codeChallenge) {
    params.set('code_challenge_method', 'S256');
    params.set('code_challenge', options.codeChallenge);
  }
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

async function exchangeCode(code, options = {}) {
  assertConfigured();
  const { clientId, clientSecret, redirectUri } = getConfig();
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  });
  if (options.codeVerifier) {
    body.set('code_verifier', options.codeVerifier);
  }

  const data = await requestProviderJson(
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      timeoutMs: OAUTH_TIMEOUT_MS,
      retry: false,
      operation: 'youtube.oauth.token_exchange',
    },
    PROVIDER
  );

  if (!data.access_token) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'YouTube did not return an access_token during oauth.token_exchange.',
      null,
      { recovery: 'Try connecting YouTube again.' }
    );
  }

  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || null,
    expires_in: Number(data.expires_in) || 3600,
    scope: typeof data.scope === 'string' && data.scope.trim() ? data.scope.trim() : null,
  };
}

async function refreshAccessToken(refreshToken) {
  assertConfigured();
  const { clientId, clientSecret } = getConfig();
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });

  const data = await requestProviderJson(
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      timeoutMs: OAUTH_TIMEOUT_MS,
      retry: false,
      operation: 'youtube.oauth.token_refresh',
    },
    PROVIDER
  );

  if (!data.access_token) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'YouTube refresh did not return an access_token during oauth.token_refresh.',
      null,
      { recovery: 'Reconnect YouTube to refresh authorization.' }
    );
  }

  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || refreshToken,
    expires_in: Number(data.expires_in) || 3600,
    scope: typeof data.scope === 'string' && data.scope.trim() ? data.scope.trim() : null,
  };
}

async function fetchUserProfile(accessToken) {
  const data = await requestProviderJson(
    'https://www.googleapis.com/youtube/v3/channels?part=id&mine=true',
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs: PROFILE_TIMEOUT_MS,
      operation: 'youtube.channels.list',
    },
    PROVIDER
  );
  const channelId = data.items?.[0]?.id;
  if (!channelId) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'YouTube channel lookup returned no channel for the connected account.',
      null,
      { recovery: 'Confirm the Google account has a YouTube channel, then reconnect YouTube.' }
    );
  }
  return { external_user_id: String(channelId) };
}

async function revokeToken(token) {
  if (!token) return false;
  await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
  return true;
}

function getApiKey() {
  return (process.env.YOUTUBE_API_KEY || '').trim();
}

function isSearchConfigured() {
  return Boolean(getApiKey());
}

function parseIso8601DurationMs(iso) {
  if (!iso || typeof iso !== 'string') return 0;
  const m = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m) return 0;
  const hours = Number(m[1] || 0);
  const mins = Number(m[2] || 0);
  const secs = Number(m[3] || 0);
  return (hours * 3600 + mins * 60 + secs) * 1000;
}

function normalizeYouTubeChannelEntity(item) {
  const channelId = String(
    item?.id?.channelId || (typeof item?.id === 'string' ? item.id : '') || ''
  ).trim();
  if (!YOUTUBE_CHANNEL_ID_RE.test(channelId)) return null;
  const name = String(item?.snippet?.title || '').trim() || 'YouTube Channel';
  const canonicalUrl = `https://www.youtube.com/channel/${channelId}`;
  return {
    key: `${PROVIDER}:channel:${channelId}`,
    kind: 'channel',
    catalog_kind: 'channel_videos',
    name,
    title: name,
    artists: [name],
    artist: name,
    artwork_url: normalizeArtworkUrl(
      item?.snippet?.thumbnails?.medium?.url || item?.snippet?.thumbnails?.default?.url || null
    ),
    provider: PROVIDER,
    providers: [PROVIDER],
    external_id: channelId,
    canonical_url: canonicalUrl,
    track_count: null,
    sources: [
      {
        provider: PROVIDER,
        kind: 'channel',
        external_id: channelId,
        canonical_url: canonicalUrl,
      },
    ],
  };
}

function normalizeYouTubeVideoItem(v) {
  const track = normalizeProviderTrack({
    provider: PROVIDER,
    external_id: v.id,
    title: v.snippet?.title || 'Untitled Video',
    artists: v.snippet?.channelTitle ? [v.snippet.channelTitle] : [],
    duration_ms: parseIso8601DurationMs(v.contentDetails?.duration),
    isrc: null,
    artwork_url: v.snippet?.thumbnails?.medium?.url || v.snippet?.thumbnails?.default?.url || null,
    canonical_url: `https://www.youtube.com/watch?v=${v.id}`,
    embed_url: `https://www.youtube.com/embed/${v.id}`,
    playable: v.status?.embeddable !== false && v.status?.privacyStatus !== 'private',
  });
  if (v.snippet?.channelId) {
    track.channel_id = String(v.snippet.channelId);
  }
  return track;
}

async function searchChannels(query, limit = 5, options = {}) {
  const apiKey = getApiKey();
  if (!apiKey && !options.accessToken) {
    throw new ProviderError(503, PROVIDER, 'NOT_CONFIGURED', 'YouTube search API key is not configured');
  }

  // NEVER pass videoCategoryId when type=channel (unsupported by YouTube Data API v3).
  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 5);
  const params = new URLSearchParams({
    part: 'snippet',
    type: 'channel',
    maxResults: String(safeLimit),
    q: query,
  });
  if (apiKey) params.set('key', apiKey);

  const headers = options.accessToken ? { Authorization: `Bearer ${options.accessToken}` } : {};
  const data = await requestProviderJson(
    `https://www.googleapis.com/youtube/v3/search?${params.toString()}`,
    {
      headers,
      signal: options.signal,
      timeoutMs: SEARCH_LIST_TIMEOUT_MS,
      operation: 'youtube.search.channels',
    },
    PROVIDER
  );

  const seen = new Set();
  const channels = [];
  for (const item of data.items || []) {
    const entity = normalizeYouTubeChannelEntity(item);
    if (entity && !seen.has(entity.external_id)) {
      seen.add(entity.external_id);
      channels.push(entity);
    }
  }
  return channels;
}

async function searchCatalogPage(query, limit = 5, options = {}) {
  const includeEntities = Boolean(options.includeEntities) && !options.cursor;
  if (!includeEntities) {
    const page = await searchTracksPage(query, limit, options);
    return { items: page.items, nextCursor: page.nextCursor, channels: [] };
  }

  const [videoOutcome, channelOutcome] = await Promise.allSettled([
    searchTracksPage(query, limit, options),
    searchChannels(query, 5, options),
  ]);

  if (videoOutcome.status === 'rejected') {
    throw videoOutcome.reason;
  }

  const channels = channelOutcome.status === 'fulfilled' ? channelOutcome.value : [];
  return {
    items: videoOutcome.value.items,
    nextCursor: videoOutcome.value.nextCursor,
    channels,
  };
}

async function getChannelTracksPage(channelId, options = {}) {
  const cleanId = String(channelId || '').trim();
  if (!YOUTUBE_CHANNEL_ID_RE.test(cleanId)) {
    throw new ProviderError(400, PROVIDER, 'INVALID_ENTITY_ID', 'Invalid YouTube channel ID');
  }

  const apiKey = getApiKey();
  if (!apiKey && !options.accessToken) {
    throw new ProviderError(503, PROVIDER, 'NOT_CONFIGURED', 'YouTube search API key is not configured');
  }

  const safeLimit = Math.min(Math.max(Number(options.limit) || 20, 1), 25);
  const headers = options.accessToken ? { Authorization: `Bearer ${options.accessToken}` } : {};

  const channelParams = new URLSearchParams({
    part: 'snippet',
    id: cleanId,
  });
  if (apiKey) channelParams.set('key', apiKey);

  const searchParams = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    videoCategoryId: '10',
    channelId: cleanId,
    maxResults: String(safeLimit),
  });
  if (options.cursor && typeof options.cursor === 'string') {
    searchParams.set('pageToken', options.cursor);
  }
  if (apiKey) searchParams.set('key', apiKey);

  const [channelsData, searchData] = await Promise.all([
    requestProviderJson(
      `https://www.googleapis.com/youtube/v3/channels?${channelParams.toString()}`,
      {
        headers,
        signal: options.signal,
        timeoutMs: VIDEO_DETAILS_TIMEOUT_MS,
        operation: 'youtube.channels.list',
      },
      PROVIDER
    ),
    requestProviderJson(
      `https://www.googleapis.com/youtube/v3/search?${searchParams.toString()}`,
      {
        headers,
        signal: options.signal,
        timeoutMs: SEARCH_LIST_TIMEOUT_MS,
        operation: 'youtube.search.list',
      },
      PROVIDER
    ),
  ]);

  const channelNote = 'Showing music videos uploaded to this YouTube channel (YouTube does not expose studio album discographies).';

  const channelItem = channelsData?.items?.[0];
  if (!channelItem) {
    return {
      entity: null,
      notFound: true,
      tracks: [],
      top_tracks: [],
      albums: [],
      next_cursor: null,
      availability: {
        status: 'unavailable',
        reason: 'YouTube channel not found',
        note: channelNote,
        retry_after_seconds: null,
        recovery: '',
      },
    };
  }

  const entity = normalizeYouTubeChannelEntity(channelItem);
  const videoIds = (searchData?.items || [])
    .map((item) => item.id?.videoId)
    .filter(Boolean);

  if (videoIds.length === 0) {
    return {
      entity,
      tracks: [],
      top_tracks: [],
      albums: [],
      next_cursor: searchData?.nextPageToken ? String(searchData.nextPageToken) : null,
      availability: {
        status: 'available',
        reason: null,
        note: channelNote,
        retry_after_seconds: null,
        recovery: '',
      },
    };
  }

  const videoParams = new URLSearchParams({
    part: 'contentDetails,status,snippet',
    id: videoIds.join(','),
  });
  if (apiKey) videoParams.set('key', apiKey);

  const videosData = await requestProviderJson(
    `https://www.googleapis.com/youtube/v3/videos?${videoParams.toString()}`,
    {
      headers,
      signal: options.signal,
      timeoutMs: VIDEO_DETAILS_TIMEOUT_MS,
      operation: 'youtube.videos.list',
    },
    PROVIDER
  );

  const tracks = (videosData.items || []).map(normalizeYouTubeVideoItem);

  return {
    entity,
    tracks,
    top_tracks: [],
    albums: [],
    next_cursor: searchData?.nextPageToken ? String(searchData.nextPageToken) : null,
    availability: {
      status: 'available',
      reason: null,
      note: channelNote,
      retry_after_seconds: null,
      recovery: '',
    },
  };
}

async function searchTracksPage(query, limit = 5, options = {}) {
  const apiKey = getApiKey();
  if (!apiKey && !options.accessToken) {
    throw new ProviderError(503, PROVIDER, 'NOT_CONFIGURED', 'YouTube search API key is not configured');
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 25);
  const searchParams = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    videoCategoryId: '10',
    maxResults: String(safeLimit),
    q: query,
  });
  if (options.cursor && typeof options.cursor === 'string') {
    searchParams.set('pageToken', options.cursor);
  }
  if (apiKey) searchParams.set('key', apiKey);

  const headers = options.accessToken ? { Authorization: `Bearer ${options.accessToken}` } : {};
  const searchData = await requestProviderJson(
    `https://www.googleapis.com/youtube/v3/search?${searchParams.toString()}`,
    {
      headers,
      signal: options.signal,
      timeoutMs: SEARCH_LIST_TIMEOUT_MS,
      operation: 'youtube.search.list',
    },
    PROVIDER
  );

  const videoIds = (searchData.items || [])
    .map((item) => item.id?.videoId)
    .filter(Boolean);

  if (videoIds.length === 0) {
    return { items: [], nextCursor: null };
  }

  const videoParams = new URLSearchParams({
    part: 'contentDetails,status,snippet',
    id: videoIds.join(','),
  });
  if (apiKey) videoParams.set('key', apiKey);

  const videosData = await requestProviderJson(
    `https://www.googleapis.com/youtube/v3/videos?${videoParams.toString()}`,
    {
      headers,
      signal: options.signal,
      timeoutMs: VIDEO_DETAILS_TIMEOUT_MS,
      operation: 'youtube.videos.list',
    },
    PROVIDER
  );

  const items = (videosData.items || []).map(normalizeYouTubeVideoItem);

  return {
    items,
    nextCursor: searchData.nextPageToken ? String(searchData.nextPageToken) : null,
  };
}

async function searchTracks(query, limit = 5, options = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 10);
  const page = await searchTracksPage(query, safeLimit, options);
  return page.items;
}

function extractYouTubeVideoId(externalTrackId, streamUri) {
  if (externalTrackId && /^[a-zA-Z0-9_-]{11}$/.test(externalTrackId)) {
    return externalTrackId;
  }
  if (typeof streamUri === 'string') {
    const m =
      streamUri.match(/[?&]v=([a-zA-Z0-9_-]{11})/) ||
      streamUri.match(/youtu\.be\/([a-zA-Z0-9_-]{11})/) ||
      streamUri.match(/youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/);
    if (m) return m[1];
  }
  return null;
}

async function verifySource(externalTrackId, streamUri, options = {}) {
  const videoId = extractYouTubeVideoId(externalTrackId, streamUri);
  const checked_at = new Date().toISOString();
  if (!videoId) {
    return {
      playable: false,
      reason: 'Invalid YouTube video ID format (expected 11-char video ID)',
      canonical_url: null,
      embed_url: null,
      checked_at,
    };
  }

  const canonical_url = `https://www.youtube.com/watch?v=${videoId}`;
  const embed_url = `https://www.youtube.com/embed/${videoId}`;
  const apiKey = getApiKey();

  if (!apiKey && !options.accessToken) {
    return {
      playable: false,
      reason: 'YouTube API key not configured for live verification',
      canonical_url,
      embed_url,
      checked_at,
    };
  }

  const params = new URLSearchParams({
    part: 'status,contentDetails,snippet',
    id: videoId,
  });
  if (apiKey) params.set('key', apiKey);
  const headers = options.accessToken ? { Authorization: `Bearer ${options.accessToken}` } : {};

  const data = await requestProviderJson(
    `https://www.googleapis.com/youtube/v3/videos?${params.toString()}`,
    {
      headers,
      signal: options.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      operation: 'youtube.videos.list',
    },
    PROVIDER
  );

  const video = data.items?.[0];
  if (!video) {
    return {
      playable: false,
      reason: 'YouTube video deleted or not found',
      canonical_url,
      embed_url: null,
      checked_at,
    };
  }

  if (video.status?.privacyStatus === 'private') {
    return {
      playable: false,
      reason: 'YouTube video is private',
      canonical_url,
      embed_url: null,
      checked_at,
    };
  }

  if (video.status?.embeddable === false) {
    return {
      playable: false,
      reason: 'YouTube video embedding disabled by owner',
      canonical_url,
      embed_url: null,
      checked_at,
    };
  }

  return {
    playable: true,
    reason: 'Verified embeddable on YouTube',
    canonical_url,
    embed_url,
    checked_at,
    ...(video.snippet?.title ? { title: String(video.snippet.title) } : {}),
    ...(video.snippet?.categoryId ? { category_id: String(video.snippet.categoryId) } : {}),
    ...(video.snippet?.channelTitle ? { artists: [String(video.snippet.channelTitle)] } : {}),
    ...(video.contentDetails?.duration ? { duration_ms: parseIso8601DurationMs(video.contentDetails.duration) } : {}),
    ...(video.snippet?.thumbnails?.medium?.url || video.snippet?.thumbnails?.default?.url
      ? { artwork_url: video.snippet.thumbnails.medium?.url || video.snippet.thumbnails.default?.url }
      : {}),
  };
}

async function getPlaylistMetadata(accessToken, playlistId, options = {}) {
  const params = new URLSearchParams({
    part: 'snippet',
    id: playlistId,
  });
  const data = await requestProviderJson(
    `https://www.googleapis.com/youtube/v3/playlists?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: options.signal,
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'youtube.playlists.list',
    },
    PROVIDER
  );
  const item = data.items?.[0];
  if (!item) {
    throw new ProviderError(502, PROVIDER, 'NOT_FOUND', 'YouTube playlist was not found.');
  }
  return {
    id: String(item.id || playlistId),
    title: typeof item.snippet?.title === 'string' ? item.snippet.title : '',
    description: typeof item.snippet?.description === 'string' ? item.snippet.description : '',
  };
}

function attachPlayCountMeta(map, meta) {
  Object.defineProperty(map, 'meta', {
    value: meta,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return map;
}

async function fetchVideoViewCounts(videoIds = [], options = {}) {
  const results = new Map();
  const missingIds = new Set();
  const failedIds = new Set();
  const rateLimitedIds = new Set();

  const apiKey = getApiKey();
  if (!apiKey && !options.accessToken) {
    return attachPlayCountMeta(results, {
      ok: false,
      unconfigured: true,
      rateLimited: false,
      retryAfterSeconds: null,
      missingIds,
      failedIds,
      rateLimitedIds,
    });
  }
  const uniqueIds = [...new Set(
    (Array.isArray(videoIds) ? videoIds : [])
      .map((id) => extractYouTubeVideoId(String(id || ''), null))
      .filter(Boolean)
  )];
  if (!uniqueIds.length) {
    return attachPlayCountMeta(results, {
      ok: true,
      rateLimited: false,
      retryAfterSeconds: null,
      missingIds,
      failedIds,
      rateLimitedIds,
    });
  }

  const headers = options.accessToken ? { Authorization: `Bearer ${options.accessToken}` } : {};
  const asOf = new Date().toISOString();
  let ok = true;
  let rateLimited = false;
  let retryAfterSeconds = null;

  for (let offset = 0; offset < uniqueIds.length; offset += 50) {
    const batch = uniqueIds.slice(offset, offset + 50);
    const params = new URLSearchParams({
      part: 'statistics',
      id: batch.join(','),
    });
    if (apiKey) params.set('key', apiKey);

    try {
      const data = await requestProviderJson(
        `https://www.googleapis.com/youtube/v3/videos?${params.toString()}`,
        {
          headers,
          signal: options.signal,
          timeoutMs: VIDEO_DETAILS_TIMEOUT_MS,
          retry: false,
          operation: 'youtube.videos.list',
        },
        PROVIDER
      );

      const foundInBatch = new Set();
      for (const item of data.items || []) {
        const rawViewCount = item?.statistics?.viewCount;
        if (item?.id && rawViewCount != null && /^\d+$/.test(String(rawViewCount).trim())) {
          const vid = String(item.id);
          foundInBatch.add(vid);
          results.set(vid, {
            provider: PROVIDER,
            external_id: vid,
            kind: 'views',
            value: String(rawViewCount).trim(),
            as_of: asOf,
          });
        }
      }
      for (const id of batch) {
        if (!foundInBatch.has(id)) {
          missingIds.add(id);
        }
      }
    } catch (err) {
      ok = false;
      const isRateLimited =
        err?.code === 'RATE_LIMITED'
        || err?.code === 'QUOTA_EXCEEDED'
        || err?.statusCode === 429;
      if (isRateLimited) {
        rateLimited = true;
        if (err?.retryAfterSeconds != null && Number.isFinite(Number(err.retryAfterSeconds)) && Number(err.retryAfterSeconds) > 0) {
          retryAfterSeconds = Math.max(retryAfterSeconds || 0, Math.ceil(Number(err.retryAfterSeconds)));
        }
        for (let rem = offset; rem < uniqueIds.length; rem += 1) {
          rateLimitedIds.add(uniqueIds[rem]);
        }
        break;
      }
      for (const id of batch) {
        failedIds.add(id);
      }
    }
  }

  return attachPlayCountMeta(results, {
    ok,
    rateLimited,
    retryAfterSeconds,
    missingIds,
    failedIds,
    rateLimitedIds,
  });
}

async function fetchMusicChart(regionCode, options = {}) {
  const cleanRegion = String(regionCode || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(cleanRegion)) {
    throw new ProviderError(400, PROVIDER, 'INVALID_REGION', 'Invalid YouTube chart region code');
  }

  const apiKey = getApiKey();
  if (!apiKey && !options.accessToken) {
    throw new ProviderError(503, PROVIDER, 'NOT_CONFIGURED', 'YouTube API key is not configured');
  }

  const safeLimit = Math.min(Math.max(Number(options.limit) || 50, 1), 50);
  const params = new URLSearchParams({
    part: 'snippet,contentDetails,status,statistics',
    chart: 'mostPopular',
    videoCategoryId: '10',
    regionCode: cleanRegion,
    maxResults: String(safeLimit),
  });
  if (apiKey) params.set('key', apiKey);

  const headers = options.accessToken ? { Authorization: `Bearer ${options.accessToken}` } : {};
  const data = await requestProviderJson(
    `https://www.googleapis.com/youtube/v3/videos?${params.toString()}`,
    {
      headers,
      signal: options.signal,
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'youtube.videos.list',
    },
    PROVIDER
  );

  const asOf = new Date().toISOString();
  const items = [];
  const rawList = (data.items || []).slice(0, safeLimit);
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const video = rawList[idx];
    if (!video || !video.id) continue;
    const track = {
      _kind: 'live',
      ...normalizeYouTubeVideoItem(video),
    };
    const entry = {
      rank: idx + 1,
      track,
    };
    const rawViews = video?.statistics?.viewCount;
    if (rawViews != null && /^\d+$/.test(String(rawViews).trim())) {
      entry.counts = { views: String(rawViews).trim() };
    }
    items.push(entry);
  }

  return {
    title: `YouTube Music — Most Popular (${cleanRegion})`,
    sourceUrl: 'https://charts.youtube.com/',
    asOf,
    items,
  };
}

async function listUserPlaylists(accessToken, cursor = '') {
  const params = new URLSearchParams({
    part: 'snippet,contentDetails',
    mine: 'true',
    maxResults: '20',
  });
  if (cursor) params.set('pageToken', cursor);

  const data = await requestProviderJson(
    `https://www.googleapis.com/youtube/v3/playlists?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'youtube.playlists.list',
    },
    PROVIDER
  );

  const playlists = (data.items || []).map((p) => ({
    id: p.id,
    title: p.snippet?.title || 'Untitled Playlist',
    track_count: p.contentDetails?.itemCount ?? 0,
  }));
  return { playlists, nextCursor: data.nextPageToken || null };
}

async function fetchPlaylistTracksPage(accessToken, playlistId, cursor = '', limit = 25) {
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 50);
  const params = new URLSearchParams({
    part: 'snippet,contentDetails',
    playlistId,
    maxResults: String(safeLimit),
  });
  if (cursor) params.set('pageToken', cursor);

  const data = await requestProviderJson(
    `https://www.googleapis.com/youtube/v3/playlistItems?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'youtube.playlist_items.list',
    },
    PROVIDER
  );

  const playlistItems = (data.items || []).filter((item) =>
    item.contentDetails?.videoId || item.snippet?.resourceId?.videoId
  );
  const videoIds = playlistItems
    .map((item) => item.contentDetails?.videoId || item.snippet?.resourceId?.videoId)
    .filter(Boolean);

  let videoDetails = new Map();
  if (videoIds.length > 0) {
    const detailParams = new URLSearchParams({
      part: 'contentDetails,status,snippet',
      id: videoIds.join(','),
    });
    const apiKey = getApiKey();
    if (apiKey) detailParams.set('key', apiKey);

    try {
      const detailData = await requestProviderJson(
        `https://www.googleapis.com/youtube/v3/videos?${detailParams.toString()}`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          timeoutMs: VIDEO_DETAILS_TIMEOUT_MS,
          operation: 'youtube.videos.list',
        },
        PROVIDER
      );
      videoDetails = new Map((detailData.items || []).map((video) => [video.id, video]));
    } catch {
      // Keep playlist title/channel metadata if video details are unavailable.
    }
  }

  const items = playlistItems
    .map((item) => {
      const videoId = item.contentDetails?.videoId || item.snippet?.resourceId?.videoId;
      if (!videoId) return null;
      const video = videoDetails.get(videoId);
      return normalizeProviderTrack({
        provider: PROVIDER,
        external_id: videoId,
        title: video?.snippet?.title || item.snippet?.title || 'Untitled Video',
        artists: video?.snippet?.channelTitle
          ? [video.snippet.channelTitle]
          : item.snippet?.videoOwnerChannelTitle
            ? [item.snippet.videoOwnerChannelTitle]
            : [],
        duration_ms: parseIso8601DurationMs(video?.contentDetails?.duration),
        isrc: null,
        artwork_url:
          video?.snippet?.thumbnails?.medium?.url
          || video?.snippet?.thumbnails?.default?.url
          || item.snippet?.thumbnails?.medium?.url
          || null,
        canonical_url: `https://www.youtube.com/watch?v=${videoId}`,
        embed_url: `https://www.youtube.com/embed/${videoId}`,
        playable: video?.status?.privacyStatus !== 'private',
      });
    })
    .filter(Boolean);

  return { items, nextCursor: data.nextPageToken || null };
}

const DEFAULT_MAX_RETRY_AFTER_BUDGET_MS = 10_000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeExportEntries(items) {
  return (Array.isArray(items) ? items : []).map((entry) =>
    typeof entry === 'string'
      ? { master_track_id: null, title: '', external_id: entry }
      : {
          master_track_id: entry.master_track_id ?? null,
          title: entry.title || '',
          external_id: entry.external_id,
        }
  );
}

async function exportPlaylistTracks(accessToken, title, externalVideoItems, options = {}) {
  const entries = normalizeExportEntries(externalVideoItems);
  const write = createPlaylistExportWriter(accessToken, options.refreshAccessToken);
  const maxRetryBudgetMs = Number.isFinite(Number(options.maxRetryBudgetMs))
    ? Math.max(0, Number(options.maxRetryBudgetMs))
    : DEFAULT_MAX_RETRY_AFTER_BUDGET_MS;

  const created = await write(
    'https://www.googleapis.com/youtube/v3/playlists?part=snippet,status',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        snippet: { title },
        status: { privacyStatus: 'private' },
      }),
      timeoutMs: WRITE_TIMEOUT_MS,
      operation: 'youtube.playlists.create',
    },
    PROVIDER
  );

  if (!created?.id) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'YouTube did not return a playlist ID during playlist creation.',
      null,
      { operation: 'youtube.playlists.create', recovery: 'Retry the playlist export.' }
    );
  }

  const externalPlaylistId = String(created.id);
  const externalPlaylistUrl = `https://www.youtube.com/playlist?list=${encodeURIComponent(externalPlaylistId)}`;
  let exportedCount = 0;
  let attemptedCount = 0;
  const failedTracks = [];
  let rateLimited = false;
  let retryAfterSeconds = null;
  let writeError = null;
  let aggregateWaitedMs = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const item = entries[i];
    let itemDone = false;
    let retriedRateLimit = false;

    while (!itemDone) {
      try {
        await write(
          'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              snippet: {
                playlistId: externalPlaylistId,
                resourceId: { kind: 'youtube#video', videoId: item.external_id },
              },
            }),
            timeoutMs: WRITE_TIMEOUT_MS,
            operation: 'youtube.playlist_items.add',
          },
          PROVIDER
        );
        attemptedCount += 1;
        exportedCount += 1;
        itemDone = true;
      } catch (err) {
        if (err?.code === 'RATE_LIMITED' && err.retryAfterSeconds != null && !retriedRateLimit) {
          const waitMs = Math.max(0, Number(err.retryAfterSeconds) * 1000);
          if (aggregateWaitedMs + waitMs <= maxRetryBudgetMs) {
            retriedRateLimit = true;
            aggregateWaitedMs += waitMs;
            if (waitMs > 0) await sleep(waitMs);
            continue;
          }
        }

        // Never replay ambiguous failed POST writes (timeouts/5xx/network resets).
        attemptedCount += 1;
        const code = err?.code || 'UPSTREAM_ERROR';
        failedTracks.push({
          master_track_id: item.master_track_id,
          title: item.title,
          code,
        });
        writeError = err?.message || `YouTube failed while adding video (${code})`;

        const isFatalStop =
          code === 'RATE_LIMITED' ||
          code === 'QUOTA_EXCEEDED' ||
          code === 'TOKEN_EXPIRED' ||
          code === 'MISSING_SCOPE' ||
          code === 'TIMEOUT' ||
          code === 'NETWORK_ERROR';

        if (code === 'RATE_LIMITED' || code === 'QUOTA_EXCEEDED') {
          rateLimited = true;
          retryAfterSeconds = err?.retryAfterSeconds ?? null;
        }

        if (isFatalStop) {
          return {
            external_playlist_id: externalPlaylistId,
            external_playlist_url: externalPlaylistUrl,
            exported_count: exportedCount,
            attempted_count: attemptedCount,
            deferred_count: entries.length - i - 1,
            failed_tracks: failedTracks,
            rate_limited: rateLimited,
            retry_after_seconds: retryAfterSeconds,
            write_error: writeError,
          };
        }
        itemDone = true;
      }
    }
  }

  return {
    external_playlist_id: externalPlaylistId,
    external_playlist_url: externalPlaylistUrl,
    exported_count: exportedCount,
    attempted_count: attemptedCount,
    deferred_count: 0,
    failed_tracks: failedTracks,
    rate_limited: rateLimited,
    retry_after_seconds: retryAfterSeconds,
    write_error: writeError,
  };
}

module.exports = {
  provider: PROVIDER,
  isConfigured,
  isSearchConfigured,
  assertConfigured,
  getAuthorizationUrl,
  exchangeCode,
  refreshAccessToken,
  fetchUserProfile,
  revokeToken,
  searchTracks,
  searchTracksPage,
  searchChannels,
  searchCatalogPage,
  getChannelTracksPage,
  normalizeYouTubeChannelEntity,
  verifySource,
  extractYouTubeVideoId,
  listUserPlaylists,
  getPlaylistMetadata,
  fetchPlaylistTracksPage,
  fetchVideoViewCounts,
  fetchMusicChart,
  exportPlaylistTracks,
};
