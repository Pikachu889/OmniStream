const {
  ProviderError,
  normalizeCanonicalGenre,
  normalizeProviderTrack,
  requestProviderJson,
} = require('./baseAdapter');

const PROVIDER = 'SoundCloud';
const SOUNDCLOUD_UA =
  'OmniStream/1.0 (+https://omnistream.local; personal music catalog aggregator)';
const OAUTH_TIMEOUT_MS = 12_000;
const PROFILE_TIMEOUT_MS = 8_000;
const SEARCH_TIMEOUT_MS = 8_000;
const LIST_TIMEOUT_MS = 12_000;
const VERIFY_TIMEOUT_MS = 6_000;
const WRITE_TIMEOUT_MS = 15_000;
const PLAY_COUNT_MAX_CONCURRENCY = 3;
let appTokenCache = { token: null, expiresAt: 0 };
let activePlayCountRequests = 0;
const playCountWaitQueue = [];

function acquirePlayCountSlot(signal) {
  if (activePlayCountRequests < PLAY_COUNT_MAX_CONCURRENCY) {
    activePlayCountRequests += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const waiter = {
      resolve: () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      },
    };
    const onAbort = () => {
      const idx = playCountWaitQueue.indexOf(waiter);
      if (idx !== -1) playCountWaitQueue.splice(idx, 1);
      reject(new Error('aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    playCountWaitQueue.push(waiter);
  });
}

function releasePlayCountSlot() {
  if (playCountWaitQueue.length > 0) {
    const next = playCountWaitQueue.shift();
    next.resolve();
  } else {
    activePlayCountRequests = Math.max(0, activePlayCountRequests - 1);
  }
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

function getConfig() {
  return {
    clientId: (process.env.SOUNDCLOUD_CLIENT_ID || '').trim(),
    clientSecret: (process.env.SOUNDCLOUD_CLIENT_SECRET || '').trim(),
    redirectUri: (process.env.SOUNDCLOUD_REDIRECT_URI || '').trim(),
  };
}

function isConfigured() {
  const { clientId, clientSecret, redirectUri } = getConfig();
  return Boolean(clientId && clientSecret && redirectUri);
}

function assertConfigured() {
  if (!isConfigured()) {
    throw new ProviderError(503, PROVIDER, 'NOT_CONFIGURED', 'SoundCloud OAuth is not configured');
  }
}

function getAuthorizationUrl(state, options = {}) {
  assertConfigured();
  const { clientId, redirectUri } = getConfig();
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    state,
  });
  if (options.codeChallenge) {
    params.set('code_challenge_method', 'S256');
    params.set('code_challenge', options.codeChallenge);
  }
  return `https://secure.soundcloud.com/authorize?${params.toString()}`;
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
    'https://secure.soundcloud.com/oauth/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      timeoutMs: OAUTH_TIMEOUT_MS,
      retry: false,
      operation: 'soundcloud.oauth.token_exchange',
    },
    PROVIDER
  );

  if (!data.access_token) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'SoundCloud did not return an access_token during oauth.token_exchange.',
      null,
      { recovery: 'Try connecting SoundCloud again.' }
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
    'https://secure.soundcloud.com/oauth/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      timeoutMs: OAUTH_TIMEOUT_MS,
      retry: false,
      operation: 'soundcloud.oauth.token_refresh',
    },
    PROVIDER
  );

  if (!data.access_token) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'SoundCloud refresh did not return an access_token during oauth.token_refresh.',
      null,
      { recovery: 'Reconnect SoundCloud to refresh authorization.' }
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
    'https://api.soundcloud.com/me',
    {
      headers: { Authorization: `OAuth ${accessToken}` },
      timeoutMs: PROFILE_TIMEOUT_MS,
      operation: 'soundcloud.profile.get',
    },
    PROVIDER
  );
  if (data.id == null) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'SoundCloud profile response was missing an id.',
      null,
      { recovery: 'Try connecting SoundCloud again.' }
    );
  }
  return { external_user_id: String(data.id) };
}

async function revokeToken() {
  return false;
}

async function getAppAccessToken() {
  assertConfigured();
  if (appTokenCache.token && Date.now() < appTokenCache.expiresAt) {
    return appTokenCache.token;
  }
  const { clientId, clientSecret } = getConfig();
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    grant_type: 'client_credentials',
  });

  const data = await requestProviderJson(
    'https://secure.soundcloud.com/oauth/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      timeoutMs: OAUTH_TIMEOUT_MS,
      retry: false,
      operation: 'soundcloud.oauth.client_credentials',
    },
    PROVIDER
  );

  if (!data.access_token) {
    throw new ProviderError(
      502,
      PROVIDER,
      'INVALID_RESPONSE',
      'SoundCloud app token response was missing an access_token.',
      null,
      { recovery: 'Check the SoundCloud client credentials configuration.' }
    );
  }
  const ttlMs = Math.max((Number(data.expires_in) || 3600) - 60, 60) * 1000;
  appTokenCache = { token: data.access_token, expiresAt: Date.now() + ttlMs };
  return appTokenCache.token;
}

// Scraping fallback: works without OAuth credentials by reading SoundCloud's
// public pages. Unofficial and fragile — markup/hydration changes can break it.
// Disable entirely with SOUNDCLOUD_SCRAPE_ENABLED=false.
function isScrapeEnabled() {
  return String(process.env.SOUNDCLOUD_SCRAPE_ENABLED || 'true').toLowerCase() !== 'false';
}

function isSearchConfigured() {
  return isConfigured() || isScrapeEnabled();
}

async function fetchProviderText(url, options = {}) {
  const signal = options.signal || AbortSignal.timeout(8000);
  let res;
  try {
    res = await fetch(url, {
      ...options,
      signal,
      headers: {
        'User-Agent': SOUNDCLOUD_UA,
        Accept: 'text/html,application/xhtml+xml',
        ...(options.headers || {}),
      },
    });
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new ProviderError(504, PROVIDER, 'TIMEOUT', 'SoundCloud scrape timed out');
    }
    throw new ProviderError(502, PROVIDER, 'NETWORK_ERROR', 'SoundCloud unreachable');
  }
  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after')) || 60;
    throw new ProviderError(429, PROVIDER, 'RATE_LIMITED', `SoundCloud rate limit; retry after ${retryAfter}s`, retryAfter);
  }
  if (res.status === 403 || res.status === 503) {
    throw new ProviderError(502, PROVIDER, 'SCRAPE_BLOCKED', `SoundCloud blocked scraping (HTTP ${res.status})`);
  }
  if (!res.ok) {
    throw new ProviderError(502, PROVIDER, 'UPSTREAM_ERROR', `SoundCloud scrape failed (HTTP ${res.status})`);
  }
  return res.text();
}

function extractHydrationPayload(html) {
  const marker = html.indexOf('__sc_hydration');
  if (marker === -1) return null;
  const start = html.indexOf('[', marker);
  const end = html.indexOf('</script>', start);
  if (start === -1 || end === -1) return null;
  let raw = html.slice(start, end).trim();
  if (raw.endsWith(';')) raw = raw.slice(0, -1);
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function isSoundCloudTrackEntity(obj) {
  if (!obj || typeof obj !== 'object') return false;
  const kind = obj.kind || obj.hydratable;
  if (kind && kind !== 'sound') return false;
  return (
    typeof obj.permalink_url === 'string' &&
    /soundcloud\.com\//.test(obj.permalink_url) &&
    typeof obj.title === 'string' &&
    obj.title.length > 0 &&
    (obj.user || obj.username) &&
    typeof obj.duration === 'number'
  );
}

function collectTrackEntities(node, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectTrackEntities(item, out);
    return out;
  }
  if (!node || typeof node !== 'object') return out;
  if (isSoundCloudTrackEntity(node)) {
    out.push(node.data && typeof node.data === 'object' ? node.data : node);
    return out;
  }
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') collectTrackEntities(value, out);
  }
  return out;
}

async function fetchOEmbed(permalink) {
  const url = `https://soundcloud.com/oembed?format=json&url=${encodeURIComponent(permalink)}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': SOUNDCLOUD_UA },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new ProviderError(502, PROVIDER, 'UPSTREAM_ERROR', `SoundCloud oEmbed failed (HTTP ${res.status})`);
  }
  return res.json();
}

// Scrapes SoundCloud's public search page. Returns [] on empty results;
// throws ProviderError on blocking/network/markup failures (never fake data).
async function scrapeSearchTracks(query, limit, options = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 10);
  const searchUrl = `https://soundcloud.com/search?q=${encodeURIComponent(query)}`;
  const html = await fetchProviderText(searchUrl, { signal: options.signal });

  const hydration = extractHydrationPayload(html);
  const entities = hydration ? collectTrackEntities(hydration) : [];
  const seen = new Set();
  const tracks = [];

  for (const t of entities) {
    const permalink = String(t.permalink_url || '');
    if (!permalink || seen.has(permalink)) continue;
    seen.add(permalink);
    tracks.push({
      ...normalizeProviderTrack({
        provider: PROVIDER,
        external_id: String(t.id ?? permalink),
        title: t.title || 'Untitled Track',
        artists: t.user?.username ? [t.user.username] : [],
        duration_ms: Number(t.duration) || 0,
        isrc: t.isrc || null,
        artwork_url: t.artwork_url || null,
        canonical_url: permalink,
        embed_url: `https://w.soundcloud.com/player/?url=${encodeURIComponent(permalink)}&color=%2310b981&auto_play=false`,
        playable: t.streamable !== false,
      }),
      metadata_source: 'scrape',
    });
    if (tracks.length >= safeLimit) return tracks;
  }

  if (tracks.length > 0) return tracks;

  // Fallback: extract permalinks from raw HTML and enrich via official oEmbed
  const permalinkRe = /https:\/\/soundcloud\.com\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+/g;
  const permalinks = [...new Set(html.match(permalinkRe) || [])].slice(0, safeLimit);
  for (const permalink of permalinks) {
    try {
      const oembed = await fetchOEmbed(permalink);
      if (!oembed) continue;
      tracks.push({
        ...normalizeProviderTrack({
          provider: PROVIDER,
          external_id: permalink,
          title: oembed.title || 'Untitled Track',
          artists: oembed.author_name ? [oembed.author_name] : [],
          duration_ms: 0,
          artwork_url: oembed.thumbnail_url || null,
          canonical_url: permalink,
          embed_url: `https://w.soundcloud.com/player/?url=${encodeURIComponent(permalink)}&color=%2310b981&auto_play=false`,
          playable: true,
        }),
        metadata_source: 'scrape',
      });
    } catch {
      // Skip permalinks whose oEmbed lookup fails; keep remaining results
    }
    if (tracks.length >= safeLimit) break;
  }
  return tracks;
}

async function searchTracksPage(query, limit = 5, options = {}) {
  if (!isConfigured() && !options.accessToken) {
    if (options.officialOnly || !isScrapeEnabled()) {
      throw new ProviderError(503, PROVIDER, 'NOT_CONFIGURED', 'SoundCloud credentials not configured and scraping disabled');
    }
    const scraped = await scrapeSearchTracks(query, limit, options);
    return { items: scraped, nextCursor: null };
  }
  const token = options.accessToken || (await getAppAccessToken());
  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 20);
  const rawOffset = options.cursor != null ? Number(options.cursor) : Number(options.offset || 0);
  const safeOffset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.min(Math.floor(rawOffset), 50) : 0;
  const params = new URLSearchParams({
    q: query,
    access: 'playable',
    limit: String(safeLimit),
  });
  if (safeOffset > 0) {
    params.set('offset', String(safeOffset));
  }

  const data = await requestProviderJson(
    `https://api.soundcloud.com/tracks?${params.toString()}`,
    {
      headers: { Authorization: `OAuth ${token}` },
      signal: options.signal,
      timeoutMs: SEARCH_TIMEOUT_MS,
      operation: 'soundcloud.search',
    },
    PROVIDER
  );

  const rawItems = Array.isArray(data) ? data : data.collection || [];
  const items = rawItems.map((t) => {
    const canonical = t.permalink_url || null;
    const genreName = normalizeCanonicalGenre(t.genre);
    return normalizeProviderTrack({
      provider: PROVIDER,
      external_id: String(t.id),
      title: t.title || 'Untitled Track',
      artists: t.user?.username ? [t.user.username] : [],
      duration_ms: Number(t.duration) || 0,
      isrc: t.isrc || null,
      artwork_url: t.artwork_url || null,
      canonical_url: canonical,
      embed_url: canonical
        ? `https://w.soundcloud.com/player/?url=${encodeURIComponent(canonical)}`
        : null,
      playable: t.access === 'playable' || t.streamable !== false,
      ...(genreName
        ? { genre_name: genreName, genre_source: 'provider', genre_reference: t.id != null ? `sc:${t.id}` : null }
        : {}),
    });
  });

  const nextOffset = safeOffset + rawItems.length;
  const hasMore = Boolean(data?.next_href) && rawItems.length > 0 && nextOffset <= 50;
  return {
    items,
    nextCursor: hasMore ? String(nextOffset) : null,
  };
}

async function searchTracks(query, limit = 5, options = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 5, 1), 10);
  const page = await searchTracksPage(query, safeLimit, options);
  return page.items;
}

function extractSoundCloudUrl(streamUri) {
  if (typeof streamUri === 'string' && /^https:\/\/(www\.)?soundcloud\.com\/.+/.test(streamUri)) {
    return streamUri;
  }
  return null;
}

async function verifySource(externalTrackId, streamUri, options = {}) {
  const canonical_url = extractSoundCloudUrl(streamUri);
  const checked_at = new Date().toISOString();
  if (!canonical_url) {
    return {
      playable: false,
      reason: 'Invalid SoundCloud permalink URL',
      canonical_url: null,
      embed_url: null,
      checked_at,
    };
  }

  const embed_url = `https://w.soundcloud.com/player/?url=${encodeURIComponent(canonical_url)}&color=%2310b981&auto_play=false`;

  if (!isConfigured() && !options.accessToken) {
    if (options.officialOnly) {
      return {
        playable: false,
        reason: 'Official SoundCloud credentials not configured',
        canonical_url,
        embed_url: null,
        checked_at,
      };
    }
    if (isScrapeEnabled()) {
      // Verify via SoundCloud's official oEmbed endpoint (no auth required)
      try {
        const oembed = await fetchOEmbed(canonical_url);
        return {
          playable: Boolean(oembed),
          reason: oembed
            ? 'Verified embeddable via SoundCloud oEmbed (scraped metadata)'
            : 'SoundCloud track not found via oEmbed',
          canonical_url,
          embed_url: oembed ? embed_url : null,
          checked_at,
        };
      } catch (err) {
        return {
          playable: false,
          reason: `SoundCloud verification failed: ${err.message}`,
          canonical_url,
          embed_url,
          checked_at,
        };
      }
    }
    return {
      playable: false,
      reason: 'SoundCloud credentials not configured and scraping disabled',
      canonical_url,
      embed_url,
      checked_at,
    };
  }

  const token = options.accessToken || (await getAppAccessToken());
  const data = await requestProviderJson(
    `https://api.soundcloud.com/tracks/${encodeURIComponent(externalTrackId)}`,
    {
      headers: { Authorization: `OAuth ${token}` },
      signal: options.signal,
      timeoutMs: VERIFY_TIMEOUT_MS,
      operation: 'soundcloud.track.get',
    },
    PROVIDER
  );

  const playable = Boolean(data.id) && (data.access === 'playable' || data.streamable !== false);
  const genreName = normalizeCanonicalGenre(data.genre);
  return {
    playable,
    reason: playable ? 'Verified playable on SoundCloud' : 'Track not playable/embeddable on SoundCloud',
    canonical_url: data.permalink_url || canonical_url,
    embed_url,
    checked_at,
    ...(data.title ? { title: String(data.title) } : {}),
    ...(data.user?.username ? { artists: [String(data.user.username)] } : {}),
    ...(Number.isFinite(Number(data.duration)) ? { duration_ms: Number(data.duration) } : {}),
    ...(data.artwork_url ? { artwork_url: data.artwork_url } : {}),
    ...(genreName
      ? {
          genre_name: genreName,
          genre_source: 'provider',
          genre_reference: data.id != null ? `sc:${data.id}` : `sc:${externalTrackId}`,
        }
      : {}),
  };
}

async function fetchTrackPlayCounts(externalIds = [], options = {}) {
  const results = new Map();
  const missingIds = new Set();
  const failedIds = new Set();
  const rateLimitedIds = new Set();

  // Strictly official SoundCloud API only; never scrape play counts.
  if (!isConfigured() && !options.accessToken) {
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
    (Array.isArray(externalIds) ? externalIds : [])
      .map((id) => String(id || '').trim())
      .filter((id) => /^\d+$/.test(id))
  )].slice(0, 50);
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

  let token;
  try {
    token = options.accessToken || (await getAppAccessToken());
  } catch (err) {
    const isRateLimited =
      err?.code === 'RATE_LIMITED'
      || err?.code === 'QUOTA_EXCEEDED'
      || err?.statusCode === 429;
    const retryAfterSeconds =
      isRateLimited && err?.retryAfterSeconds != null && Number.isFinite(Number(err.retryAfterSeconds)) && Number(err.retryAfterSeconds) > 0
        ? Math.ceil(Number(err.retryAfterSeconds))
        : null;
    for (const id of uniqueIds) {
      if (isRateLimited) rateLimitedIds.add(id);
      else failedIds.add(id);
    }
    return attachPlayCountMeta(results, {
      ok: false,
      rateLimited: isRateLimited,
      retryAfterSeconds,
      missingIds,
      failedIds,
      rateLimitedIds,
    });
  }

  const asOf = new Date().toISOString();
  let ok = true;
  let rateLimited = false;
  let retryAfterSeconds = null;
  let nextIndex = 0;
  const startedIds = new Set();

  const workerCount = Math.min(PLAY_COUNT_MAX_CONCURRENCY, uniqueIds.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (!rateLimited && !options.signal?.aborted) {
      const currentIdx = nextIndex;
      if (currentIdx >= uniqueIds.length) break;
      nextIndex += 1;
      const trackId = uniqueIds[currentIdx];

      let slotAcquired = false;
      try {
        await acquirePlayCountSlot(options.signal);
        slotAcquired = true;
        if (rateLimited) {
          rateLimitedIds.add(trackId);
          break;
        }
        startedIds.add(trackId);
        const data = await requestProviderJson(
          `https://api.soundcloud.com/tracks/${encodeURIComponent(trackId)}`,
          {
            headers: { Authorization: `OAuth ${token}` },
            signal: options.signal,
            timeoutMs: VERIFY_TIMEOUT_MS,
            retry: false,
            operation: 'soundcloud.track.get',
          },
          PROVIDER
        );
        const count = data?.playback_count;
        if (count != null && /^\d+$/.test(String(count).trim())) {
          results.set(trackId, {
            provider: PROVIDER,
            external_id: trackId,
            kind: 'plays',
            value: String(count).trim(),
            as_of: asOf,
          });
        } else {
          missingIds.add(trackId);
        }
      } catch (err) {
        if (err?.code === 'NOT_FOUND' || err?.upstreamStatus === 404) {
          missingIds.add(trackId);
        } else if (
          err?.code === 'RATE_LIMITED'
          || err?.code === 'QUOTA_EXCEEDED'
          || err?.statusCode === 429
        ) {
          rateLimited = true;
          ok = false;
          rateLimitedIds.add(trackId);
          if (err?.retryAfterSeconds != null && Number.isFinite(Number(err.retryAfterSeconds)) && Number(err.retryAfterSeconds) > 0) {
            retryAfterSeconds = Math.max(retryAfterSeconds || 0, Math.ceil(Number(err.retryAfterSeconds)));
          }
          break;
        } else {
          ok = false;
          failedIds.add(trackId);
        }
      } finally {
        if (slotAcquired) releasePlayCountSlot();
      }
    }
  });

  await Promise.allSettled(workers);

  for (const id of uniqueIds) {
    if (!results.has(id) && !missingIds.has(id) && !failedIds.has(id) && !rateLimitedIds.has(id)) {
      if (rateLimited) {
        rateLimitedIds.add(id);
      } else if (!startedIds.has(id)) {
        ok = false;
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

async function listUserPlaylists(accessToken) {
  const data = await requestProviderJson(
    'https://api.soundcloud.com/me/playlists?limit=20',
    {
      headers: { Authorization: `OAuth ${accessToken}` },
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'soundcloud.playlists.list',
    },
    PROVIDER
  );
  const items = Array.isArray(data) ? data : data.collection || [];
  const playlists = items.map((p) => ({
    id: String(p.id),
    title: p.title || 'Untitled Playlist',
    track_count: p.track_count ?? (p.tracks?.length || 0),
  }));
  return { playlists, nextCursor: null };
}

async function fetchPlaylistTracksPage(accessToken, playlistId) {
  const data = await requestProviderJson(
    `https://api.soundcloud.com/playlists/${encodeURIComponent(playlistId)}`,
    {
      headers: { Authorization: `OAuth ${accessToken}` },
      timeoutMs: LIST_TIMEOUT_MS,
      operation: 'soundcloud.playlist.get',
    },
    PROVIDER
  );
  const items = (data.tracks || []).map((t) => {
    const canonical = t.permalink_url || null;
    const genreName = normalizeCanonicalGenre(t.genre);
    return normalizeProviderTrack({
      provider: PROVIDER,
      external_id: String(t.id),
      title: t.title || 'Untitled Track',
      artists: t.user?.username ? [t.user.username] : [],
      duration_ms: Number(t.duration) || 0,
      isrc: t.isrc || null,
      artwork_url: t.artwork_url || null,
      canonical_url: canonical,
      embed_url: canonical
        ? `https://w.soundcloud.com/player/?url=${encodeURIComponent(canonical)}&color=%2310b981&auto_play=false`
        : null,
      playable: t.access === 'playable' || t.streamable !== false,
      ...(genreName
        ? { genre_name: genreName, genre_source: 'provider', genre_reference: t.id != null ? `sc:${t.id}` : null }
        : {}),
    });
  });
  return { items, nextCursor: null };
}

async function exportPlaylistTracks(accessToken, title, externalTrackIds) {
  const created = await requestProviderJson(
    'https://api.soundcloud.com/playlists',
    {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        playlist: {
          title,
          sharing: 'private',
          tracks: externalTrackIds.map((id) => ({ id: Number(id) || id })),
        },
      }),
      timeoutMs: WRITE_TIMEOUT_MS,
      retry: false,
      operation: 'soundcloud.playlists.create',
    },
    PROVIDER
  );
  return { external_playlist_id: String(created.id), exported_count: externalTrackIds.length };
}

module.exports = {
  provider: PROVIDER,
  isConfigured,
  isScrapeEnabled,
  isSearchConfigured,
  assertConfigured,
  getAuthorizationUrl,
  exchangeCode,
  refreshAccessToken,
  fetchUserProfile,
  revokeToken,
  searchTracks,
  searchTracksPage,
  verifySource,
  extractSoundCloudUrl,
  listUserPlaylists,
  fetchPlaylistTracksPage,
  fetchTrackPlayCounts,
  exportPlaylistTracks,
  PLAY_COUNT_MAX_CONCURRENCY,
};
