const {
  ProviderError,
  normalizeProviderTrack,
  normalizeArtworkUrl,
  requestProviderJson,
  createPlaylistExportWriter,
} = require('./baseAdapter');

const PROVIDER = 'Spotify';
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{22}$/;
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

function normalizeSpotifyArtistEntity(artist) {
  const id = String(artist?.id || '').trim();
  if (!SPOTIFY_ID_RE.test(id)) return null;
  const name = String(artist?.name || '').trim() || 'Unknown Artist';
  const canonicalUrl = artist?.external_urls?.spotify || `https://open.spotify.com/artist/${id}`;
  return {
    key: `${PROVIDER}:artist:${id}`,
    kind: 'artist',
    name,
    title: name,
    artists: [name],
    artist: name,
    artwork_url: normalizeArtworkUrl(artist?.images?.[0]?.url || null),
    provider: PROVIDER,
    providers: [PROVIDER],
    external_id: id,
    canonical_url: canonicalUrl,
    track_count: null,
    sources: [
      {
        provider: PROVIDER,
        kind: 'artist',
        external_id: id,
        canonical_url: canonicalUrl,
      },
    ],
  };
}

function normalizeSpotifyAlbumEntity(album) {
  const id = String(album?.id || '').trim();
  if (!SPOTIFY_ID_RE.test(id)) return null;
  const title = String(album?.name || '').trim() || 'Untitled Album';
  const artistNames = Array.isArray(album?.artists)
    ? album.artists.map((a) => String(a?.name || '').trim()).filter(Boolean)
    : [];
  const canonicalUrl = album?.external_urls?.spotify || `https://open.spotify.com/album/${id}`;
  const rawTotal = Number(album?.total_tracks);
  return {
    key: `${PROVIDER}:album:${id}`,
    kind: 'album',
    name: title,
    title,
    artists: artistNames,
    artist: artistNames[0] || null,
    artwork_url: normalizeArtworkUrl(album?.images?.[0]?.url || null),
    provider: PROVIDER,
    providers: [PROVIDER],
    external_id: id,
    canonical_url: canonicalUrl,
    track_count: Number.isInteger(rawTotal) && rawTotal >= 0 ? rawTotal : null,
    sources: [
      {
        provider: PROVIDER,
        kind: 'album',
        external_id: id,
        canonical_url: canonicalUrl,
      },
    ],
  };
}

function normalizeSpotifyAlbumTrack(item, albumMeta = {}) {
  return normalizeProviderTrack({
    provider: PROVIDER,
    external_id: item.id,
    title: item.name,
    artists: (item.artists || []).map((a) => a.name).filter(Boolean),
    album_title: item.album?.name || albumMeta.title || null,
    duration_ms: item.duration_ms,
    isrc: item.external_ids?.isrc || null,
    artwork_url: item.album?.images?.[0]?.url || albumMeta.artwork_url || null,
    canonical_url: item.external_urls?.spotify || `https://open.spotify.com/track/${item.id}`,
    embed_url: `https://open.spotify.com/embed/track/${item.id}`,
    playable: item.is_playable !== false,
  });
}

async function searchCatalogPage(query, limit = 5, options = {}) {
  assertConfigured();
  const token = options.accessToken || (await getAppAccessToken());
  // Spotify /v1/search caps limit at 10 per request (Feb 2026 API specification).
  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 10);
  const rawOffset = options.cursor != null ? Number(options.cursor) : Number(options.offset || 0);
  const safeOffset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.min(Math.floor(rawOffset), 50) : 0;
  const includeEntities = Boolean(options.includeEntities) && safeOffset === 0;
  const params = new URLSearchParams({
    q: query,
    type: includeEntities ? 'track,artist,album' : 'track',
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
  const items = rawItems
    .filter((item) => item && item.id && item.name)
    .map((item) =>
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

  const artists = includeEntities
    ? (data.artists?.items || []).map(normalizeSpotifyArtistEntity).filter(Boolean)
    : [];
  const albums = includeEntities
    ? (data.albums?.items || []).map(normalizeSpotifyAlbumEntity).filter(Boolean)
    : [];

  const nextOffset = safeOffset + rawItems.length;
  const hasMore = Boolean(data.tracks?.next) && rawItems.length > 0 && nextOffset <= 50;
  return {
    items,
    nextCursor: hasMore ? String(nextOffset) : null,
    artists,
    albums,
  };
}

async function searchTracksPage(query, limit = 5, options = {}) {
  const page = await searchCatalogPage(query, limit, { ...options, includeEntities: false });
  return {
    items: page.items,
    nextCursor: page.nextCursor,
  };
}

async function getAlbumTracksPage(albumId, options = {}) {
  const cleanId = String(albumId || '').trim();
  if (!SPOTIFY_ID_RE.test(cleanId)) {
    throw new ProviderError(400, PROVIDER, 'INVALID_ENTITY_ID', 'Invalid Spotify album ID');
  }
  if (!options.accessToken) assertConfigured();
  const token = options.accessToken || (await getAppAccessToken());
  const safeLimit = Math.min(Math.max(Number(options.limit) || 20, 1), 25);
  const rawOffset = options.cursor != null && options.cursor !== '' ? Number(options.cursor) : 0;
  const safeOffset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.min(Math.floor(rawOffset), 500) : 0;

  const albumData = await requestProviderJson(
    `https://api.spotify.com/v1/albums/${cleanId}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: options.signal,
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'spotify.album.get',
    },
    PROVIDER
  );

  const entity = normalizeSpotifyAlbumEntity({ ...albumData, id: albumData?.id || cleanId });
  const albumMeta = {
    title: entity?.title || albumData?.name || null,
    artwork_url: entity?.artwork_url || null,
  };

  let rawTracks = [];
  let nextCursor = null;

  if (safeOffset === 0 && Array.isArray(albumData?.tracks?.items) && albumData.tracks.items.length > 0) {
    rawTracks = albumData.tracks.items.slice(0, safeLimit);
    const total = Number(albumData.tracks?.total ?? albumData.total_tracks ?? rawTracks.length);
    const hasMore =
      (rawTracks.length < albumData.tracks.items.length) ||
      (safeOffset + rawTracks.length < total) ||
      Boolean(albumData.tracks?.next);
    if (hasMore && rawTracks.length > 0) {
      nextCursor = String(safeOffset + rawTracks.length);
    }
  } else {
    const params = new URLSearchParams({
      limit: String(safeLimit),
      offset: String(safeOffset),
    });
    const tracksData = await requestProviderJson(
      `https://api.spotify.com/v1/albums/${cleanId}/tracks?${params.toString()}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: options.signal,
        timeoutMs: LIST_TIMEOUT_MS,
        operation: 'spotify.album_tracks.list',
      },
      PROVIDER
    );
    rawTracks = tracksData?.items || [];
    const nextOffset = safeOffset + rawTracks.length;
    if (tracksData?.next && rawTracks.length > 0 && nextOffset <= 500) {
      nextCursor = String(nextOffset);
    }
  }

  const tracks = rawTracks
    .filter((item) => item && item.id && item.name)
    .map((item) => normalizeSpotifyAlbumTrack(item, albumMeta));

  return {
    entity,
    tracks,
    albums: [],
    next_cursor: nextCursor,
    availability: {
      status: 'available',
      reason: null,
      retry_after_seconds: null,
      recovery: '',
    },
  };
}

async function getArtistCatalog(artistId, options = {}) {
  const cleanId = String(artistId || '').trim();
  if (!SPOTIFY_ID_RE.test(cleanId)) {
    throw new ProviderError(400, PROVIDER, 'INVALID_ENTITY_ID', 'Invalid Spotify artist ID');
  }
  if (!options.accessToken) assertConfigured();
  const token = options.accessToken || (await getAppAccessToken());
  const safeLimit = Math.min(Math.max(Number(options.limit) || 20, 1), 25);

  const artistData = await requestProviderJson(
    `https://api.spotify.com/v1/artists/${cleanId}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: options.signal,
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'spotify.artist.get',
    },
    PROVIDER
  );

  const entity = normalizeSpotifyArtistEntity({ ...artistData, id: artistData?.id || cleanId });

  const [albumsOutcome, topTracksOutcome] = await Promise.allSettled([
    requestProviderJson(
      `https://api.spotify.com/v1/artists/${cleanId}/albums?include_groups=album,single&limit=10`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: options.signal,
        timeoutMs: LIST_TIMEOUT_MS,
        operation: 'spotify.artist_albums.list',
      },
      PROVIDER
    ),
    requestProviderJson(
      `https://api.spotify.com/v1/artists/${cleanId}/top-tracks`,
      {
        headers: { Authorization: `Bearer ${token}` },
        signal: options.signal,
        timeoutMs: LIST_TIMEOUT_MS,
        operation: 'spotify.artist_top_tracks.list',
      },
      PROVIDER
    ),
  ]);

  const seenAlbums = new Set();
  const albums = [];
  if (albumsOutcome.status === 'fulfilled') {
    for (const rawAlbum of albumsOutcome.value?.items || []) {
      const normalized = normalizeSpotifyAlbumEntity(rawAlbum);
      if (normalized && !seenAlbums.has(normalized.external_id)) {
        seenAlbums.add(normalized.external_id);
        albums.push(normalized);
      }
    }
  }

  let tracks = [];
  let availability = {
    status: 'available',
    reason: null,
    retry_after_seconds: null,
    recovery: '',
  };

  if (topTracksOutcome.status === 'fulfilled' && Array.isArray(topTracksOutcome.value?.tracks) && topTracksOutcome.value.tracks.length > 0) {
    tracks = topTracksOutcome.value.tracks
      .filter((t) => t && t.id && t.name)
      .slice(0, safeLimit)
      .map((t) => normalizeSpotifyAlbumTrack(t));
  } else {
    const topErr = topTracksOutcome.status === 'rejected' ? topTracksOutcome.reason : null;
    const isTransientLimit = topErr && ['RATE_LIMITED', 'QUOTA_EXCEEDED', 'TIMEOUT'].includes(topErr.code);

    if (!isTransientLimit && albums.length > 0) {
      const sampleAlbums = albums.slice(0, 2);
      const albumTrackOutcomes = await Promise.allSettled(
        sampleAlbums.map((alb) =>
          requestProviderJson(
            `https://api.spotify.com/v1/albums/${alb.external_id}/tracks?limit=10`,
            {
              headers: { Authorization: `Bearer ${token}` },
              signal: options.signal,
              timeoutMs: LIST_TIMEOUT_MS,
              operation: 'spotify.album_tracks.list',
            },
            PROVIDER
          ).then((data) => ({ album: alb, items: data?.items || [] }))
        )
      );

      const seenTracks = new Set();
      for (const outcome of albumTrackOutcomes) {
        if (outcome.status !== 'fulfilled') continue;
        const { album, items } = outcome.value;
        for (const item of items) {
          if (!item?.id || !item?.name || seenTracks.has(item.id)) continue;
          seenTracks.add(item.id);
          tracks.push(normalizeSpotifyAlbumTrack(item, { title: album.title, artwork_url: album.artwork_url }));
          if (tracks.length >= safeLimit) break;
        }
        if (tracks.length >= safeLimit) break;
      }

      if (tracks.length > 0) {
        availability = {
          status: topErr ? 'partial' : 'available',
          reason: topErr ? 'Spotify top-tracks is restricted; showing tracks from official artist releases.' : null,
          retry_after_seconds: null,
          recovery: '',
        };
      } else if (topErr) {
        availability = {
          status: 'partial',
          reason: topErr.message || 'Spotify artist tracks are currently restricted.',
          retry_after_seconds: topErr.retryAfterSeconds ?? null,
          recovery: topErr.recovery || '',
        };
      }
    } else if (topErr) {
      let status = 'error';
      if (topErr.code === 'RATE_LIMITED') status = 'rate_limited';
      else if (topErr.code === 'QUOTA_EXCEEDED') status = 'quota_exceeded';
      else if (topErr.code === 'TIMEOUT') status = 'timeout';
      else if (['ACCESS_DENIED', 'ACCOUNT_NOT_ALLOWED', 'MISSING_SCOPE', 'PROVIDER_NOT_ENABLED'].includes(topErr.code)) {
        status = 'forbidden';
      }
      availability = {
        status: albums.length > 0 && status === 'forbidden' ? 'partial' : status,
        reason: topErr.message || 'Spotify artist tracks could not be loaded.',
        retry_after_seconds: topErr.retryAfterSeconds ?? null,
        recovery: topErr.recovery || '',
      };
    }
  }

  return {
    entity,
    tracks,
    albums,
    next_cursor: null,
    availability,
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

async function fetchRecentlyPlayedHistoryPage(accessToken, { limit = 50, after = null, before = null } = {}) {
  if (after != null && before != null) throw new TypeError('Use one Spotify history cursor');
  const params = new URLSearchParams({ limit: String(Math.min(Math.max(Math.trunc(Number(limit)) || 50, 1), 50)) });
  if (after != null) params.set('after', String(after));
  if (before != null) params.set('before', String(before));
  const data = await requestProviderJson(
    `https://api.spotify.com/v1/me/player/recently-played?${params}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeoutMs: LIST_TIMEOUT_MS, retry: false, operation: 'spotify.history.recently_played',
    },
    PROVIDER
  );
  return {
    items: (data.items || []).map(entry => ({
      track_id: entry?.track?.id, title: entry?.track?.name,
      artists: (entry?.track?.artists || []).map(artist => artist?.name),
      played_at: entry?.played_at, is_local: Boolean(entry?.track?.is_local || entry?.is_local),
      is_episode: ['episode', 'chapter', 'audiobook'].includes(entry?.track?.type),
    })),
    cursors: data.cursors ?? null, next: data.next ?? null,
  };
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
  searchCatalogPage,
  getAlbumTracksPage,
  getArtistCatalog,
  normalizeSpotifyArtistEntity,
  normalizeSpotifyAlbumEntity,
  verifySource,
  extractSpotifyTrackId,
  listUserPlaylists,
  getPlaylistMetadata,
  fetchPlaylistTracksPage,
  fetchRecentlyPlayedHistoryPage,
  exportPlaylistTracks,
};
