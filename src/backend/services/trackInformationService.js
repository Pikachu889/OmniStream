const db = require('../config/db');
const { getProviderAdapter, normalizeArtworkUrl } = require('../providers');
const { LRUCache } = require('../../dsa');
const { lookupMusicBrainzCredits } = require('./musicBrainzService');
const { lookupLyrics } = require('./lyricsService');
const {
  stripDiacritics,
  normalizeText,
  tokenOverlapRatio,
  hasVersionMismatch,
} = require('./trackMatcher');
const { buildDiscogsReleaseUrl, parseDiscogsReleaseId, lookupDiscogsCredits } = require('./discogsService');

const VALID_KINDS = new Set(['local', 'Spotify', 'YouTube', 'SoundCloud']);
const ID_PATTERNS = {
  local: /^[1-9]\d*$/,
  Spotify: /^[A-Za-z0-9]{22}$/,
  YouTube: /^[A-Za-z0-9_-]{11}$/,
  SoundCloud: /^\d{1,20}$/,
};
const MBID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const GENIUS_TIMEOUT_MS = 4500;
const GENIUS_POSITIVE_TTL_MS = 6 * 60 * 60 * 1000;
const GENIUS_NEGATIVE_TTL_MS = 10 * 60 * 1000;
const GENIUS_RATE_LIMIT_COOLDOWN_MS = 60 * 1000;
const GENIUS_AUTH_COOLDOWN_MS = 5 * 60 * 1000;

const geniusCreditsCache = new LRUCache(150);
let geniusRateLimitUntil = 0;
let geniusAuthCooldownUntil = 0;

function validateTrackTarget(rawKind, rawId) {
  const kind = String(rawKind || '').trim();
  const id = String(rawId || '').trim();
  if (!VALID_KINDS.has(kind)) {
    return {
      valid: false,
      error: 'Invalid track kind; expected local, Spotify, YouTube, or SoundCloud',
    };
  }
  const pattern = ID_PATTERNS[kind];
  if (!pattern || !pattern.test(id)) {
    return {
      valid: false,
      error: `Invalid track ID format for ${kind}`,
    };
  }
  return { valid: true, kind, id };
}

function formatDateValue(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const str = String(value).trim();
  return /^\d{4}(?:-\d{2}(?:-\d{2})?)?/.test(str) ? str.slice(0, 10) : null;
}

function parseYouTubeTitleArtist(rawTitle) {
  const clean = stripDiacritics(String(rawTitle || '')).trim();
  const match = clean.match(/^(.+?)\s+[-–—|]\s+(.+)$/);
  if (!match) return { title: clean, artists: [] };
  const left = match[1].trim();
  const right = match[2].trim();
  if (!left || !right) return { title: clean, artists: [] };
  return { title: right, artists: [left] };
}

function isSafeHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'https:' && Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function sanitizeSafeArtworkUrl(value) {
  const normalized = normalizeArtworkUrl(value);
  if (!normalized || !isSafeHttpsUrl(normalized)) return null;
  try {
    const host = new URL(normalized).hostname.toLowerCase();
    if (host === 'cdn.omnistream.local' || host.endsWith('.local') || host === 'localhost') {
      return null;
    }
    return normalized;
  } catch {
    return null;
  }
}

function buildGenreAttribution(provenanceRows) {
  if (!Array.isArray(provenanceRows) || provenanceRows.length === 0) return null;
  const row = provenanceRows[0];
  if (!row || !row.field_value || !row.source_name) return null;
  const sourceName = String(row.source_name).trim();
  const genre = String(row.field_value).trim();
  const recordingId = String(row.source_recording_id || '').trim();

  if (sourceName === 'Discogs') {
    const releaseId = parseDiscogsReleaseId(recordingId);
    const url = buildDiscogsReleaseUrl(releaseId);
    if (url) {
      return { provider: 'Discogs', genre, url };
    }
  } else if (sourceName === 'MusicBrainz' && MBID_RE.test(recordingId)) {
    return {
      provider: 'MusicBrainz',
      genre,
      url: `https://musicbrainz.org/recording/${recordingId}`,
    };
  }
  return null;
}

async function resolveLocalMasterTrack(masterTrackId, userId) {
  const rows = await db.query(
    `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code,
            mt.status, mt.is_demo, mt.artwork_url,
            g.genre_name,
            al.title AS album_title, al.release_date AS album_release_date, al.cover_art_url,
            GROUP_CONCAT(DISTINCT a.name ORDER BY CASE WHEN ta.role = 'Primary' THEN 0 ELSE 1 END, a.name SEPARATOR ' || ') AS artist_names,
            (SELECT MAX(lu.owner_id) FROM Local_Uploads lu WHERE lu.master_track_id = mt.master_track_id) AS local_upload_owner_id
     FROM Master_Tracks mt
     LEFT JOIN Genres g ON g.genre_id = mt.genre_id
     LEFT JOIN Albums al ON al.album_id = mt.album_id
     LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
     LEFT JOIN Artists a ON a.artist_id = ta.artist_id
     WHERE mt.master_track_id = ?
     GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code,
              mt.status, mt.is_demo, mt.artwork_url,
              g.genre_name, al.title, al.release_date, al.cover_art_url
     LIMIT 1`,
    [masterTrackId]
  );

  const row = rows[0];
  if (!row || row.status !== 'Active' || Boolean(row.is_demo)) {
    return { found: false, statusCode: 404, error: 'Track not found' };
  }

  const isPrivateUpload = row.local_upload_owner_id != null;
  if (isPrivateUpload) {
    if (!userId || Number(row.local_upload_owner_id) !== Number(userId)) {
      return { found: false, statusCode: 404, error: 'Track not found' };
    }
  }

  const [sourceRows, genreProvenanceRows] = await Promise.all([
    db.query(
      `SELECT source_id, platform, external_track_id, stream_uri, is_available
       FROM Platform_Sources
       WHERE master_track_id = ?
       ORDER BY source_id ASC`,
      [masterTrackId]
    ).catch(() => []),
    !isPrivateUpload
      ? db.query(
          `SELECT field_value, source_name, source_recording_id
           FROM Track_Metadata_Provenance
           WHERE master_track_id = ? AND field_name = 'genre'
           ORDER BY created_at DESC
           LIMIT 1`,
          [masterTrackId]
        ).catch(() => [])
      : Promise.resolve([]),
  ]);

  const artists = typeof row.artist_names === 'string' && row.artist_names.trim()
    ? row.artist_names.split(' || ').map((s) => s.trim()).filter(Boolean)
    : [];

  const durationSeconds = Number(row.duration_seconds) || 0;
  const durationMs = durationSeconds * 1000;
  const artworkUrl = sanitizeSafeArtworkUrl(row.cover_art_url) || sanitizeSafeArtworkUrl(row.artwork_url);
  const genreAttribution = buildGenreAttribution(genreProvenanceRows);

  const safeSources = (Array.isArray(sourceRows) ? sourceRows : [])
    .filter((src) => src.platform !== 'Local_Upload' || isPrivateUpload)
    .map((src) => ({
      provider: src.platform,
      external_id: src.external_track_id,
      canonical_url: src.platform === 'Local_Upload'
        ? null
        : (isSafeHttpsUrl(src.stream_uri) ? src.stream_uri : null),
      playable: Boolean(src.is_available),
    }));

  const track = {
    _kind: 'local',
    master_track_id: Number(row.master_track_id),
    title: String(row.title || ''),
    artists,
    attributed_artists: [...artists],
    album_title: row.album_title ? String(row.album_title) : null,
    release_date: formatDateValue(row.album_release_date),
    genre_name: row.genre_name ? String(row.genre_name) : null,
    ...(genreAttribution ? { genre_attribution: genreAttribution } : {}),
    duration_seconds: durationSeconds,
    duration_ms: durationMs,
    isrc: row.isrc_code ? String(row.isrc_code) : null,
    artwork_url: artworkUrl,
    cover_art_url: artworkUrl,
    is_local_upload: isPrivateUpload,
    sources: safeSources,
  };

  return {
    found: true,
    isPrivateUpload,
    track,
    sourceRows: Array.isArray(sourceRows) ? sourceRows : [],
    lookupMeta: {
      isrc: track.isrc,
      title: track.title,
      artists,
      albumTitle: track.album_title || '',
      durationMs,
    },
  };
}

async function resolveProviderTrack(kind, externalId, userId) {
  // 1. Check canonical Platform_Sources mapping first (keep SQL prefix intact for tests, add exact case-sensitive match)
  const psRows = await db.query(
    `SELECT ps.master_track_id, ps.stream_uri, mt.status, mt.is_demo,
            (SELECT MAX(lu.owner_id) FROM Local_Uploads lu WHERE lu.master_track_id = mt.master_track_id) AS local_upload_owner_id
     FROM Platform_Sources ps
     INNER JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
     WHERE ps.platform = ? AND ps.external_track_id = ? AND BINARY ps.external_track_id = BINARY ?
     LIMIT 1`,
    [kind, externalId, externalId]
  ).catch(() => []);

  if (psRows.length > 0) {
    const mapped = psRows[0];
    if (mapped.local_upload_owner_id != null) {
      if (!userId || Number(mapped.local_upload_owner_id) !== Number(userId)) {
        return { found: false, statusCode: 404, error: 'Track not found' };
      }
      return resolveLocalMasterTrack(Number(mapped.master_track_id), userId);
    }
    if (mapped.status !== 'Active' || Boolean(mapped.is_demo)) {
      return { found: false, statusCode: 404, error: 'Track not found' };
    }
    const localResolved = await resolveLocalMasterTrack(Number(mapped.master_track_id), userId);
    if (localResolved.found) {
      localResolved.track.provider = kind;
      localResolved.track.external_id = externalId;
      localResolved.requestedProvider = { kind, externalId };
      return localResolved;
    }
  }

  // 2. Resolve strictly by validated provider ID via existing adapter (never caller-supplied text)
  const adapter = getProviderAdapter(kind);
  if (!adapter || typeof adapter.verifySource !== 'function') {
    return { found: false, statusCode: 404, error: 'Track not found' };
  }

  const isOfficialConfigured = kind === 'YouTube'
    ? Boolean(adapter.isSearchConfigured?.())
    : Boolean(adapter.isConfigured?.());
  if (!isOfficialConfigured) {
    return { found: false, statusCode: 404, error: 'Track not found' };
  }

  let streamUri = null;
  if (kind === 'Spotify') {
    streamUri = `https://open.spotify.com/track/${externalId}`;
  } else if (kind === 'YouTube') {
    streamUri = `https://www.youtube.com/watch?v=${externalId}`;
  } else if (kind === 'SoundCloud') {
    streamUri = `https://soundcloud.com/tracks/${externalId}`;
  }

  let verified;
  try {
    verified = await adapter.verifySource(externalId, streamUri, { officialOnly: true });
  } catch {
    return { found: false, statusCode: 404, error: 'Track not found' };
  }

  if (!verified || !verified.title) {
    return { found: false, statusCode: 404, error: 'Track not found' };
  }

  const rawTitle = String(verified.title).trim();
  const rawArtists = Array.isArray(verified.artists)
    ? verified.artists.map((a) => String(a || '').trim()).filter(Boolean)
    : [];

  // For YouTube, channelTitle is an uploader, never a verified performer credit.
  // Only split "Artist - Title" cautiously for lookup hints.
  let lookupTitle = rawTitle;
  let lookupArtists = rawArtists;
  if (kind === 'YouTube') {
    const parsed = parseYouTubeTitleArtist(rawTitle);
    if (parsed.artists.length > 0) {
      lookupTitle = parsed.title;
      lookupArtists = parsed.artists;
    } else {
      lookupArtists = [];
    }
  }

  const durationMs = Number.isFinite(Number(verified.duration_ms)) ? Number(verified.duration_ms) : 0;
  const canonicalUrl = isSafeHttpsUrl(verified.canonical_url) ? verified.canonical_url : null;
  const embedUrl = isSafeHttpsUrl(verified.embed_url) ? verified.embed_url : null;
  const artworkUrl = sanitizeSafeArtworkUrl(verified.artwork_url);

  const track = {
    _kind: 'live',
    provider: kind,
    external_id: externalId,
    title: rawTitle,
    artists: kind === 'YouTube' ? lookupArtists : rawArtists,
    attributed_artists: kind === 'YouTube' ? [] : [...rawArtists],
    ...(kind === 'YouTube' && rawArtists[0] ? { uploader: rawArtists[0] } : {}),
    album_title: verified.album_title ? String(verified.album_title) : null,
    release_date: formatDateValue(verified.release_date),
    genre_name: verified.genre_name ? String(verified.genre_name) : null,
    duration_ms: durationMs,
    duration_seconds: Math.round(durationMs / 1000),
    isrc: verified.isrc ? String(verified.isrc) : null,
    artwork_url: artworkUrl,
    cover_art_url: artworkUrl,
    canonical_url: canonicalUrl,
    embed_url: embedUrl,
    playable: Boolean(verified.playable),
  };

  return {
    found: true,
    isPrivateUpload: false,
    track,
    requestedProvider: { kind, externalId },
    lookupMeta: {
      isrc: track.isrc,
      title: lookupTitle,
      artists: lookupArtists,
      albumTitle: track.album_title || '',
      durationMs,
    },
  };
}

async function resolveTrackIdentity({ kind, id, userId = null }) {
  const check = validateTrackTarget(kind, id);
  if (!check.valid) {
    return { found: false, statusCode: 400, code: 'INVALID_TRACK_ID', error: check.error };
  }
  if (check.kind === 'local') {
    return resolveLocalMasterTrack(Number(check.id), userId);
  }
  return resolveProviderTrack(check.kind, check.id, userId);
}

function classifyProviderErrorDiagnostic(provider, err) {
  const code = err?.code || 'UPSTREAM_ERROR';
  if (code === 'NOT_CONFIGURED') {
    return { provider, status: 'unconfigured', reason: `${provider} credentials are not configured.` };
  }
  if (code === 'RATE_LIMITED' || code === 'QUOTA_EXCEEDED') {
    return { provider, status: 'rate_limited', reason: `${provider} rate limit reached.` };
  }
  if (code === 'TIMEOUT') {
    return { provider, status: 'timeout', reason: `${provider} metadata request timed out.` };
  }
  if (code === 'NOT_FOUND') {
    return { provider, status: 'no_match', reason: `Track was not found on ${provider}.` };
  }
  if (code === 'NETWORK_ERROR' || code === 'UPSTREAM_ERROR' || code === 'ACCESS_DENIED') {
    return { provider, status: 'unavailable', reason: `${provider} metadata is temporarily unavailable.` };
  }
  return { provider, status: 'error', reason: `${provider} metadata lookup failed.` };
}

async function enrichOfficialProviderCredits(resolved) {
  const track = resolved.track;
  const credits = [];
  const sources = [];
  let release = null;
  let diagnostic = null;
  let transientError = false;

  // Determine official Spotify or SoundCloud ID to inspect
  let spotifyId = null;
  let soundcloudId = null;
  let soundcloudUrl = null;

  if (resolved.requestedProvider?.kind === 'Spotify' && ID_PATTERNS.Spotify.test(resolved.requestedProvider.externalId)) {
    spotifyId = resolved.requestedProvider.externalId;
  } else if (resolved.requestedProvider?.kind === 'SoundCloud' && ID_PATTERNS.SoundCloud.test(resolved.requestedProvider.externalId)) {
    soundcloudId = resolved.requestedProvider.externalId;
  }

  const allSources = Array.isArray(resolved.sourceRows) ? resolved.sourceRows : [];
  if (!spotifyId) {
    const spSrc = allSources.find(
      (s) => s.platform === 'Spotify' && ID_PATTERNS.Spotify.test(String(s.external_track_id || '').trim())
    );
    if (spSrc) spotifyId = String(spSrc.external_track_id).trim();
  }
  if (!soundcloudId) {
    const scSrc = allSources.find(
      (s) => s.platform === 'SoundCloud' && ID_PATTERNS.SoundCloud.test(String(s.external_track_id || '').trim())
    );
    if (scSrc) {
      soundcloudId = String(scSrc.external_track_id).trim();
      soundcloudUrl = isSafeHttpsUrl(scSrc.stream_uri) ? scSrc.stream_uri : null;
    }
  }

  if (spotifyId) {
    const spotifyAdapter = getProviderAdapter('Spotify');
    if (!spotifyAdapter?.isConfigured?.() || typeof spotifyAdapter.getTrackMetadata !== 'function') {
      diagnostic = { provider: 'Spotify', status: 'unconfigured', reason: 'Spotify official credentials are not configured.' };
    } else {
      try {
        const meta = await spotifyAdapter.getTrackMetadata(spotifyId, { includeAlbum: true });
        const safeArt = sanitizeSafeArtworkUrl(meta.artwork_url);
        if (safeArt && !track.artwork_url) {
          track.artwork_url = safeArt;
          track.cover_art_url = safeArt;
        }
        if (meta.album_title && !track.album_title) track.album_title = meta.album_title;
        if (meta.release_date && !track.release_date) track.release_date = formatDateValue(meta.release_date);
        if (meta.isrc && !track.isrc) {
          track.isrc = meta.isrc;
          resolved.lookupMeta.isrc = meta.isrc;
        }
        if (meta.genre_name && (!track.genre_name || track.genre_name === 'Unclassified')) {
          track.genre_name = meta.genre_name;
        }
        if (Array.isArray(meta.artists) && meta.artists.length > 0) {
          if (!Array.isArray(track.artists) || track.artists.length === 0) {
            track.artists = [...meta.artists];
          }
          if (!Array.isArray(track.attributed_artists) || track.attributed_artists.length === 0) {
            track.attributed_artists = [...meta.artists];
          }
        }
        if (meta.album_title && !resolved.lookupMeta.albumTitle) {
          resolved.lookupMeta.albumTitle = meta.album_title;
        }
        if (meta.canonical_url && isSafeHttpsUrl(meta.canonical_url)) {
          sources.push({ provider: 'Spotify', url: meta.canonical_url });
        }
        // Only Primary Artist / Featured Artist from Spotify (NEVER assumed Producer/Writer)
        const details = Array.isArray(meta.artist_details) ? meta.artist_details : [];
        details.forEach((artist, idx) => {
          const url = isSafeHttpsUrl(artist.url) ? artist.url : meta.canonical_url;
          if (artist.name && isSafeHttpsUrl(url)) {
            credits.push({
              role: idx === 0 ? 'Primary Artist' : 'Featured Artist',
              name: artist.name,
              source: { provider: 'Spotify', url },
            });
            sources.push({ provider: 'Spotify', url });
          }
        });

        const releaseUrl = isSafeHttpsUrl(meta.album_url) ? meta.album_url : meta.canonical_url;
        if (meta.album_title && isSafeHttpsUrl(releaseUrl)) {
          release = {
            title: meta.album_title,
            ...(meta.release_date ? { date: formatDateValue(meta.release_date) } : {}),
            ...(Array.isArray(meta.labels) && meta.labels.length > 0 ? { labels: meta.labels } : {}),
            ...(safeArt ? { artwork_url: safeArt } : {}),
            source: { provider: 'Spotify', url: releaseUrl },
          };
          sources.push({ provider: 'Spotify', url: releaseUrl });
        }
        diagnostic = { provider: 'Spotify', status: 'ok', reason: 'Spotify official track metadata loaded.' };
      } catch (err) {
        diagnostic = classifyProviderErrorDiagnostic('Spotify', err);
        transientError = ['rate_limited', 'timeout', 'unavailable'].includes(diagnostic.status);
      }
    }
  } else if (soundcloudId) {
    const scAdapter = getProviderAdapter('SoundCloud');
    if (!scAdapter?.isConfigured?.()) {
      diagnostic = { provider: 'SoundCloud', status: 'unconfigured', reason: 'SoundCloud official credentials are not configured.' };
    } else {
      try {
        const verified = await scAdapter.verifySource(
          soundcloudId,
          soundcloudUrl || `https://soundcloud.com/tracks/${soundcloudId}`,
          { officialOnly: true }
        );
        if (verified && verified.canonical_url && isSafeHttpsUrl(verified.canonical_url)) {
          const safeArt = sanitizeSafeArtworkUrl(verified.artwork_url);
          if (safeArt && !track.artwork_url) {
            track.artwork_url = safeArt;
            track.cover_art_url = safeArt;
          }
          if (verified.genre_name && (!track.genre_name || track.genre_name === 'Unclassified')) {
            track.genre_name = verified.genre_name;
          }
          if (Array.isArray(verified.artists) && verified.artists.length > 0) {
            if (!Array.isArray(track.attributed_artists) || track.attributed_artists.length === 0) {
              track.attributed_artists = [...verified.artists];
            }
            credits.push({
              role: 'Primary Artist',
              name: verified.artists[0],
              source: { provider: 'SoundCloud', url: verified.canonical_url },
            });
          }
          sources.push({ provider: 'SoundCloud', url: verified.canonical_url });
          diagnostic = { provider: 'SoundCloud', status: 'ok', reason: 'SoundCloud official track metadata loaded.' };
        } else {
          diagnostic = { provider: 'SoundCloud', status: 'no_match', reason: 'SoundCloud track metadata was unavailable.' };
        }
      } catch (err) {
        diagnostic = classifyProviderErrorDiagnostic('SoundCloud', err);
        transientError = ['rate_limited', 'timeout', 'unavailable'].includes(diagnostic.status);
      }
    }
  }

  return { credits, sources, release, diagnostic, transientError };
}

function getGeniusToken() {
  return String(process.env.GENIUS_CLIENT_ACCESS_TOKEN || '').trim();
}

function isSafeGeniusUrl(value) {
  if (!isSafeHttpsUrl(value)) return false;
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === 'genius.com' || host.endsWith('.genius.com');
  } catch {
    return false;
  }
}

async function lookupGeniusCredits(lookupMeta) {
  const token = getGeniusToken();
  if (!token) {
    return {
      credits: [],
      sources: [],
      release: null,
      artworkUrl: null,
      diagnostic: { provider: 'Genius', status: 'unconfigured', reason: 'Genius API token is not configured.' },
      transientError: false,
    };
  }

  const title = String(lookupMeta?.title || '').trim();
  const artists = (Array.isArray(lookupMeta?.artists) ? lookupMeta.artists : [])
    .map((a) => String(a || '').trim())
    .filter(Boolean);

  if (!title || artists.length === 0) {
    return {
      credits: [],
      sources: [],
      release: null,
      artworkUrl: null,
      diagnostic: { provider: 'Genius', status: 'no_match', reason: 'Insufficient track metadata for Genius lookup.' },
      transientError: false,
    };
  }

  const cacheKey = `${normalizeText(title)}|${normalizeText(artists.join(' '))}`;
  const cached = geniusCreditsCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.value;
  }

  const now = Date.now();
  if (now < geniusAuthCooldownUntil) {
    return {
      credits: [],
      sources: [],
      release: null,
      artworkUrl: null,
      diagnostic: { provider: 'Genius', status: 'unavailable', reason: 'Genius API authorization failed recently.' },
      transientError: true,
    };
  }
  if (now < geniusRateLimitUntil) {
    return {
      credits: [],
      sources: [],
      release: null,
      artworkUrl: null,
      diagnostic: { provider: 'Genius', status: 'rate_limited', reason: 'Genius API rate limit cooldown active.' },
      transientError: true,
    };
  }

  const searchQuery = `${title} ${artists[0]}`.slice(0, 160);
  let searchData;
  try {
    const res = await fetch(`https://api.genius.com/search?q=${encodeURIComponent(searchQuery)}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(GENIUS_TIMEOUT_MS),
    });
    if (res.status === 429) {
      geniusRateLimitUntil = Date.now() + GENIUS_RATE_LIMIT_COOLDOWN_MS;
      return {
        credits: [],
        sources: [],
        release: null,
        artworkUrl: null,
        diagnostic: { provider: 'Genius', status: 'rate_limited', reason: 'Genius API rate limit reached.' },
        transientError: true,
      };
    }
    if (res.status === 401 || res.status === 403) {
      geniusAuthCooldownUntil = Date.now() + GENIUS_AUTH_COOLDOWN_MS;
      return {
        credits: [],
        sources: [],
        release: null,
        artworkUrl: null,
        diagnostic: { provider: 'Genius', status: 'unavailable', reason: 'Genius API rejected the configured token.' },
        transientError: true,
      };
    }
    if (!res.ok) {
      return {
        credits: [],
        sources: [],
        release: null,
        artworkUrl: null,
        diagnostic: { provider: 'Genius', status: 'unavailable', reason: 'Genius API search is temporarily unavailable.' },
        transientError: res.status >= 500,
      };
    }
    searchData = await res.json();
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      credits: [],
      sources: [],
      release: null,
      artworkUrl: null,
      diagnostic: {
        provider: 'Genius',
        status: timedOut ? 'timeout' : 'unavailable',
        reason: timedOut ? 'Genius API search timed out.' : 'Genius API could not be reached.',
      },
      transientError: true,
    };
  }

  const hits = Array.isArray(searchData?.response?.hits) ? searchData.response.hits : [];
  const normTargetTitle = normalizeText(title);
  const targetArtistText = artists.join(' ');
  const scoredHits = [];

  for (const hit of hits) {
    const song = hit?.result;
    if (!song || !Number.isInteger(Number(song.id)) || Number(song.id) <= 0) continue;
    const songTitle = String(song.title || '').trim();
    const songArtist = String(song.primary_artist?.name || song.artist_names || '').trim();
    if (!songTitle || !songArtist) continue;
    if (hasVersionMismatch({ title }, { title: songTitle, artists: songArtist })) continue;

    const titleSim = normalizeText(songTitle) === normTargetTitle ? 1 : tokenOverlapRatio(title, songTitle);
    const artistSim = tokenOverlapRatio(targetArtistText, songArtist);
    if (titleSim >= 0.85 && artistSim >= 0.75) {
      scoredHits.push({
        id: Number(song.id),
        score: titleSim * 0.6 + artistSim * 0.4,
      });
    }
  }

  if (scoredHits.length === 0) {
    const noMatch = {
      credits: [],
      sources: [],
      release: null,
      artworkUrl: null,
      diagnostic: { provider: 'Genius', status: 'no_match', reason: 'No confident Genius song match found.' },
      transientError: false,
    };
    geniusCreditsCache.put(cacheKey, { value: noMatch, expiresAt: Date.now() + GENIUS_NEGATIVE_TTL_MS });
    return noMatch;
  }

  scoredHits.sort((a, b) => b.score - a.score);
  if (scoredHits.length > 1 && scoredHits[0].score - scoredHits[1].score < 0.08 && scoredHits[0].id !== scoredHits[1].id) {
    const ambiguous = {
      credits: [],
      sources: [],
      release: null,
      artworkUrl: null,
      diagnostic: { provider: 'Genius', status: 'ambiguous', reason: 'Multiple Genius songs matched without a unique winner.' },
      transientError: false,
    };
    geniusCreditsCache.put(cacheKey, { value: ambiguous, expiresAt: Date.now() + GENIUS_NEGATIVE_TTL_MS });
    return ambiguous;
  }

  const songId = scoredHits[0].id;
  let songDetail;
  try {
    const detailRes = await fetch(`https://api.genius.com/songs/${songId}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(GENIUS_TIMEOUT_MS),
    });
    if (detailRes.status === 429) {
      geniusRateLimitUntil = Date.now() + GENIUS_RATE_LIMIT_COOLDOWN_MS;
      return {
        credits: [],
        sources: [],
        release: null,
        artworkUrl: null,
        diagnostic: { provider: 'Genius', status: 'rate_limited', reason: 'Genius API rate limit reached.' },
        transientError: true,
      };
    }
    if (!detailRes.ok) {
      return {
        credits: [],
        sources: [],
        release: null,
        artworkUrl: null,
        diagnostic: { provider: 'Genius', status: 'unavailable', reason: 'Genius song metadata could not be loaded.' },
        transientError: detailRes.status >= 500,
      };
    }
    songDetail = (await detailRes.json())?.response?.song || null;
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      credits: [],
      sources: [],
      release: null,
      artworkUrl: null,
      diagnostic: {
        provider: 'Genius',
        status: timedOut ? 'timeout' : 'unavailable',
        reason: timedOut ? 'Genius song detail request timed out.' : 'Genius song detail could not be reached.',
      },
      transientError: true,
    };
  }

  const songUrl = isSafeGeniusUrl(songDetail?.url) ? songDetail.url.trim() : null;
  if (!songDetail || !songUrl) {
    const empty = {
      credits: [],
      sources: [],
      release: null,
      artworkUrl: null,
      diagnostic: { provider: 'Genius', status: 'no_match', reason: 'Genius returned incomplete song metadata.' },
      transientError: false,
    };
    geniusCreditsCache.put(cacheKey, { value: empty, expiresAt: Date.now() + GENIUS_NEGATIVE_TTL_MS });
    return empty;
  }

  const credits = [];
  const addGeniusCredit = (role, name) => {
    const cleanRole = String(role || '').trim();
    const cleanName = String(name || '').trim();
    if (!cleanRole || !cleanName) return;
    credits.push({
      role: cleanRole,
      name: cleanName,
      source: { provider: 'Genius', url: songUrl },
    });
  };

  if (songDetail.primary_artist?.name) {
    addGeniusCredit('Primary Artist', songDetail.primary_artist.name);
  }
  for (const feat of Array.isArray(songDetail.featured_artists) ? songDetail.featured_artists : []) {
    if (feat?.name) addGeniusCredit('Featured Artist', feat.name);
  }
  for (const prod of Array.isArray(songDetail.producer_artists) ? songDetail.producer_artists : []) {
    if (prod?.name) addGeniusCredit('Producer', prod.name);
  }
  for (const writer of Array.isArray(songDetail.writer_artists) ? songDetail.writer_artists : []) {
    if (writer?.name) addGeniusCredit('Songwriter', writer.name);
  }
  for (const custom of Array.isArray(songDetail.custom_performances) ? songDetail.custom_performances : []) {
    const label = String(custom?.label || '').trim();
    if (!label) continue;
    for (const artist of Array.isArray(custom.artists) ? custom.artists : []) {
      if (artist?.name) addGeniusCredit(label, artist.name);
    }
  }

  const artworkUrl = sanitizeSafeArtworkUrl(songDetail.song_art_image_url);
  let release = null;
  if (songDetail.album?.name) {
    const releaseDate = formatDateValue(songDetail.release_date) || formatDateValue(songDetail.release_date_for_display);
    release = {
      title: String(songDetail.album.name).trim(),
      ...(releaseDate ? { date: releaseDate } : {}),
      ...(artworkUrl ? { artwork_url: artworkUrl } : {}),
      source: { provider: 'Genius', url: isSafeGeniusUrl(songDetail.album?.url) ? songDetail.album.url.trim() : songUrl },
    };
  }

  const result = {
    credits,
    sources: [{ provider: 'Genius', url: songUrl }],
    release,
    artworkUrl,
    diagnostic: { provider: 'Genius', status: 'ok', reason: 'Genius official song metadata loaded.' },
    transientError: false,
  };
  geniusCreditsCache.put(cacheKey, { value: result, expiresAt: Date.now() + GENIUS_POSITIVE_TTL_MS });
  return result;
}

function mergeCreditsPayload(track, { mbResult, discogsResult, providerResult, geniusResult }) {
  const seenCreditKeys = new Set();
  const safeCredits = [];
  const sourcesMap = new Map();

  const addSource = (s) => {
    if (s && s.provider && isSafeHttpsUrl(s.url) && !sourcesMap.has(s.url)) {
      sourcesMap.set(s.url, { provider: s.provider, url: s.url });
    }
  };

  const addCredit = (c) => {
    if (!c || !c.role || !c.name || !c.source?.provider || !isSafeHttpsUrl(c.source.url)) return;
    const key = `${String(c.role).trim().toLowerCase()}|${String(c.name).trim().toLowerCase()}`;
    if (seenCreditKeys.has(key)) return;
    seenCreditKeys.add(key);
    addSource(c.source);
    safeCredits.push({
      role: String(c.role).trim(),
      name: String(c.name).trim(),
      source: { provider: c.source.provider, url: c.source.url },
    });
  };

  // Precedence: MusicBrainz -> Discogs -> Genius -> official streaming provider
  for (const c of Array.isArray(mbResult?.credits) ? mbResult.credits : []) addCredit(c);
  for (const c of Array.isArray(discogsResult?.credits) ? discogsResult.credits : []) addCredit(c);
  for (const c of Array.isArray(geniusResult?.credits) ? geniusResult.credits : []) addCredit(c);
  for (const c of Array.isArray(providerResult?.credits) ? providerResult.credits : []) addCredit(c);

  for (const s of Array.isArray(mbResult?.sources) ? mbResult.sources : []) addSource(s);
  for (const s of Array.isArray(discogsResult?.sources) ? discogsResult.sources : []) addSource(s);
  for (const s of Array.isArray(geniusResult?.sources) ? geniusResult.sources : []) addSource(s);
  for (const s of Array.isArray(providerResult?.sources) ? providerResult.sources : []) addSource(s);

  // Merge release details preferring MusicBrainz, then Discogs, enriched with provider/Genius artwork/labels/date
  const candidateReleases = [mbResult?.release, discogsResult?.release, providerResult?.release, geniusResult?.release].filter(
    (rel) => rel && rel.title && rel.source?.provider && isSafeHttpsUrl(rel.source.url)
  );
  let safeRelease;
  if (candidateReleases.length > 0) {
    const base = { ...candidateReleases[0] };
    for (const extra of candidateReleases.slice(1)) {
      if (!base.date && extra.date) base.date = extra.date;
      if ((!base.labels || base.labels.length === 0) && Array.isArray(extra.labels) && extra.labels.length > 0) {
        base.labels = [...extra.labels];
      }
      if (!base.artwork_url && extra.artwork_url && sanitizeSafeArtworkUrl(extra.artwork_url)) {
        base.artwork_url = sanitizeSafeArtworkUrl(extra.artwork_url);
      }
    }
    if (!base.artwork_url && track.artwork_url) {
      base.artwork_url = track.artwork_url;
    }
    addSource(base.source);
    safeRelease = base;
  }

  // Enrich track artwork from Genius only if still missing
  if (!track.artwork_url && geniusResult?.artworkUrl) {
    track.artwork_url = geniusResult.artworkUrl;
    track.cover_art_url = geniusResult.artworkUrl;
  }
  if (!track.release_date && safeRelease?.date) {
    track.release_date = formatDateValue(safeRelease.date);
  }
  if (!track.album_title && safeRelease?.title) {
    track.album_title = safeRelease.title;
  }

  const diagnostics = [];
  if (providerResult?.diagnostic) diagnostics.push(providerResult.diagnostic);
  if (mbResult?.diagnostic) diagnostics.push(mbResult.diagnostic);
  if (discogsResult?.diagnostic) diagnostics.push(discogsResult.diagnostic);
  if (geniusResult?.diagnostic) diagnostics.push(geniusResult.diagnostic);

  const partial = Boolean(
    mbResult?.partial
    || discogsResult?.partial
    || discogsResult?.transientError
    || providerResult?.transientError
    || geniusResult?.transientError
  );
  const hasData = safeCredits.length > 0 || Boolean(safeRelease);
  const status = partial ? 'partial' : (hasData ? 'complete' : 'empty');

  return {
    track,
    credits: safeCredits,
    ...(safeRelease ? { release: safeRelease } : {}),
    sources: [...sourcesMap.values()],
    partial,
    status,
    diagnostics,
  };
}

async function getTrackCredits({ kind, id, userId = null }) {
  const resolved = await resolveTrackIdentity({ kind, id, userId });
  if (!resolved.found) {
    return {
      statusCode: resolved.statusCode || 404,
      body: {
        error: resolved.error || 'Track not found',
        ...(resolved.code ? { code: resolved.code } : {}),
      },
    };
  }

  if (resolved.isPrivateUpload) {
    return {
      statusCode: 200,
      body: {
        track: resolved.track,
        credits: [],
        sources: [],
        partial: false,
        status: 'empty',
        diagnostics: [
          {
            provider: 'Local_Upload',
            status: 'private',
            reason: 'External metadata lookups are skipped for private uploads.',
          },
        ],
      },
    };
  }

  // Run official provider metadata enrichment first so ISRC/albumTitle/artwork are available to MusicBrainz/Discogs/Genius
  const providerResult = await enrichOfficialProviderCredits(resolved);

  const [mbResult, discogsResult, geniusResult] = await Promise.all([
    lookupMusicBrainzCredits(resolved.lookupMeta),
    lookupDiscogsCredits(resolved.lookupMeta),
    lookupGeniusCredits(resolved.lookupMeta),
  ]);

  return {
    statusCode: 200,
    body: mergeCreditsPayload(resolved.track, { mbResult, discogsResult, providerResult, geniusResult }),
  };
}

async function getTrackLyrics({ kind, id, userId = null }) {
  const resolved = await resolveTrackIdentity({ kind, id, userId });
  if (!resolved.found) {
    return {
      statusCode: resolved.statusCode || 404,
      body: {
        error: resolved.error || 'Track not found',
        ...(resolved.code ? { code: resolved.code } : {}),
      },
    };
  }

  if (resolved.isPrivateUpload) {
    return {
      statusCode: 200,
      body: {
        status: 'unavailable',
        reason: 'private_upload',
      },
    };
  }

  const lyricsResult = await lookupLyrics({
    ...resolved.lookupMeta,
    isPrivateUpload: false,
  });

  return {
    statusCode: 200,
    body: lyricsResult,
  };
}

function resetTrackInformationCaches() {
  geniusCreditsCache.clear();
  geniusRateLimitUntil = 0;
  geniusAuthCooldownUntil = 0;
}

module.exports = {
  VALID_KINDS,
  validateTrackTarget,
  resolveTrackIdentity,
  getTrackCredits,
  getTrackLyrics,
  resetTrackInformationCaches,
};
