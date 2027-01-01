const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY = {
  maxRetries: 2,
  baseDelayMs: 200,
  jitterMs: 50,
  maxRetryWaitMs: 2_000,
};

class ProviderError extends Error {
  constructor(statusCode, provider, code, message, retryAfterSeconds = null, details = {}) {
    super(message);
    this.name = 'ProviderError';
    this.statusCode = statusCode;
    this.provider = provider;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    if (details.operation) this.operation = details.operation;
    if (details.upstreamStatus != null) this.upstreamStatus = details.upstreamStatus;
    if (details.recovery) this.recovery = details.recovery;
    if (details.requestId) this.requestId = details.requestId;
    if (details.durationMs != null) this.durationMs = details.durationMs;
    if (details.reason) this.reason = details.reason;
  }
}

const VALID_GENRE_SOURCES = new Set(['preserved', 'unknown', 'musicbrainz', 'provider']);

const REJECTED_GENRE_VALUES = new Set([
  'music',
  'audio',
  'other',
  'unknown',
  'unclassified',
  'favorite',
  'favorites',
  'seen live',
  'albums i own',
  'my music',
  'misc',
  'miscellaneous',
  'general',
  'none',
  'n a',
  'na',
  'null',
  'undefined',
  'song',
  'songs',
  'track',
  'tracks',
  'video',
  'videos',
  'podcast',
  'podcasts',
  'audiobook',
  'audiobooks',
  'entertainment',
  'people blogs',
  'film animation',
]);

const CANONICAL_GENRE_ALIASES = new Map([
  ['hip hop', 'Hip-Hop'],
  ['hip-hop', 'Hip-Hop'],
  ['hiphop', 'Hip-Hop'],
  ['rap', 'Hip-Hop'],
  ['r&b', 'R&B'],
  ['rnb', 'R&B'],
  ['r and b', 'R&B'],
  ['rhythm and blues', 'R&B'],
  ['contemporary r&b', 'R&B'],
  ['neo soul', 'Neo-Soul'],
  ['neo-soul', 'Neo-Soul'],
  ['lo fi', 'Lo-Fi'],
  ['lo-fi', 'Lo-Fi'],
  ['lofi', 'Lo-Fi'],
  ['edm', 'EDM'],
  ['electronic dance music', 'EDM'],
  ['k pop', 'K-Pop'],
  ['k-pop', 'K-Pop'],
  ['kpop', 'K-Pop'],
  ['j pop', 'J-Pop'],
  ['j-pop', 'J-Pop'],
  ['jpop', 'J-Pop'],
  ['c pop', 'C-Pop'],
  ['c-pop', 'C-Pop'],
  ['synth pop', 'Synth-Pop'],
  ['synth-pop', 'Synth-Pop'],
  ['synthpop', 'Synth-Pop'],
  ['drum and bass', 'Drum & Bass'],
  ['drum & bass', 'Drum & Bass'],
  ['dnb', 'Drum & Bass'],
  ['d&b', 'Drum & Bass'],
  ['uk garage', 'UK Garage'],
  ['idms', 'IDM'],
  ['idm', 'IDM'],
  ['ebm', 'EBM'],
  ['post punk', 'Post-Punk'],
  ['post-punk', 'Post-Punk'],
  ['post rock', 'Post-Rock'],
  ['post-rock', 'Post-Rock'],
  ['alt rock', 'Alternative Rock'],
  ['alternative rock', 'Alternative Rock'],
  ['indie rock', 'Indie Rock'],
  ['indie pop', 'Indie Pop'],
  ['dream pop', 'Dream Pop'],
  ['synthwave', 'Synthwave'],
  ['retrowave', 'Synthwave'],
  ['pop rock', 'Pop Rock'],
  ['soft rock', 'Soft Rock'],
  ['hard rock', 'Hard Rock'],
  ['classic rock', 'Classic Rock'],
  ['progressive rock', 'Progressive Rock'],
  ['prog rock', 'Progressive Rock'],
  ['psychedelic rock', 'Psychedelic Rock'],
  ['punk rock', 'Punk Rock'],
  ['heavy metal', 'Heavy Metal'],
  ['deep house', 'Deep House'],
  ['tech house', 'Tech House'],
  ['progressive house', 'Progressive House'],
  ['afrobeats', 'Afrobeats'],
  ['afrobeat', 'Afrobeat'],
  ['bossa nova', 'Bossa Nova'],
  ['singer songwriter', 'Singer-Songwriter'],
  ['singer-songwriter', 'Singer-Songwriter'],
  ['soundtrack', 'Soundtrack'],
  ['ost', 'Soundtrack'],
  ['film score', 'Soundtrack'],
]);

const UPPERCASE_GENRE_TOKENS = new Set(['edm', 'idm', 'ebm', 'uk', 'us', 'dj', 'mc', 'tv', 'r&b']);

function titleCaseGenreToken(token) {
  const lower = token.toLowerCase();
  if (UPPERCASE_GENRE_TOKENS.has(lower)) return lower.toUpperCase();
  if (lower === 'and' || lower === 'of' || lower === 'the') return lower;
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function normalizeCanonicalGenre(rawValue) {
  if (typeof rawValue !== 'string') return null;
  let cleaned = rawValue
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/^#+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 80) return null;
  if (/^https?:\/\//i.test(cleaned) || /^www\./i.test(cleaned)) return null;
  if (/^\d+$/.test(cleaned)) return null;
  if (!/[a-zA-Z]/.test(cleaned)) return null;

  const folded = cleaned
    .toLowerCase()
    .replace(/[_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const alphaKey = folded.replace(/[^a-z0-9&-\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!alphaKey || REJECTED_GENRE_VALUES.has(alphaKey) || REJECTED_GENRE_VALUES.has(alphaKey.replace(/-/g, ' '))) {
    return null;
  }

  const aliasHit = CANONICAL_GENRE_ALIASES.get(alphaKey) || CANONICAL_GENRE_ALIASES.get(alphaKey.replace(/-/g, ' '));
  if (aliasHit) return aliasHit;

  // Preserve sensible hyphenation and '&' while title-casing words
  const formatted = cleaned
    .split(' ')
    .filter(Boolean)
    .map((word, idx) => {
      if (word === '&') return '&';
      if (word.includes('-')) {
        return word
          .split('-')
          .filter(Boolean)
          .map((part) => titleCaseGenreToken(part))
          .join('-');
      }
      const lower = word.toLowerCase();
      if (idx === 0 && (lower === 'and' || lower === 'of' || lower === 'the')) {
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      }
      return titleCaseGenreToken(word);
    })
    .join(' ')
    .trim()
    .slice(0, 80);

  if (!formatted || formatted.length < 2) return null;
  return formatted;
}

function chooseCanonicalGenre(values) {
  const list = Array.isArray(values) ? values : [values];
  const counts = new Map();
  let order = 0;
  for (const raw of list) {
    const candidate = typeof raw === 'object' && raw !== null ? raw.name : raw;
    const weight = typeof raw === 'object' && raw !== null && Number.isFinite(Number(raw.count))
      ? Math.max(Number(raw.count), 1)
      : 1;
    const official = typeof raw === 'object' && raw !== null ? Boolean(raw.official) : false;
    const normalized = normalizeCanonicalGenre(candidate);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    const existing = counts.get(key);
    if (existing) {
      existing.score += weight;
      existing.official = existing.official || official;
    } else {
      counts.set(key, { name: normalized, score: weight, official, order: order++ });
    }
  }
  if (counts.size === 0) return null;
  const ranked = [...counts.values()].sort(
    (a, b) => Number(b.official) - Number(a.official) || b.score - a.score || a.order - b.order
  );
  return ranked[0].name;
}

function normalizeProviderTrack(raw) {
  if (!raw || !raw.provider || !raw.external_id || !raw.title) {
    throw new TypeError('provider, external_id, and title are required');
  }
  const canonicalGenre = normalizeCanonicalGenre(raw.genre_name ?? raw.genre);
  const genreSource = canonicalGenre && VALID_GENRE_SOURCES.has(String(raw.genre_source || ''))
    ? String(raw.genre_source)
    : null;
  const genreRef = canonicalGenre && typeof raw.genre_reference === 'string' && raw.genre_reference.trim()
    ? raw.genre_reference.trim().slice(0, 64)
    : null;

  return {
    provider: String(raw.provider),
    external_id: String(raw.external_id),
    title: String(raw.title),
    artists: Array.isArray(raw.artists) ? raw.artists.map(String) : [],
    album_title: raw.album_title ? String(raw.album_title) : null,
    duration_ms: Number.isFinite(Number(raw.duration_ms)) ? Number(raw.duration_ms) : 0,
    isrc: raw.isrc ? String(raw.isrc) : null,
    artwork_url: normalizeArtworkUrl(raw.artwork_url),
    canonical_url: raw.canonical_url ? String(raw.canonical_url) : null,
    embed_url: raw.embed_url ? String(raw.embed_url) : null,
    playable: Boolean(raw.playable),
    checked_at: raw.checked_at || new Date().toISOString(),
    ...(canonicalGenre ? { genre_name: canonicalGenre } : {}),
    ...(genreSource ? { genre_source: genreSource } : {}),
    ...(genreRef ? { genre_reference: genreRef } : {}),
  };
}

function normalizeArtworkUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return trimmed.slice(0, 1024);
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function combineSignals(signalA, signalB) {
  if (!signalA) return signalB;
  if (!signalB) return signalA;
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([signalA, signalB]);
  }
  const controller = new AbortController();
  const forward = (source) => {
    if (source.aborted) controller.abort(source.reason);
    else source.addEventListener('abort', () => controller.abort(source.reason), { once: true });
  };
  forward(signalA);
  forward(signalB);
  return controller.signal;
}

function parseRetryAfter(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
  const dateMs = Date.parse(raw);
  if (!Number.isNaN(dateMs)) return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  return null;
}

function deriveOperation(provider, url, method) {
  const normalizedProvider = String(provider || 'provider').toLowerCase();
  const upperMethod = method.toUpperCase();
  let pathname = '';
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = '';
  }

  if (normalizedProvider === 'spotify') {
    if (/^\/api\/token$/.test(pathname)) return 'spotify.oauth.token';
    if (pathname === '/v1/search') return 'spotify.search';
    if (pathname === '/v1/me') return 'spotify.profile.get';
    if (pathname === '/v1/me/playlists') {
      return upperMethod === 'POST' ? 'spotify.playlists.create' : 'spotify.playlists.list';
    }
    if (pathname === '/v1/me/tracks') return 'spotify.saved_tracks.list';
    if (pathname === '/v1/me/player/recently-played') return 'spotify.recently_played.list';
    if (/^\/v1\/playlists\/[^/]+\/items$/.test(pathname)) {
      return upperMethod === 'POST' ? 'spotify.playlist_items.add' : 'spotify.playlist_items.list';
    }
    if (/^\/v1\/playlists\/[^/]+$/.test(pathname)) return 'spotify.playlist.get';
    if (/^\/v1\/tracks\/[^/]+$/.test(pathname)) return 'spotify.track.get';
  }

  if (normalizedProvider === 'youtube') {
    if (pathname === '/token') return 'youtube.oauth.token';
    if (pathname === '/youtube/v3/search') return 'youtube.search.list';
    if (pathname === '/youtube/v3/videos') return 'youtube.videos.list';
    if (pathname === '/youtube/v3/channels') return 'youtube.channels.list';
    if (pathname === '/youtube/v3/playlists') {
      return upperMethod === 'POST' ? 'youtube.playlists.create' : 'youtube.playlists.list';
    }
    if (pathname === '/youtube/v3/playlistItems') {
      return upperMethod === 'POST' ? 'youtube.playlist_items.add' : 'youtube.playlist_items.list';
    }
  }

  if (normalizedProvider === 'soundcloud') {
    if (pathname === '/oauth/token') return 'soundcloud.oauth.token';
    if (pathname === '/me') return 'soundcloud.profile.get';
    if (pathname === '/tracks') return 'soundcloud.search';
    if (/^\/tracks\/[^/]+$/.test(pathname)) return 'soundcloud.track.get';
    if (pathname === '/me/playlists') return 'soundcloud.playlists.list';
    if (/^\/playlists\/[^/]+$/.test(pathname)) return 'soundcloud.playlist.get';
  }

  return `${normalizedProvider}.${upperMethod.toLowerCase()}`;
}

function oauthErrorCode(data) {
  if (typeof data?.error === 'string') return data.error;
  if (typeof data?.error?.reason === 'string') return data.error.reason;
  return null;
}

function isQuotaResponse(data, rawLower) {
  if (String(data?.error?.reason || '') === 'QUOTA_EXCEEDED') return true;
  const googleReason = String(data?.error?.errors?.[0]?.reason || '');
  if (/^(quotaExceeded|dailyLimitExceeded|rateLimitExceeded)$/i.test(googleReason)) return true;
  if (String(data?.error?.status || '') === 'RESOURCE_EXHAUSTED') return true;
  return /quota exceeded|daily limit exceeded/.test(rawLower);
}

function classifyOAuthFailure(provider, status, data, stage, meta) {
  const oauthCode = oauthErrorCode(data);
  const safeCode = typeof oauthCode === 'string' ? oauthCode.slice(0, 60) : '';
  if (safeCode === 'invalid_client') {
    return new ProviderError(
      502,
      provider,
      'OAUTH_ERROR',
      `${provider} rejected the app credentials during ${stage}. Check the provider client ID and secret configured on the server.`,
      null,
      {
        ...meta,
        reason: 'invalid_client',
        recovery: `Update ${provider} client credentials in the backend environment and reconnect.`,
      }
    );
  }
  if (safeCode === 'invalid_grant') {
    const isRefresh = String(stage || '').includes('token_refresh');
    return new ProviderError(
      502,
      provider,
      isRefresh ? 'TOKEN_EXPIRED' : 'OAUTH_ERROR',
      isRefresh
        ? `${provider} session expired or was revoked during ${stage}. Reconnect the ${provider} account.`
        : `${provider} authorization code or refresh token is invalid or expired. Reconnect the ${provider} account.`,
      null,
      {
        ...meta,
        reason: 'invalid_grant',
        recovery: isRefresh
          ? `Reconnect the ${provider} account to authorize a fresh session.`
          : `Start the ${provider} connection again to get a fresh authorization code.`,
      }
    );
  }
  if (safeCode === 'redirect_uri_mismatch') {
    return new ProviderError(
      502,
      provider,
      'OAUTH_ERROR',
      `${provider} redirect URI does not match the provider dashboard. Use the exact callback URL configured for ${provider}.`,
      null,
      {
        ...meta,
        reason: 'redirect_uri_mismatch',
        recovery: `Register ${provider === 'Spotify' ? 'the HTTPS backend callback URL' : 'the exact backend callback URL'} in the provider console and retry.`,
      }
    );
  }
  return new ProviderError(
    502,
    provider,
    'OAUTH_ERROR',
    `${provider} rejected the OAuth request${safeCode ? ` (${safeCode})` : ''} during ${stage}.`,
    null,
    {
      ...meta,
      ...(safeCode ? { reason: safeCode } : {}),
      recovery: `Verify the ${provider} callback URL, requested scopes, and client configuration, then reconnect.`,
    }
  );
}

function isInsufficientScopeResponse(data, combinedLower) {
  const googleReasons = Array.isArray(data?.error?.errors)
    ? data.error.errors.map((e) => String(e?.reason || '').toLowerCase())
    : [];
  const detailReasons = Array.isArray(data?.error?.details)
    ? data.error.details.map((d) => String(d?.reason || '').toLowerCase())
    : [];
  if (googleReasons.includes('insufficientpermissions')) return true;
  if (detailReasons.includes('access_token_scope_insufficient')) return true;
  return /insufficient.*scope|scope.*required|missing.*scope|insufficientpermissions|access_token_scope_insufficient|insufficient authentication scopes/i.test(
    combinedLower
  );
}

function classifyHttpFailure(provider, res, data, rawText, stage, meta) {
  const status = res.status;
  const retryAfter = parseRetryAfter(res.headers);
  const rawLower = String(rawText || '').slice(0, 4096).toLowerCase();
  const errorMessage = typeof data?.error?.message === 'string' ? data.error.message : '';
  const messageLower = errorMessage.toLowerCase();
  const combinedLower = `${rawLower} ${messageLower}`;
  const providerLower = String(provider || '').toLowerCase();
  const oauthCode = oauthErrorCode(data);
  const isOAuthStage = stage.includes('.oauth.');
  const baseMeta = { ...meta, upstreamStatus: status };

  if (status === 429) {
    if (isQuotaResponse(data, rawLower)) {
      return new ProviderError(
        429,
        provider,
        'QUOTA_EXCEEDED',
        `${provider} quota exceeded during ${stage}. This feature is temporarily unavailable until the provider quota resets.`,
        retryAfter,
        {
          ...baseMeta,
          recovery: retryAfter != null
            ? `Wait for the quota window to reset (provider suggested about ${retryAfter}s), then try again.`
            : 'Wait for the provider quota window to reset before trying again.',
        }
      );
    }
    return new ProviderError(
      429,
      provider,
      'RATE_LIMITED',
      `${provider} rate limit exceeded during ${stage}${retryAfter != null ? `; retry after ${retryAfter}s` : ''}.`,
      retryAfter == null ? 60 : retryAfter,
      {
        ...baseMeta,
        recovery: retryAfter != null
          ? `Wait ${retryAfter}s before trying again.`
          : 'Wait for the provider rate-limit window to reset before trying again.',
      }
    );
  }

  if (status === 403) {
    if (providerLower === 'spotify' && /check settings on https:\/\/developer\.spotify\.com\/dashboard|may not be registered|not on the allowlist/.test(combinedLower)) {
      return new ProviderError(
        502,
        provider,
        'ACCOUNT_NOT_ALLOWED',
        `Spotify account is not allowed to use this app. Add the user in the Spotify Developer Dashboard under User Management (Personal tier allows the owner plus up to five users) and ensure the app owner has Spotify Premium, then reconnect.`,
        null,
        {
          ...baseMeta,
          reason: 'allowlist_or_premium',
          recovery: 'Add this Spotify account in Developer Dashboard → User Management (up to 5 users) and confirm the app owner has Spotify Premium, then reconnect Spotify.',
        }
      );
    }
    if (isInsufficientScopeResponse(data, combinedLower)) {
      return new ProviderError(
        502,
        provider,
        'MISSING_SCOPE',
        `${provider} denied ${stage} because a required permission was not granted. Reconnect ${provider} and approve all requested scopes.`,
        null,
        {
          ...baseMeta,
          reason: 'missing_scope',
          recovery: `Reconnect ${provider} and approve the requested permissions before retrying.`,
        }
      );
    }
    if (isQuotaResponse(data, rawLower)) {
      return new ProviderError(
        429,
        provider,
        'QUOTA_EXCEEDED',
        `${provider} quota exceeded during ${stage}. This feature is temporarily unavailable until the provider quota resets.`,
        retryAfter,
        {
          ...baseMeta,
          recovery: retryAfter != null
            ? `Wait for the quota window to reset (provider suggested about ${retryAfter}s), then try again.`
            : 'Wait for the provider quota window to reset before trying again.',
        }
      );
    }
    if (/accessnotconfigured|has not been used in project|api.*not enabled/.test(combinedLower)) {
      return new ProviderError(
        502,
        provider,
        'PROVIDER_NOT_ENABLED',
        `${provider} API is not enabled for the configured Google Cloud project. Enable YouTube Data API v3 in Google Cloud Console and retry.`,
        null,
        {
          ...baseMeta,
          reason: 'api_not_enabled',
          recovery: 'Enable YouTube Data API v3 for the Google Cloud project used by these credentials, then try again.',
        }
      );
    }
    return new ProviderError(
      502,
      provider,
      'ACCESS_DENIED',
      `${provider} denied the request during ${stage} (HTTP 403). Check the connected account permissions and provider app configuration.`,
      null,
      {
        ...baseMeta,
        recovery: `Verify the ${provider} account, app tier/allowlist, requested scopes, and API enablement; reconnect if permissions changed.`,
      }
    );
  }

  if (isOAuthStage && status < 500) {
    return classifyOAuthFailure(provider, status, data, stage, baseMeta);
  }

  if (status === 400 && oauthCode) {
    return classifyOAuthFailure(provider, status, data, stage, baseMeta);
  }

  if (status === 401) {
    return new ProviderError(
      502,
      provider,
      'TOKEN_EXPIRED',
      `${provider} authorization is missing or expired during ${stage}. Reconnect the ${provider} account.`,
      null,
      {
        ...baseMeta,
        recovery: `Reconnect the ${provider} account to refresh the access token.`,
      }
    );
  }

  if (status === 404) {
    return new ProviderError(
      502,
      provider,
      'NOT_FOUND',
      `${provider} could not find the requested resource during ${stage}.`,
      null,
      {
        ...baseMeta,
        recovery: 'Check that the selected playlist or track still exists and is accessible, then try again.',
      }
    );
  }

  if (status >= 500) {
    return new ProviderError(
      502,
      provider,
      'UPSTREAM_ERROR',
      `${provider} returned an upstream error (HTTP ${status}) during ${stage}. Try again shortly.`,
      null,
      {
        ...baseMeta,
        recovery: 'This is usually temporary. Wait a moment and retry.',
      }
    );
  }

  return new ProviderError(
    502,
    provider,
    'UPSTREAM_ERROR',
    `${provider} returned HTTP ${status} during ${stage}.`,
    null,
    {
      ...baseMeta,
      recovery: `Check the ${provider} request configuration and account permissions, then try again.`,
    }
  );
}

function shouldRetryError(err, settings, attempt) {
  if (attempt >= settings.maxRetries) return false;
  if (err.code === 'TIMEOUT' || err.code === 'NETWORK_ERROR') return true;
  if (err.code === 'RATE_LIMITED') {
    if (err.retryAfterSeconds == null) return true;
    return err.retryAfterSeconds * 1000 <= settings.maxRetryWaitMs;
  }
  if (err.code === 'UPSTREAM_ERROR') {
    return err.upstreamStatus == null || err.upstreamStatus >= 500;
  }
  return false;
}

function retryDelayMs(err, attempt, settings) {
  if (err.code === 'RATE_LIMITED' && err.retryAfterSeconds != null) {
    return err.retryAfterSeconds * 1000;
  }
  return settings.baseDelayMs * (2 ** attempt) + Math.floor(Math.random() * (settings.jitterMs || 0));
}

async function requestProviderJson(url, options = {}, provider = 'Provider') {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    operation,
    retry,
    signal: callerSignal,
    ...fetchOptions
  } = options;
  const method = String(fetchOptions.method || 'GET').toUpperCase();
  const stage = operation || deriveOperation(provider, url, method);
  const retrySettings = {
    ...DEFAULT_RETRY,
    ...(typeof retry === 'object' && retry ? retry : {}),
  };
  const retryEnabled = retry === false
    ? false
    : typeof retry === 'object' && retry !== null
      ? true
      : retry === true || method === 'GET';

  for (let attempt = 0; ; attempt += 1) {
    const requestId = crypto.randomBytes(6).toString('hex');
    const startedAt = Date.now();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? combineSignals(callerSignal, timeoutSignal) : timeoutSignal;
    let res;
    try {
      res = await fetch(url, { ...fetchOptions, signal });
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const timedOut =
        err?.name === 'TimeoutError' ||
        err?.name === 'AbortError' ||
        timeoutSignal.aborted;
      const providerErr = timedOut
        ? new ProviderError(
          504,
          provider,
          'TIMEOUT',
          `${provider} request timed out during ${stage}.`,
          null,
          {
            operation: stage,
            requestId,
            durationMs,
            recovery: `The provider did not respond in time during ${stage}. Try again; if it persists, check provider status, quota, and server outbound latency.`,
          }
        )
        : new ProviderError(
          502,
          provider,
          'NETWORK_ERROR',
          `${provider} could not be reached during ${stage}.`,
          null,
          {
            operation: stage,
            requestId,
            durationMs,
            recovery: `Check server connectivity to ${provider} and try again.`,
          }
        );

      if (retryEnabled && !callerSignal?.aborted && shouldRetryError(providerErr, retrySettings, attempt)) {
        await sleep(retryDelayMs(providerErr, attempt, retrySettings));
        continue;
      }
      throw providerErr;
    }

    const durationMs = Date.now() - startedAt;
    const rawText = await res.text().catch(() => '');
    let data = null;
    if (rawText.trim()) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
    }

    if (!res.ok) {
      const providerErr = classifyHttpFailure(provider, res, data, rawText, stage, {
        operation: stage,
        requestId,
        durationMs,
      });
      if (retryEnabled && !callerSignal?.aborted && shouldRetryError(providerErr, retrySettings, attempt)) {
        await sleep(retryDelayMs(providerErr, attempt, retrySettings));
        continue;
      }
      throw providerErr;
    }

    if (rawText.trim() && data === null) {
      throw new ProviderError(
        502,
        provider,
        'INVALID_RESPONSE',
        `${provider} returned an unreadable response during ${stage}. Try again later.`,
        null,
        {
          operation: stage,
          requestId,
          durationMs,
          upstreamStatus: res.status,
          recovery: 'The provider returned an unexpected response. Try again later.',
        }
      );
    }

    return data ?? {};
  }
}

function createPlaylistExportWriter(accessToken, refreshAccessToken) {
  let token = accessToken;
  let refreshAttempted = false;
  return async (url, options, provider) => {
    const write = () => requestProviderJson(url, {
      ...options,
      headers: { ...options.headers, Authorization: `Bearer ${token}` },
      retry: false,
    }, provider);

    try {
      return await write();
    } catch (error) {
      if (error.code !== 'TOKEN_EXPIRED' || error.upstreamStatus !== 401 ||
          refreshAttempted || typeof refreshAccessToken !== 'function') throw error;
      refreshAttempted = true;
      try {
        token = await refreshAccessToken();
      } catch (refreshError) {
        throw refreshError.code === 'MISSING_SCOPE' ? refreshError : error;
      }
      return write();
    }
  };
}

module.exports = {
  ProviderError,
  normalizeCanonicalGenre,
  chooseCanonicalGenre,
  normalizeProviderTrack,
  normalizeArtworkUrl,
  requestProviderJson,
  createPlaylistExportWriter,
};
