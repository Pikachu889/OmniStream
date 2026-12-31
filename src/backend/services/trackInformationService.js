const db = require('../config/db');
const { getProviderAdapter, normalizeArtworkUrl } = require('../providers');
const { lookupMusicBrainzCredits } = require('./musicBrainzService');
const { lookupLyrics } = require('./lyricsService');
const { stripDiacritics } = require('./trackMatcher');

const VALID_KINDS = new Set(['local', 'Spotify', 'YouTube', 'SoundCloud']);
const ID_PATTERNS = {
  local: /^[1-9]\d*$/,
  Spotify: /^[A-Za-z0-9]{22}$/,
  YouTube: /^[A-Za-z0-9_-]{11}$/,
  SoundCloud: /^\d{1,20}$/,
};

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

  const sourceRows = await db.query(
    `SELECT source_id, platform, external_track_id, stream_uri, is_available
     FROM Platform_Sources
     WHERE master_track_id = ?
     ORDER BY source_id ASC`,
    [masterTrackId]
  ).catch(() => []);

  const artists = typeof row.artist_names === 'string' && row.artist_names.trim()
    ? row.artist_names.split(' || ').map((s) => s.trim()).filter(Boolean)
    : [];

  const durationSeconds = Number(row.duration_seconds) || 0;
  const durationMs = durationSeconds * 1000;
  const artworkUrl = normalizeArtworkUrl(row.cover_art_url || row.artwork_url);

  const safeSources = sourceRows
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
    album_title: row.album_title ? String(row.album_title) : null,
    release_date: formatDateValue(row.album_release_date),
    genre_name: row.genre_name ? String(row.genre_name) : null,
    duration_seconds: durationSeconds,
    duration_ms: durationMs,
    isrc: row.isrc_code ? String(row.isrc_code) : null,
    artwork_url: artworkUrl,
    is_local_upload: isPrivateUpload,
    sources: safeSources,
  };

  return {
    found: true,
    isPrivateUpload,
    track,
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
  // 1. Check canonical Platform_Sources mapping first
  const psRows = await db.query(
    `SELECT ps.master_track_id, ps.stream_uri, mt.status, mt.is_demo,
            (SELECT MAX(lu.owner_id) FROM Local_Uploads lu WHERE lu.master_track_id = mt.master_track_id) AS local_upload_owner_id
     FROM Platform_Sources ps
     INNER JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
     WHERE ps.platform = ? AND ps.external_track_id = ?
     LIMIT 1`,
    [kind, externalId]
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
    // Only reached when SoundCloud official OAuth app credentials are configured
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
  // Only split "Artist - Title" cautiously for MusicBrainz/lyrics matching.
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

  const track = {
    _kind: 'live',
    provider: kind,
    external_id: externalId,
    title: rawTitle,
    artists: kind === 'YouTube' ? lookupArtists : rawArtists,
    ...(kind === 'YouTube' && rawArtists[0] ? { uploader: rawArtists[0] } : {}),
    album_title: verified.album_title ? String(verified.album_title) : null,
    duration_ms: durationMs,
    duration_seconds: Math.round(durationMs / 1000),
    isrc: verified.isrc ? String(verified.isrc) : null,
    artwork_url: normalizeArtworkUrl(verified.artwork_url),
    canonical_url: canonicalUrl,
    embed_url: embedUrl,
    playable: Boolean(verified.playable),
  };

  return {
    found: true,
    isPrivateUpload: false,
    track,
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

function sanitizeCreditsResponse(track, mbResult) {
  const safeCredits = (Array.isArray(mbResult?.credits) ? mbResult.credits : []).filter(
    (c) => c && c.role && c.name && c.source?.provider && isSafeHttpsUrl(c.source.url)
  );
  const safeSources = (Array.isArray(mbResult?.sources) ? mbResult.sources : []).filter(
    (s) => s && s.provider && isSafeHttpsUrl(s.url)
  );
  let safeRelease;
  if (
    mbResult?.release
    && mbResult.release.title
    && mbResult.release.source?.provider
    && isSafeHttpsUrl(mbResult.release.source.url)
  ) {
    safeRelease = mbResult.release;
  }

  const partial = Boolean(mbResult?.partial);
  const hasData = safeCredits.length > 0 || Boolean(safeRelease);
  const status = partial ? 'partial' : (hasData ? 'complete' : 'empty');

  return {
    track,
    credits: safeCredits,
    ...(safeRelease ? { release: safeRelease } : {}),
    sources: safeSources,
    partial,
    status,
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
      },
    };
  }

  const mbResult = await lookupMusicBrainzCredits(resolved.lookupMeta);
  return {
    statusCode: 200,
    body: sanitizeCreditsResponse(resolved.track, mbResult),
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

module.exports = {
  VALID_KINDS,
  validateTrackTarget,
  resolveTrackIdentity,
  getTrackCredits,
  getTrackLyrics,
};
