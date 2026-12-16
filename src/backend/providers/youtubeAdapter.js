const {
  ProviderError,
  normalizeProviderTrack,
  requestProviderJson,
} = require('./baseAdapter');

const PROVIDER = 'YouTube';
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

async function searchTracks(query, limit = 5, options = {}) {
  const apiKey = getApiKey();
  if (!apiKey && !options.accessToken) {
    throw new ProviderError(503, PROVIDER, 'NOT_CONFIGURED', 'YouTube search API key is not configured');
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 10);
  const searchParams = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    videoCategoryId: '10',
    maxResults: String(safeLimit),
    q: query,
  });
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
    return [];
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

  return (videosData.items || []).map((v) =>
    normalizeProviderTrack({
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
    })
  );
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
    part: 'status,contentDetails',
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

async function exportPlaylistTracks(accessToken, title, externalVideoIds) {
  const created = await requestProviderJson(
    'https://www.googleapis.com/youtube/v3/playlists?part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        snippet: { title },
        status: { privacyStatus: 'private' },
      }),
      timeoutMs: WRITE_TIMEOUT_MS,
      retry: false,
      operation: 'youtube.playlists.create',
    },
    PROVIDER
  );

  for (const videoId of externalVideoIds) {
    await requestProviderJson(
      'https://www.googleapis.com/youtube/v3/playlistItems?part=snippet',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          snippet: {
            playlistId: created.id,
            resourceId: { kind: 'youtube#video', videoId },
          },
        }),
        timeoutMs: WRITE_TIMEOUT_MS,
        retry: false,
        operation: 'youtube.playlist_items.add',
      },
      PROVIDER
    );
  }
  return { external_playlist_id: created.id, exported_count: externalVideoIds.length };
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
  verifySource,
  extractYouTubeVideoId,
  listUserPlaylists,
  fetchPlaylistTracksPage,
  exportPlaylistTracks,
};
