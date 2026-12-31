const {
  ProviderError,
  normalizeProviderTrack,
  requestProviderJson,
  createPlaylistExportWriter,
} = require('./baseAdapter');

const PROVIDER = 'Spotify';
const SCOPES = 'user-library-read playlist-read-private playlist-modify-private';
const OAUTH_TIMEOUT_MS = 12_000;
const PROFILE_TIMEOUT_MS = 8_000;
const SEARCH_TIMEOUT_MS = 8_000;
const LIST_TIMEOUT_MS = 12_000;
const VERIFY_TIMEOUT_MS = 6_000;
const WRITE_TIMEOUT_MS = 15_000;
let appTokenCache = { token: null, expiresAt: 0 };

function getConfig() {
  return {
    clientId: (process.env.SPOTIFY_CLIENT_ID || '').trim(),
    clientSecret: (process.env.SPOTIFY_CLIENT_SECRET || '').trim(),
    redirectUri: (process.env.SPOTIFY_REDIRECT_URI || '').trim(),
  };
}

function isConfigured() {
  const { clientId, clientSecret, redirectUri } = getConfig();
  return Boolean(clientId && clientSecret && redirectUri);
}

function assertConfigured() {
  if (!isConfigured()) {
    throw new ProviderError(503, PROVIDER, 'NOT_CONFIGURED', 'Spotify OAuth is not configured');
  }
}

function getAuthorizationUrl(state, options = {}) {
  assertConfigured();
  const { clientId, redirectUri } = getConfig();
  const scope =
    options.action === 'export'
      ? 'user-library-read user-read-recently-played playlist-read-private playlist-modify-private'
      : 'user-library-read user-read-recently-played playlist-read-private';
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: options.scope || scope,
    state,
  });
  if (options.codeChallenge) {
    params.set('code_challenge_method', 'S256');
    params.set('code_challenge', options.codeChallenge);
  }
  return `https://accounts.spotify.com/authorize?${params.toString()}`;
}

async function exchangeCode(code, options = {}) {
  assertConfigured();
  const { clientId, clientSecret, redirectUri } = getConfig();
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
  });
  if (options.codeVerifier) {
    body.set('code_verifier', options.codeVerifier);
  }

  const data = await requestProviderJson(
    'https://accounts.spotify.com/api/token',
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      timeoutMs: OAUTH_TIMEOUT_MS,
      retry: false,
      operation: 'spotify.oauth.token_exchange',
    },
    PROVIDER
  );

  if (!data.access_token) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'Spotify did not return an access_token during oauth.token_exchange.',
      null,
      { recovery: 'Try connecting Spotify again.' }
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
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });

  const data = await requestProviderJson(
    'https://accounts.spotify.com/api/token',
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      timeoutMs: OAUTH_TIMEOUT_MS,
      retry: false,
      operation: 'spotify.oauth.token_refresh',
    },
    PROVIDER
  );

  if (!data.access_token) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'Spotify refresh did not return an access_token during oauth.token_refresh.',
      null,
      { recovery: 'Reconnect Spotify to refresh authorization.' }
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
    'https://api.spotify.com/v1/me',
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs: PROFILE_TIMEOUT_MS,
      operation: 'spotify.profile.get',
    },
    PROVIDER
  );
  const stableId = data.account_id || data.id;
  if (!stableId) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'Spotify profile response was missing an account identifier.',
      null,
      { recovery: 'Try connecting Spotify again.' }
    );
  }
  return { external_user_id: String(stableId) };
}

async function revokeToken() {
  return false; // Spotify OAuth tokens are disconnected locally
}

async function getAppAccessToken() {
  assertConfigured();
  if (appTokenCache.token && Date.now() < appTokenCache.expiresAt) {
    return appTokenCache.token;
  }
  const { clientId, clientSecret } = getConfig();
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const body = new URLSearchParams({ grant_type: 'client_credentials' });

  const data = await requestProviderJson(
    'https://accounts.spotify.com/api/token',
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      timeoutMs: OAUTH_TIMEOUT_MS,
      retry: false,
      operation: 'spotify.oauth.client_credentials',
    },
    PROVIDER
  );

  if (!data.access_token) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'Spotify app token response was missing an access_token.',
      null,
      { recovery: 'Check the Spotify client credentials configuration.' }
    );
  }
  const ttlMs = Math.max((Number(data.expires_in) || 3600) - 60, 60) * 1000;
  appTokenCache = { token: data.access_token, expiresAt: Date.now() + ttlMs };
  return appTokenCache.token;
}

async function searchTracksPage(query, limit = 5, options = {}) {
  assertConfigured();
  const token = options.accessToken || (await getAppAccessToken());
  // Spotify /v1/search caps limit at 10 per request (Feb 2026 API specification).
  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 10);
  const rawOffset = options.cursor != null ? Number(options.cursor) : Number(options.offset || 0);
  const safeOffset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.min(Math.floor(rawOffset), 50) : 0;
  const params = new URLSearchParams({
    q: query,
    type: 'track',
    limit: String(safeLimit),
  });
  if (safeOffset > 0) {
    params.set('offset', String(safeOffset));
  }

  const data = await requestProviderJson(
    `https://api.spotify.com/v1/search?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: options.signal,
      timeoutMs: SEARCH_TIMEOUT_MS,
      operation: 'spotify.search',
    },
    PROVIDER
  );

  const rawItems = data.tracks?.items || [];
  const items = rawItems.map((item) =>
    normalizeProviderTrack({
      provider: PROVIDER,
      external_id: item.id,
      title: item.name,
      artists: (item.artists || []).map((a) => a.name),
      album_title: item.album?.name || null,
      duration_ms: item.duration_ms,
      isrc: item.external_ids?.isrc || null,
      artwork_url: item.album?.images?.[0]?.url || null,
      canonical_url: item.external_urls?.spotify || `https://open.spotify.com/track/${item.id}`,
      embed_url: `https://open.spotify.com/embed/track/${item.id}`,
      playable: item.is_playable !== false,
    })
  );

  const nextOffset = safeOffset + rawItems.length;
  const hasMore = Boolean(data.tracks?.next) && rawItems.length > 0 && nextOffset <= 50;
  return {
    items,
    nextCursor: hasMore ? String(nextOffset) : null,
  };
}

async function searchTracks(query, limit = 5, options = {}) {
  const page = await searchTracksPage(query, limit, options);
  return page.items;
}

function extractSpotifyTrackId(externalTrackId, streamUri) {
  if (externalTrackId && /^[a-zA-Z0-9]{22}$/.test(externalTrackId)) {
    return externalTrackId;
  }
  if (typeof streamUri === 'string') {
    const m =
      streamUri.match(/spotify:track:([a-zA-Z0-9]{22})/) ||
      streamUri.match(/open\.spotify\.com\/track\/([a-zA-Z0-9]{22})/);
    if (m) return m[1];
  }
  return null;
}

async function verifySource(externalTrackId, streamUri, options = {}) {
  const trackId = extractSpotifyTrackId(externalTrackId, streamUri);
  const checked_at = new Date().toISOString();
  if (!trackId) {
    return {
      playable: false,
      reason: 'Invalid Spotify track ID format (expected 22-char Base62 ID)',
      canonical_url: null,
      embed_url: null,
      checked_at,
    };
  }

  const canonical_url = `https://open.spotify.com/track/${trackId}`;
  const embed_url = `https://open.spotify.com/embed/track/${trackId}`;

  if (!isConfigured() && !options.accessToken) {
    return {
      playable: false,
      reason: 'Spotify credentials not configured for live verification',
      canonical_url,
      embed_url,
      checked_at,
    };
  }

  const token = options.accessToken || (await getAppAccessToken());
  const data = await requestProviderJson(
    `https://api.spotify.com/v1/tracks/${trackId}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: options.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      operation: 'spotify.track.get',
    },
    PROVIDER
  );

  const playable = Boolean(data.id) && data.is_playable !== false;
  return {
    playable,
    reason: playable ? 'Verified playable on Spotify' : 'Track not playable in market/region',
    canonical_url: data.external_urls?.spotify || canonical_url,
    embed_url,
    checked_at,
    ...(data.name ? { title: String(data.name) } : {}),
    ...(Array.isArray(data.artists) ? { artists: data.artists.map((a) => a.name).filter(Boolean) } : {}),
    ...(Number.isFinite(Number(data.duration_ms)) ? { duration_ms: Number(data.duration_ms) } : {}),
    ...(data.external_ids?.isrc ? { isrc: String(data.external_ids.isrc) } : {}),
    ...(data.album?.images?.[0]?.url ? { artwork_url: data.album.images[0].url } : {}),
    ...(data.album?.name ? { album_title: String(data.album.name) } : {}),
  };
}

async function getPlaylistMetadata(accessToken, playlistId, options = {}) {
  const data = await requestProviderJson(
    `https://api.spotify.com/v1/playlists/${encodeURIComponent(playlistId)}?fields=id,name,description,snapshot_id`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: options.signal,
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'spotify.playlist.get',
    },
    PROVIDER
  );
  return {
    id: String(data.id || playlistId),
    title: typeof data.name === 'string' ? data.name : '',
    description: typeof data.description === 'string' ? data.description : '',
    snapshot_id: data.snapshot_id ? String(data.snapshot_id) : null,
  };
}

async function listUserPlaylists(accessToken, cursor = '0') {
  const offset = Math.max(Number(cursor) || 0, 0);
  const data = await requestProviderJson(
    `https://api.spotify.com/v1/me/playlists?limit=20&offset=${offset}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'spotify.playlists.list',
    },
    PROVIDER
  );
  const playlists = (data.items || []).map((p) => ({
    id: p.id,
    title: p.name,
    track_count: p.items?.total ?? p.tracks?.items?.total ?? p.tracks?.total ?? p.total_tracks ?? 0,
  }));
  if (offset === 0) {
    playlists.unshift(
      { id: '__spotify_recently_played__', title: 'Recently played', track_count: 50 },
      { id: '__spotify_saved_tracks__', title: 'Saved tracks (Liked Songs)', track_count: null }
    );
  }
  const nextOffset = offset + (data.items || []).length;
  const nextCursor = data.next ? String(nextOffset) : null;
  return { playlists, nextCursor };
}

function normalizeSpotifyTrack(item) {
  return normalizeProviderTrack({
    provider: PROVIDER,
    external_id: item.id,
    title: item.name,
    artists: (item.artists || []).map((a) => a.name),
    duration_ms: item.duration_ms,
    isrc: item.external_ids?.isrc || null,
    artwork_url: item.album?.images?.[0]?.url || null,
    canonical_url: item.external_urls?.spotify || `https://open.spotify.com/track/${item.id}`,
    embed_url: `https://open.spotify.com/embed/track/${item.id}`,
    playable: item.is_playable !== false,
  });
}

async function fetchSavedTracksPage(accessToken, cursor = '0', limit = 25) {
  const offset = Math.max(Number(cursor) || 0, 0);
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 50);
  const data = await requestProviderJson(
    `https://api.spotify.com/v1/me/tracks?limit=${safeLimit}&offset=${offset}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'spotify.saved_tracks.list',
    },
    PROVIDER
  );
  const items = (data.items || []).map((entry) => entry.track).filter((track) => track?.id).map(normalizeSpotifyTrack);
  return { items, nextCursor: data.next ? String(offset + (data.items || []).length) : null };
}

async function fetchRecentlyPlayedPage(accessToken, cursor = '', limit = 25) {
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 50);
  const params = new URLSearchParams({ limit: String(safeLimit) });
  if (cursor) params.set('before', cursor);
  const data = await requestProviderJson(
    `https://api.spotify.com/v1/me/player/recently-played?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'spotify.recently_played.list',
    },
    PROVIDER
  );
  const entries = data.items || [];
  const items = entries.map((entry) => entry.track).filter((track) => track?.id).map(normalizeSpotifyTrack);
  const nextCursor = entries.length >= safeLimit && entries[entries.length - 1]?.played_at
    ? String(new Date(entries[entries.length - 1].played_at).getTime())
    : null;
  return { items, nextCursor };
}

async function fetchPlaylistTracksPage(accessToken, playlistId, cursor = '0', limit = 25) {
  if (playlistId === '__spotify_saved_tracks__') return fetchSavedTracksPage(accessToken, cursor, limit);
  if (playlistId === '__spotify_recently_played__') return fetchRecentlyPlayedPage(accessToken, cursor, limit);
  const offset = Math.max(Number(cursor) || 0, 0);
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 50);
  const data = await requestProviderJson(
    `https://api.spotify.com/v1/playlists/${encodeURIComponent(playlistId)}/items?limit=${safeLimit}&offset=${offset}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'spotify.playlist_items.list',
    },
    PROVIDER
  );
  const items = (data.items || [])
    .map((entry) => entry.item || entry.track)
    .filter((t) => t && t.id)
    .map((t) =>
      normalizeProviderTrack({
        provider: PROVIDER,
        external_id: t.id,
        title: t.name,
        artists: (t.artists || []).map((a) => a.name),
        duration_ms: t.duration_ms,
        isrc: t.external_ids?.isrc || null,
        artwork_url: t.album?.images?.[0]?.url || null,
        canonical_url: t.external_urls?.spotify || `https://open.spotify.com/track/${t.id}`,
        embed_url: `https://open.spotify.com/embed/track/${t.id}`,
        playable: t.is_playable !== false,
      })
    );
  const nextCursor = data.next ? String(offset + (data.items || []).length) : null;
  return { items, nextCursor };
}

const MAX_EXPORT_CHUNK_SIZE = 100;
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

async function exportPlaylistTracks(accessToken, title, externalTrackItems, options = {}) {
  const entries = normalizeExportEntries(externalTrackItems);
  const write = createPlaylistExportWriter(accessToken, options.refreshAccessToken);
  const maxRetryBudgetMs = Number.isFinite(Number(options.maxRetryBudgetMs))
    ? Math.max(0, Number(options.maxRetryBudgetMs))
    : DEFAULT_MAX_RETRY_AFTER_BUDGET_MS;
  const created = await write(
    'https://api.spotify.com/v1/me/playlists',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: title, public: false }),
      timeoutMs: WRITE_TIMEOUT_MS,
      operation: 'spotify.playlists.create',
    },
    PROVIDER
  );

  if (!created?.id) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'Spotify did not return a playlist ID during playlist creation.',
      null,
      { operation: 'spotify.playlists.create', recovery: 'Retry the playlist export.' }
    );
  }

  const externalPlaylistId = String(created.id);
  const externalPlaylistUrl = `https://open.spotify.com/playlist/${encodeURIComponent(externalPlaylistId)}`;
  let exportedCount = 0;
  let attemptedCount = 0;
  let deferredCount = 0;
  const failedTracks = [];
  let rateLimited = false;
  let retryAfterSeconds = null;
  let writeError = null;
  let aggregateWaitedMs = 0;

  for (let offset = 0; offset < entries.length; offset += MAX_EXPORT_CHUNK_SIZE) {
    const chunk = entries.slice(offset, offset + MAX_EXPORT_CHUNK_SIZE);
    let chunkDone = false;
    let retriedRateLimit = false;

    while (!chunkDone) {
      try {
        await write(
          `https://api.spotify.com/v1/playlists/${encodeURIComponent(externalPlaylistId)}/items`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              uris: chunk.map((item) => `spotify:track:${item.external_id}`),
            }),
            timeoutMs: WRITE_TIMEOUT_MS,
            operation: 'spotify.playlist_items.add',
          },
          PROVIDER
        );
        attemptedCount += chunk.length;
        exportedCount += chunk.length;
        chunkDone = true;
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
        attemptedCount += chunk.length;
        const code = err?.code || 'UPSTREAM_ERROR';
        for (const item of chunk) {
          failedTracks.push({
            master_track_id: item.master_track_id,
            title: item.title,
            code,
          });
        }
        if (code === 'RATE_LIMITED' || code === 'QUOTA_EXCEEDED') {
          rateLimited = true;
          retryAfterSeconds = err?.retryAfterSeconds ?? null;
        }
        writeError = err?.message || `Spotify failed while adding tracks (${code})`;
        deferredCount = Math.max(0, entries.length - (offset + chunk.length));
        return {
          external_playlist_id: externalPlaylistId,
          external_playlist_url: externalPlaylistUrl,
          exported_count: exportedCount,
          attempted_count: attemptedCount,
          deferred_count: deferredCount,
          failed_tracks: failedTracks,
          rate_limited: rateLimited,
          retry_after_seconds: retryAfterSeconds,
          write_error: writeError,
        };
      }
    }
  }

  return {
    external_playlist_id: externalPlaylistId,
    external_playlist_url: externalPlaylistUrl,
    exported_count: exportedCount,
    attempted_count: attemptedCount,
    deferred_count: deferredCount,
    failed_tracks: failedTracks,
    rate_limited: rateLimited,
    retry_after_seconds: retryAfterSeconds,
    write_error: writeError,
  };
}

module.exports = {
  provider: PROVIDER,
  isConfigured,
  isSearchConfigured: isConfigured,
  assertConfigured,
  getAuthorizationUrl,
  exchangeCode,
  refreshAccessToken,
  fetchUserProfile,
  revokeToken,
  searchTracks,
  searchTracksPage,
  verifySource,
  extractSpotifyTrackId,
  listUserPlaylists,
  getPlaylistMetadata,
  fetchPlaylistTracksPage,
  exportPlaylistTracks,
};
