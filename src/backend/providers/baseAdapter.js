class ProviderError extends Error {
  constructor(statusCode, provider, code, message, retryAfterSeconds = null) {
    super(message);
    this.name = 'ProviderError';
    this.statusCode = statusCode;
    this.provider = provider;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function normalizeProviderTrack(raw) {
  if (!raw || !raw.provider || !raw.external_id || !raw.title) {
    throw new TypeError('provider, external_id, and title are required');
  }
  return {
    provider: String(raw.provider),
    external_id: String(raw.external_id),
    title: String(raw.title),
    artists: Array.isArray(raw.artists) ? raw.artists.map(String) : [],
    duration_ms: Number.isFinite(Number(raw.duration_ms)) ? Number(raw.duration_ms) : 0,
    isrc: raw.isrc ? String(raw.isrc) : null,
    artwork_url: normalizeArtworkUrl(raw.artwork_url),
    canonical_url: raw.canonical_url ? String(raw.canonical_url) : null,
    embed_url: raw.embed_url ? String(raw.embed_url) : null,
    playable: Boolean(raw.playable),
    checked_at: raw.checked_at || new Date().toISOString(),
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

async function requestProviderJson(url, options = {}, provider = 'Provider') {
  const signal = options.signal || AbortSignal.timeout(8000);
  let res;
  try {
    res = await fetch(url, { ...options, signal });
  } catch (err) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') {
      throw new ProviderError(504, provider, 'TIMEOUT', `${provider} request timed out`);
    }
    throw new ProviderError(502, provider, 'NETWORK_ERROR', `${provider} upstream unreachable`);
  }

  if (res.status === 429) {
    const retryAfter = Number(res.headers.get('retry-after')) || 60;
    throw new ProviderError(
      429,
      provider,
      'RATE_LIMITED',
      `${provider} rate limit exceeded; retry after ${retryAfter}s`,
      retryAfter
    );
  }

  const data = await res.json().catch(() => ({}));

  if (res.status === 401) {
    throw new ProviderError(401, provider, 'TOKEN_EXPIRED', `${provider} access token expired or invalid`);
  }

  if (!res.ok) {
    const detail = data.error_description || data.error?.message || data.error || `HTTP ${res.status}`;
    throw new ProviderError(502, provider, 'UPSTREAM_ERROR', `${provider} error: ${detail}`);
  }

  return data;
}

module.exports = {
  ProviderError,
  normalizeProviderTrack,
  normalizeArtworkUrl,
  requestProviderJson,
};
