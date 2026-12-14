const {
  ProviderError,
  normalizeProviderTrack,
  requestProviderJson,
} = require('./baseAdapter');

const PROVIDER = 'Spotify';
const SCOPES = 'user-library-read playlist-read-private playlist-modify-private';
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
      ? 'playlist-read-private playlist-modify-private playlist-modify-public'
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
    },
    PROVIDER
  );

  if (!data.access_token) {
    throw new ProviderError(502, PROVIDER, 'UPSTREAM_ERROR', 'Spotify did not return an access_token');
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
    },
    PROVIDER
  );

  if (!data.access_token) {
    throw new ProviderError(502, PROVIDER, 'UPSTREAM_ERROR', 'Spotify refresh did not return an access_token');
  }

  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || refreshToken,
    expires_in: Number(data.expires_in) || 3600,
  };
}

async function fetchUserProfile(accessToken) {
  const data = await requestProviderJson(
    'https://api.spotify.com/v1/me',
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
    PROVIDER
  );
  if (!data.id) {
    throw new ProviderError(502, PROVIDER, 'UPSTREAM_ERROR', 'Spotify profile missing id');
  }
  return { external_user_id: String(data.id) };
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
    },
    PROVIDER
  );

  if (!data.access_token) {
    throw new ProviderError(502, PROVIDER, 'UPSTREAM_ERROR', 'Spotify app token unavailable');
  }
  const ttlMs = Math.max((Number(data.expires_in) || 3600) - 60, 60) * 1000;
  appTokenCache = { token: data.access_token, expiresAt: Date.now() + ttlMs };
  return appTokenCache.token;
}

async function searchTracks(query, limit = 5, options = {}) {
  assertConfigured();
  const token = options.accessToken || (await getAppAccessToken());
  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 10);
  const params = new URLSearchParams({
    q: query,
    type: 'track',
    limit: String(safeLimit),
  });

  const data = await requestProviderJson(
    `https://api.spotify.com/v1/search?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: options.signal,
    },
    PROVIDER
  );

  const items = data.tracks?.items || [];
  return items.map((item) =>
    normalizeProviderTrack({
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
    })
  );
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
  };
}

async function listUserPlaylists(accessToken, cursor = '0') {
  const offset = Math.max(Number(cursor) || 0, 0);
  const data = await requestProviderJson(
    `https://api.spotify.com/v1/me/playlists?limit=20&offset=${offset}`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
    PROVIDER
  );
  const playlists = (data.items || []).map((p) => ({
    id: p.id,
    title: p.name,
    track_count: p.tracks?.total ?? p.tracks?.items?.total ?? p.total_tracks ?? p.items?.total ?? 0,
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
    { headers: { Authorization: `Bearer ${accessToken}` } },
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
    { headers: { Authorization: `Bearer ${accessToken}` } },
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
    { headers: { Authorization: `Bearer ${accessToken}` } },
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

async function exportPlaylistTracks(accessToken, title, externalTrackIds) {
  const profile = await fetchUserProfile(accessToken);
  const created = await requestProviderJson(
    `https://api.spotify.com/v1/users/${encodeURIComponent(profile.external_user_id)}/playlists`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: title, public: false }),
    },
    PROVIDER
  );
  if (externalTrackIds.length > 0) {
    await requestProviderJson(
      `https://api.spotify.com/v1/playlists/${encodeURIComponent(created.id)}/items`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          uris: externalTrackIds.map((id) => `spotify:track:${id}`),
        }),
      },
      PROVIDER
    );
  }
  return { external_playlist_id: created.id, exported_count: externalTrackIds.length };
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
  verifySource,
  extractSpotifyTrackId,
  listUserPlaylists,
  fetchPlaylistTracksPage,
  exportPlaylistTracks,
};
