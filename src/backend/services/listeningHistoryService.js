const { TextDecoder } = require('node:util');
const db = require('../config/db');

const PROVIDERS = ['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload'];
const KINDS = ['app', 'spotify_recent', 'spotify_extended'];
const SPOTIFY_SCOPE = 'user-read-recently-played';
const TRACK_ID = /^[A-Za-z0-9]{22}$/;
const THRESHOLD_MS = 30_000;
const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
const CHUNK_SIZE = 500;
const ISO_FORMAT = '%Y-%m-%dT%H:%i:%s.%fZ';
const SOURCE_COVERAGE = {
  app: 'Qualified OmniStream listens with a unique occurrence UUID (excludes legacy rows without an occurrence UUID and demo tracks).',
  spotify_recent: 'Optional opt-in ~30-minute Spotify Recently Played polling (requires SPOTIFY_HISTORY_POLLING_ENABLED=true and user-read-recently-played scope; Spotify does not report listened duration).',
  spotify_extended: 'Explicit user-uploaded Spotify Extended Streaming History JSON files (tracks only, measured ms_played >= 30000 ms).',
  youtube: 'YouTube Data API v3 does not expose watch history; YouTube plays come strictly from verified OmniStream listening occurrences.',
};

function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function privateResponse(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  res.vary('Authorization');
  next();
}

function positiveInteger(value, fallback, max) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value) || value.trim() !== value || Number(value) < 1 || Number(value) > max) {
    throw httpError(400, 'Invalid numeric parameter');
  }
  return Number(value);
}

function decimalId(value) {
  return typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && value.trim() === value
    && BigInt(value) <= 18446744073709551615n;
}

function isoUtc(value) {
  const match = typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match || /[\r\n]$/.test(value)) return null;
  const [, wall, fraction = '', offset] = match;
  const local = new Date(wall + 'Z');
  if (!Number.isFinite(+local) || local.toISOString().slice(0, 19) !== wall) return null;
  const utc = new Date(wall + offset);
  if (!Number.isFinite(+utc)) return null;
  const iso = utc.toISOString();
  if (!/^[1-9]\d{3}-/.test(iso)) return null;
  return iso.slice(0, 19) + '.' + fraction.padEnd(6, '0') + 'Z';
}

function sqlTime(iso) {
  return iso.slice(0, -1).replace('T', ' ');
}

function packCursor(data) {
  return Buffer.from(JSON.stringify(data)).toString('base64url');
}

function unpackCursor(value) {
  try {
    if (typeof value !== 'string' || value.length > 2048 || !/^[\w-]+$/.test(value)) throw Error();
    const bytes = Buffer.from(value, 'base64url');
    if (bytes.toString('base64url') !== value) throw Error();
    const cursor = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) throw Error();
    return cursor;
  } catch {
    throw httpError(400, 'Invalid cursor');
  }
}

function hasSpotifyScope(scopes) {
  return typeof scopes === 'string' && scopes.split(/\s+/).includes(SPOTIFY_SCOPE);
}

function pollingEnabled() {
  return process.env.SPOTIFY_HISTORY_POLLING_ENABLED === 'true';
}

function genuineTrack(track, user) {
  return `${track}.status = 'Active' AND ${track}.is_demo = FALSE
    AND NOT EXISTS (SELECT 1 FROM Local_Uploads private_upload
      WHERE private_upload.master_track_id = ${track}.master_track_id AND private_upload.owner_id <> ${user})`;
}

function visibleListen(alias) {
  return `(${alias}.master_track_id IS NULL OR EXISTS (SELECT 1 FROM Master_Tracks visible_track
    WHERE visible_track.master_track_id = ${alias}.master_track_id AND ${genuineTrack('visible_track', `${alias}.user_id`)}))
    AND (${alias}.provider <> 'Local_Upload' OR ${alias}.master_track_id IS NOT NULL)`;
}

function canonicalKey(alias) {
  return `CONVERT(CASE WHEN ${alias}.master_track_id IS NOT NULL THEN CONCAT('mt:', ${alias}.master_track_id)
    ELSE CONCAT(${alias}.provider, ':', ${alias}.external_id) END USING utf8mb4) COLLATE utf8mb4_bin`;
}

function artistNames(value) {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  return Array.isArray(value) ? value.filter(a => typeof a === 'string' && a.trim())
    .slice(0, 30).map(a => Array.from(a.trim()).slice(0, 255).join('')) : [];
}

function cleanTitle(value) {
  return typeof value === 'string' ? Array.from(value.trim()).slice(0, 255).join('') : '';
}

async function transaction(work, pool = db.getPool()) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(async (sql, params = []) => (await conn.execute(sql, params))[0]);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

function lockUser(query, userId) {
  return query('SELECT user_id, account_status FROM Users WHERE user_id = ? FOR UPDATE', [userId]);
}

function marks(length) {
  return Array(length).fill('?').join(', ');
}

function micros(iso) {
  return BigInt(Date.parse(iso)) * 1000n + BigInt(iso.slice(23, 26));
}

function matchStrength(incoming, existing) {
  if (incoming.observed_at === existing.observed_at) return 2;
  const offset = micros(incoming.observed_at) - micros(existing.observed_at);
  if (incoming.source_kind !== 'app' && existing.source_kind !== 'app') {
    return Number(offset >= -2000000n && offset <= 2000000n);
  }
  const appIsIncoming = incoming.source_kind === 'app';
  const provider = appIsIncoming ? existing : incoming;
  const appOffset = appIsIncoming ? offset : -offset;
  return Number(provider.listened_ms != null &&
    appOffset >= -BigInt(provider.listened_ms) * 1000n && appOffset <= 5000000n);
}

async function rebuildListens(query, userId, ids) {
  if (!ids.length) return { listens_removed: 0, listens_rebuilt: 0 };
  const placeholders = ids.map(() => 'CAST(? AS UNSIGNED)').join(', ');
  const params = [userId, ...ids];
  const deleted = await query(`DELETE l FROM User_Listens l
    WHERE l.user_id = ? AND l.listen_id IN (${placeholders})
      AND NOT EXISTS (SELECT 1 FROM User_Listen_Observations o WHERE o.listen_id = l.listen_id)`, params);
  await query(`UPDATE User_Listens l
    JOIN (
      SELECT listen_id, MIN(observed_at) AS first_observed,
        MAX(CASE WHEN source_kind = 'spotify_extended' THEN listened_ms END) AS extended_ms,
        MAX(CASE WHEN source_kind = 'app' THEN listened_ms END) AS app_ms,
        MAX(CASE WHEN source_kind = 'app' THEN master_track_id END) AS app_track_id,
        MAX(master_track_id) AS linked_track_id
      FROM User_Listen_Observations WHERE user_id = ? AND listen_id IN (${placeholders}) GROUP BY listen_id
    ) data ON data.listen_id = l.listen_id
    SET l.played_at = data.first_observed, l.listened_ms = COALESCE(data.extended_ms, data.app_ms),
        l.master_track_id = COALESCE(data.app_track_id, data.linked_track_id),
        l.title = COALESCE((SELECT NULLIF(o.title, '') FROM User_Listen_Observations o
          WHERE o.listen_id = l.listen_id AND o.title <> ''
          ORDER BY FIELD(o.source_kind, 'app', 'spotify_extended', 'spotify_recent'), o.observation_id LIMIT 1), 'Unknown track'),
        l.artists = COALESCE((SELECT o.artists FROM User_Listen_Observations o
          WHERE o.listen_id = l.listen_id AND JSON_LENGTH(o.artists) > 0
          ORDER BY FIELD(o.source_kind, 'app', 'spotify_extended', 'spotify_recent'), o.observation_id LIMIT 1), JSON_ARRAY())`, params);
  return { listens_removed: deleted.affectedRows, listens_rebuilt: ids.length - deleted.affectedRows };
}

async function spotifyLinks(query, userId, observations) {
  const ids = [...new Set(observations.filter(o => o.provider === 'Spotify').map(o => o.external_id).filter(Boolean))];
  if (!ids.length) return new Map();
  const rows = await query(`SELECT ps.external_track_id, mt.master_track_id FROM Platform_Sources ps
    JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
    WHERE ps.platform = 'Spotify' AND ps.external_track_id IN (${marks(ids.length)})
      AND ${genuineTrack('mt', '?')}`, [...ids, userId]);
  const idSet = new Set(ids);
  return new Map(rows.filter(row => idSet.has(row.external_track_id)).map(row => [row.external_track_id, row.master_track_id]));
}

async function findMatches(query, userId, kind, observations) {
  const matches = new Map();
  const spotify = observations.filter(o => o.provider === 'Spotify' && o.external_id);
  if (!spotify.length) return matches;
  const windows = spotify.map(o => {
    const before = kind === 'app' ? 5000 : Math.max(2000, o.listened_ms ?? 0);
    const after = kind === 'app' ? 4294967295 : 5000;
    return [o.external_id, sqlTime(o.observed_at), before * 1000, after * 1000];
  });
  const rows = await query(`SELECT incoming.input_index AS position, CAST(l.listen_id AS CHAR) AS id,
      old.source_kind, old.listened_ms, DATE_FORMAT(old.observed_at, '${ISO_FORMAT}') AS observed_at
    FROM JSON_TABLE(?, '$[*]' COLUMNS (
      input_index FOR ORDINALITY, external_id VARCHAR(255) PATH '$[0]',
      played_at DATETIME(6) PATH '$[1]', before_us BIGINT PATH '$[2]', after_us BIGINT PATH '$[3]'
    )) incoming
    JOIN User_Listens l ON l.user_id = ? AND l.provider = 'Spotify'
      AND l.external_id = CONVERT(incoming.external_id USING utf8mb4) COLLATE utf8mb4_bin
    JOIN User_Listen_Observations old ON old.listen_id = l.listen_id
      AND old.observed_at BETWEEN TIMESTAMPADD(MICROSECOND, -incoming.before_us, incoming.played_at)
        AND TIMESTAMPADD(MICROSECOND, incoming.after_us, incoming.played_at)
    WHERE NOT EXISTS (SELECT 1 FROM User_Listen_Observations same
      WHERE same.listen_id = l.listen_id AND same.source_kind = ?)`,
  [JSON.stringify(windows), userId, kind]);
  const strengths = new Map();
  for (const row of rows) {
    const observation = spotify[row.position - 1];
    const strength = matchStrength(observation, row);
    if (!strength) continue;
    if (!strengths.has(observation)) strengths.set(observation, new Map());
    const candidates = strengths.get(observation);
    candidates.set(row.id, Math.max(strength, candidates.get(row.id) || 0));
  }
  const used = new Set();
  for (const strength of [2, 1]) {
    for (const [observation, candidates] of strengths) {
      if (matches.has(observation)) continue;
      const available = [...candidates].filter(([id, score]) => !used.has(id) && score >= strength);
      if (available.length !== 1) continue;
      const [[id]] = available;
      matches.set(observation, id);
      used.add(id);
    }
  }
  return matches;
}

// Each call ingests one source kind while holding the same Users row lock as purge.
async function writeObservations(query, userId, observations) {
  const result = { inserted: 0, duplicates: 0, merged: 0 };
  if (!observations.length) return result;
  const kind = observations[0].source_kind;
  for (let start = 0; start < observations.length; start += CHUNK_SIZE) {
    const chunk = observations.slice(start, start + CHUNK_SIZE);
    const prior = await query(`SELECT source_key FROM User_Listen_Observations
      WHERE user_id = ? AND source_kind = ? AND source_key IN (${marks(chunk.length)})`,
    [userId, kind, ...chunk.map(o => o.source_key)]);
    const seen = new Set(prior.map(o => o.source_key));
    const fresh = [];
    const existingAppUpdates = [];
    for (const observation of chunk) {
      if (seen.has(observation.source_key)) {
        result.duplicates++;
        if (kind === 'app' && Number.isFinite(Number(observation.listened_ms))) {
          existingAppUpdates.push(observation);
        }
      } else {
        fresh.push(observation);
      }
      seen.add(observation.source_key);
    }
    if (existingAppUpdates.length) {
      const affectedListenIds = new Set();
      for (const observation of existingAppUpdates) {
        const obsRows = await query(
          `SELECT observation_id, CAST(listen_id AS CHAR) AS listen_id
           FROM User_Listen_Observations
           WHERE user_id = ? AND source_kind = 'app' AND source_key = ?
           LIMIT 1`,
          [userId, observation.source_key]
        );
        if (obsRows.length) {
          await query(
            `UPDATE User_Listen_Observations
             SET listened_ms = GREATEST(COALESCE(listened_ms, 0), ?)
             WHERE observation_id = ? AND user_id = ?`,
            [Math.max(0, Math.round(Number(observation.listened_ms))), obsRows[0].observation_id, userId]
          );
          if (obsRows[0].listen_id) affectedListenIds.add(String(obsRows[0].listen_id));
        }
      }
      if (affectedListenIds.size > 0) {
        await rebuildListens(query, userId, [...affectedListenIds]);
      }
    }
    if (!fresh.length) continue;
    const links = await spotifyLinks(query, userId, fresh);
    const matches = await findMatches(query, userId, kind, fresh);
    const inserts = fresh.filter(o => !matches.has(o));
    const newIds = new Map();
    const masterId = o => o.master_track_id ?? (o.provider === 'Spotify' ? links.get(o.external_id) : null) ?? null;
    if (inserts.length) {
      await query(`INSERT INTO User_Listens
        (user_id, provider, master_track_id, external_id, played_at, listened_ms, title, artists)
        VALUES ${inserts.map(() => '(' + marks(8) + ')').join(', ')}`,
      inserts.flatMap(o => [userId, o.provider, masterId(o), o.external_id, sqlTime(o.observed_at),
        o.listened_ms, o.title || 'Unknown track', JSON.stringify(o.artists)]));
      // The first generated ID and row order identify this VALUES insert. The user lock
      // excludes other inserts for the same user even when other users are writing.
      const ids = await query(`SELECT CAST(listen_id AS CHAR) AS id FROM User_Listens
        WHERE user_id = ? AND listen_id >= LAST_INSERT_ID() ORDER BY User_Listens.listen_id LIMIT ?`,
      [userId, inserts.length]);
      if (ids.length !== inserts.length) throw Error('Canonical insert could not be linked to observations');
      inserts.forEach((o, index) => newIds.set(o, ids[index].id));
    }
    await query(`INSERT INTO User_Listen_Observations
      (user_id, listen_id, source_kind, source_key, connection_id, provider, master_track_id, external_id,
        observed_at, listened_ms, title, artists)
      VALUES ${fresh.map(() => '(' + marks(12) + ')').join(', ')}`, fresh.flatMap(o => [
      userId, matches.get(o) ?? newIds.get(o), kind, o.source_key, o.connection_id ?? null, o.provider,
      masterId(o), o.external_id, sqlTime(o.observed_at), o.listened_ms, o.title, JSON.stringify(o.artists),
    ]));
    result.inserted += inserts.length;
    result.merged += matches.size;
    await rebuildListens(query, userId, [...matches.values()]);
  }
  return result;
}

function appRows(query, userId, occurrenceId, verifiedYouTube) {
  return query(`SELECT LOWER(h.occurrence_id) AS source_key, h.source_used AS provider,
      mt.master_track_id,
      CASE WHEN h.source_used = 'Local_Upload' THEN (
        SELECT CAST(MIN(lu.upload_id) AS CHAR) FROM Local_Uploads lu
        WHERE lu.master_track_id = h.master_track_id AND lu.owner_id = h.user_id
      ) WHEN h.master_track_id IS NULL THEN h.external_id ELSE (
        SELECT CASE WHEN COUNT(*) = 1 THEN MIN(ps.external_track_id) END FROM Platform_Sources ps
        WHERE ps.master_track_id = mt.master_track_id AND ps.platform = h.source_used
          AND (h.external_id IS NULL OR BINARY ps.external_track_id = BINARY h.external_id)
      ) END AS external_id,
      DATE_FORMAT(TIMESTAMPADD(SECOND, UNIX_TIMESTAMP(h.played_at), '1970-01-01 00:00:00'), '${ISO_FORMAT}') AS observed_at,
      h.duration_listened_seconds * 1000 AS listened_ms, COALESCE(mt.title, h.track_title, '') AS title,
      h.track_artists AS snapshot_artists,
      (SELECT JSON_ARRAYAGG(a.name) FROM Track_Artists ta JOIN Artists a ON a.artist_id = ta.artist_id
       WHERE ta.master_track_id = mt.master_track_id) AS catalog_artists
    FROM Listening_History h
    LEFT JOIN Platform_Sources mapped_source ON h.master_track_id IS NULL AND mapped_source.platform = h.source_used
      AND mapped_source.external_track_id = h.external_id AND BINARY mapped_source.external_track_id = BINARY h.external_id
    LEFT JOIN Master_Tracks mt ON mt.master_track_id = COALESCE(h.master_track_id, mapped_source.master_track_id)
    WHERE h.user_id = ? AND h.occurrence_id IS NOT NULL
      AND (h.master_track_id IS NULL OR mt.master_track_id IS NOT NULL)
      AND (mt.master_track_id IS NULL OR (${genuineTrack('mt', 'h.user_id')}))
      AND (h.source_used <> 'YouTube' OR mt.master_track_id IS NOT NULL OR ?)
      AND NOT EXISTS (SELECT 1 FROM User_Listen_Observations o WHERE o.user_id = h.user_id
        AND o.source_kind = 'app' AND o.source_key = CONVERT(LOWER(h.occurrence_id) USING utf8mb4) COLLATE utf8mb4_bin
        AND COALESCE(o.listened_ms, 0) >= h.duration_listened_seconds * 1000)
      ${occurrenceId ? 'AND h.occurrence_id = ?' : ''}
    ORDER BY h.history_id LIMIT ${CHUNK_SIZE}`, [userId, Boolean(verifiedYouTube), ...(occurrenceId ? [occurrenceId] : [])]);
}

async function syncAppOccurrence(userId, occurrenceId, { verifiedYouTube = false, updateExisting = false, durationMs = null } = {}) {
  if (typeof db.getPool().getConnection !== 'function') return;
  if (updateExisting && occurrenceId) {
    const sourceKey = String(occurrenceId).trim().toLowerCase();
    await transaction(async query => {
      await lockUser(query, userId);
      const existingObs = await query(
        `SELECT observation_id, CAST(listen_id AS CHAR) AS listen_id, listened_ms
         FROM User_Listen_Observations
         WHERE user_id = ? AND source_kind = 'app' AND source_key = ?
         LIMIT 1`,
        [userId, sourceKey]
      );
      if (existingObs.length) {
        const obs = existingObs[0];
        const targetMs = Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0
          ? Math.round(Number(durationMs))
          : 0;
        await query(
          `UPDATE User_Listen_Observations
           SET listened_ms = GREATEST(COALESCE(listened_ms, 0), ?)
           WHERE observation_id = ? AND user_id = ?`,
          [targetMs, obs.observation_id, userId]
        );
        if (obs.listen_id) {
          await rebuildListens(query, userId, [String(obs.listen_id)]);
        }
        return;
      }
      const rows = await appRows(query, userId, occurrenceId, verifiedYouTube);
      await writeObservations(query, userId, rows.map(row => ({
        ...row,
        source_kind: 'app',
        listened_ms: Math.max(Number(row.listened_ms) || 0, Number.isFinite(Number(durationMs)) ? Math.round(Number(durationMs)) : 0),
        artists: artistNames(row.catalog_artists ?? row.snapshot_artists?.split(',').map(a => a.trim())),
      })));
    });
    return;
  }
  await syncAppRows(userId, occurrenceId, verifiedYouTube);
}

async function syncAppRows(userId, occurrenceId, verifiedYouTube) {
  return transaction(async query => {
    await lockUser(query, userId);
    const rows = await appRows(query, userId, occurrenceId, verifiedYouTube);
    await writeObservations(query, userId, rows.map(row => ({
      ...row,
      source_kind: 'app',
      listened_ms: Number(row.listened_ms),
      artists: artistNames(row.catalog_artists ?? row.snapshot_artists?.split(',').map(a => a.trim())),
    })));
    return rows.length;
  });
}

async function backfillApp(userId) {
  while (await syncAppRows(userId) === CHUNK_SIZE) {
    // Release the owner lock between chunks.
  }
}

function extendedObservation(row) {
  if (row?.episode_name || row?.spotify_episode_uri || row?.episode_show_name ||
      /^spotify:(?:audiobook|chapter|episode):/.test(row?.spotify_track_uri)) return 'episodes';
  const uri = row?.spotify_track_uri;
  if (typeof uri === 'string' && uri.startsWith('spotify:local:')) return 'local_files';
  const externalId = typeof uri === 'string' && uri.startsWith('spotify:track:') ? uri.slice(14) : '';
  if (externalId.length !== 22 || !TRACK_ID.test(externalId)) return 'invalid_uri';
  const time = isoUtc(row.ts);
  if (!time) return 'invalid_timestamp';
  const duration = row.ms_played;
  if (!Number.isInteger(duration) || duration < 0 || duration > 4294967295) return 'invalid_duration';
  if (!duration) return 'zero_duration';
  if (duration < THRESHOLD_MS) return 'below_threshold';
  return {
    provider: 'Spotify', source_kind: 'spotify_extended', external_id: externalId, observed_at: time,
    source_key: `v1:${externalId}:${time}:${duration}`, listened_ms: duration,
    title: cleanTitle(row.master_metadata_track_name), artists: artistNames([row.master_metadata_album_artist_name]),
  };
}

async function importExtended(userId, body) {
  if (body?.length > MAX_IMPORT_BYTES) throw httpError(413, 'Spotify history file exceeds 10 MiB');
  if (!Buffer.isBuffer(body) || !body.length) throw httpError(400, 'A Spotify history JSON file is required');
  if (['504b0304', '504b0506', '504b0708'].includes(body.subarray(0, 4).toString('hex'))) {
    throw httpError(400, 'Extract the JSON file from the ZIP before uploading');
  }
  let rows;
  try {
    rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw httpError(400, 'Invalid UTF-8 or JSON in Spotify history file');
  }
  if (!Array.isArray(rows) || !rows.length) throw httpError(400, 'Spotify history must be a non-empty JSON array');
  if (rows.length > 50000) throw httpError(413, 'Spotify history file exceeds 50,000 rows');
  const skipped = { episodes: 0, local_files: 0, invalid_uri: 0, invalid_timestamp: 0, invalid_duration: 0,
    zero_duration: 0, below_threshold: 0 };
  const observations = [];
  for (const row of rows) {
    const o = extendedObservation(row);
    if (typeof o === 'string') skipped[o]++;
    else observations.push(o);
  }
  if (observations.length) await backfillApp(userId);
  const stats = observations.length ? await transaction(async query => {
    await lockUser(query, userId);
    return writeObservations(query, userId, observations);
  }) : { inserted: 0, duplicates: 0, merged: 0 };
  return { rows_received: rows.length, accepted: observations.length, ...stats, threshold_ms: THRESHOLD_MS, skipped };
}

async function spotifySyncStatus(userId, query = db.query) {
  const rows = await query(`SELECT ca.connection_id, ca.granted_scopes, s.enabled, s.status, s.coverage_gap, s.last_error,
      DATE_FORMAT(s.coverage_started_at, '${ISO_FORMAT}') AS coverage_started_at,
      DATE_FORMAT(s.last_success_at, '${ISO_FORMAT}') AS last_success_at,
      DATE_FORMAT(s.next_poll_at, '${ISO_FORMAT}') AS next_poll_at
    FROM Connected_Accounts ca LEFT JOIN Spotify_History_Sync s ON s.connection_id = ca.connection_id
    WHERE ca.user_id = ? AND ca.platform_name = 'Spotify'`, [userId]);
  const row = rows[0];
  const feature = pollingEnabled();
  const hasScope = hasSpotifyScope(row?.granted_scopes);
  const reconnect = Boolean(row && (row.status === 'reconnect_required' || (feature && !hasScope)));
  return {
    status: !feature && row?.enabled ? 'feature_disabled' : reconnect ? 'reconnect_required' : row?.status ?? 'disabled',
    enabled: Boolean(row?.enabled), feature_enabled: feature, connected: Boolean(row),
    has_required_scope: hasScope, reconnect_required: reconnect, coverage_started_at: row?.coverage_started_at ?? null,
    last_success_at: row?.last_success_at ?? null, next_poll_at: row?.next_poll_at ?? null,
    coverage_gap: Boolean(row?.coverage_gap), last_error: row?.last_error ?? null,
  };
}

async function summary(userId) {
  await backfillApp(userId);
  const [rows, spotify_sync] = await Promise.all([
    db.query(`SELECT l.provider, COUNT(*) AS plays, COUNT(DISTINCT ${canonicalKey('l')}) AS distinct_songs,
        COALESCE(SUM(l.listened_ms), 0) AS listened_ms, COUNT(l.listened_ms) AS plays_with_known_time
      FROM User_Listens l WHERE l.user_id = ? AND ${visibleListen('l')}
      GROUP BY l.provider WITH ROLLUP`, [userId]),
    spotifySyncStatus(userId),
  ]);
  const total = { plays: 0, distinct_songs: 0, listened_ms: 0, plays_with_known_time: 0 };
  const providers = [];
  for (const row of rows) {
    const stats = Object.fromEntries(Object.keys(total).map(key => [key, Number(row[key])]));
    if (row.provider == null) Object.assign(total, stats);
    else providers.push({ provider: row.provider, ...stats });
  }
  return { total, providers, spotify_sync, source_coverage: SOURCE_COVERAGE };
}

async function list(userId, options) {
  const { provider, provenance, cursor } = options;
  const limit = positiveInteger(options.limit, 30, 100);
  if (provider !== undefined && !PROVIDERS.includes(provider)) throw httpError(400, 'Invalid provider');
  if (provenance !== undefined && !KINDS.includes(provenance)) throw httpError(400, 'Invalid provenance');
  const after = cursor === undefined ? null : unpackCursor(cursor);
  if (after && (!isoUtc(after.played_at) || isoUtc(after.played_at) !== after.played_at || !decimalId(after.id))) {
    throw httpError(400, 'Invalid cursor');
  }
  await backfillApp(userId);
  const rows = await db.query(`SELECT CAST(l.listen_id AS CHAR) AS id, l.provider, ${canonicalKey('l')} AS track_key,
      l.master_track_id, CASE WHEN l.provider = 'Local_Upload' THEN (
        SELECT CAST(MIN(lu.upload_id) AS CHAR) FROM Local_Uploads lu
        WHERE lu.master_track_id = l.master_track_id AND lu.owner_id = l.user_id
      ) ELSE l.external_id END AS external_id, l.title, l.artists,
      DATE_FORMAT(l.played_at, '${ISO_FORMAT}') AS played_at, l.listened_ms,
      (SELECT GROUP_CONCAT(DISTINCT o.source_kind ORDER BY o.source_kind)
       FROM User_Listen_Observations o WHERE o.listen_id = l.listen_id) AS provenance,
      EXISTS (SELECT 1 FROM Platform_Sources ps WHERE ps.master_track_id = l.master_track_id
        AND ps.is_available = TRUE AND (ps.verification_status = 'Verified' OR
          (ps.platform = 'Local_Upload' AND EXISTS (SELECT 1 FROM Local_Uploads lu
            WHERE lu.source_id = ps.source_id AND lu.owner_id = l.user_id))))
      OR (l.master_track_id IS NULL AND EXISTS (SELECT 1 FROM User_Listen_Observations o
        WHERE o.listen_id = l.listen_id AND o.source_kind = 'app')) AS playable
    FROM User_Listens l
    WHERE l.user_id = ? AND ${visibleListen('l')}
      ${provider ? 'AND l.provider = ?' : ''}
      ${provenance ? 'AND EXISTS (SELECT 1 FROM User_Listen_Observations f WHERE f.listen_id = l.listen_id AND f.source_kind = ?)' : ''}
      ${after ? 'AND (l.played_at < ? OR (l.played_at = ? AND l.listen_id < CAST(? AS UNSIGNED)))' : ''}
    ORDER BY l.played_at DESC, l.listen_id DESC LIMIT ?`, [
    userId, ...(provider ? [provider] : []), ...(provenance ? [provenance] : []),
    ...(after ? [sqlTime(after.played_at), sqlTime(after.played_at), after.id] : []), limit + 1,
  ]);
  const tracks = rows.slice(0, limit).map(row => ({
    ...row, artists: artistNames(row.artists), provenance: KINDS.filter(kind => row.provenance?.split(',').includes(kind)),
    playable: Boolean(row.playable), listened_ms: row.listened_ms == null ? null : Number(row.listened_ms),
  }));
  const last = tracks.at(-1);
  return { tracks, next_cursor: rows.length > limit ? packCursor({ played_at: last.played_at, id: last.id }) : null };
}

async function disableSpotify(query, userId, status = 'disabled') {
  await query(`UPDATE Spotify_History_Sync SET enabled = FALSE, status = ?, cursor_ms = NULL,
    coverage_started_at = NULL, next_poll_at = NULL, last_success_at = NULL, coverage_gap = FALSE,
    consecutive_failures = 0, last_error = NULL, lease_owner = NULL, lease_expires_at = NULL
    WHERE user_id = ?`, [status, userId]);
}

async function purgeObservations(query, userId, scope) {
  const kinds = scope === 'all' ? KINDS.slice(1) : [scope];
  const stats = { observations_removed: 0, listens_removed: 0, listens_rebuilt: 0 };
  if (kinds.includes('spotify_recent')) await disableSpotify(query, userId);
  const filters = [userId, ...kinds];
  while (true) {
    const rows = await query(`SELECT DISTINCT CAST(listen_id AS CHAR) AS id FROM User_Listen_Observations
      WHERE user_id = ? AND source_kind IN (${marks(kinds.length)}) LIMIT ${CHUNK_SIZE}`, filters);
    if (!rows.length) break;
    const ids = rows.map(row => row.id);
    const deleted = await query(`DELETE FROM User_Listen_Observations
      WHERE user_id = ? AND source_kind IN (${marks(kinds.length)}) AND listen_id IN (${ids.map(() => 'CAST(? AS UNSIGNED)').join(', ')})`,
    [...filters, ...ids]);
    const rebuilt = await rebuildListens(query, userId, ids);
    stats.observations_removed += deleted.affectedRows;
    stats.listens_removed += rebuilt.listens_removed;
    stats.listens_rebuilt += rebuilt.listens_rebuilt;
  }
  return stats;
}

async function removeImported(userId, body) {
  const scope = body?.scope === undefined ? 'all' : body.scope;
  if (body?.confirm !== true || !['all', 'spotify_recent', 'spotify_extended'].includes(scope)) {
    throw httpError(400, 'Confirm deletion and provide a valid scope');
  }
  return transaction(async query => {
    await lockUser(query, userId);
    const stats = await purgeObservations(query, userId, scope);
    return { removed: true, scope, ...stats, spotify_sync: await spotifySyncStatus(userId, query) };
  });
}

async function setSpotifySync(userId, enabled) {
  if (typeof enabled !== 'boolean') throw httpError(400, 'enabled must be a boolean');
  return transaction(async query => {
    await lockUser(query, userId);
    await query(`SELECT connection_id FROM Connected_Accounts
      WHERE user_id = ? AND platform_name = 'Spotify' FOR UPDATE`, [userId]);
    const sync = await spotifySyncStatus(userId, query);
    const rejection = !sync.feature_enabled ? [403, 'POLLING_FEATURE_DISABLED', 'Spotify polling is disabled']
      : !sync.connected ? [404, 'NOT_CONNECTED', 'Spotify is not connected']
        : !sync.has_required_scope ? [409, 'MISSING_SCOPE', 'Reconnect Spotify to grant listening history access'] : null;
    if (enabled && rejection) {
      const [status, code, error] = rejection;
      return { status, body: { error, code, spotify_sync: sync } };
    }
    if (enabled) {
      await query(`INSERT INTO Spotify_History_Sync
          (connection_id, user_id, external_user_id, subject_generation, enabled, coverage_started_at, status, next_poll_at)
        SELECT connection_id, user_id, external_user_id, subject_generation, TRUE, UTC_TIMESTAMP(6), 'active', UTC_TIMESTAMP(6)
        FROM Connected_Accounts WHERE user_id = ? AND platform_name = 'Spotify'
        ON DUPLICATE KEY UPDATE
          external_user_id = VALUES(external_user_id),
          subject_generation = VALUES(subject_generation),
          coverage_started_at = IF(enabled, coverage_started_at, COALESCE(coverage_started_at, UTC_TIMESTAMP(6))),
          next_poll_at = IF(enabled, next_poll_at, UTC_TIMESTAMP(6)),
          status = IF(enabled, status, 'active'),
          last_error = IF(enabled, last_error, NULL),
          consecutive_failures = IF(enabled, consecutive_failures, 0),
          coverage_gap = IF(enabled, coverage_gap, FALSE),
          enabled = TRUE`, [userId]);
    } else {
      await purgeObservations(query, userId, 'spotify_recent');
    }
    return { status: 200, body: { spotify_sync: await spotifySyncStatus(userId, query) } };
  });
}

function missingHistoryTable(error) {
  return error?.code === 'ER_NO_SUCH_TABLE' || error?.code === 'ER_BAD_FIELD_ERROR';
}

module.exports = {
  MAX_IMPORT_BYTES, ISO_FORMAT, TRACK_ID, PROVIDERS, SPOTIFY_SCOPE, httpError, privateResponse,
  positiveInteger, decimalId, isoUtc, sqlTime, packCursor, unpackCursor, hasSpotifyScope, pollingEnabled,
  genuineTrack, visibleListen, canonicalKey, artistNames, cleanTitle, transaction, lockUser, writeObservations,
  syncAppOccurrence, backfillApp, importExtended, summary, list, disableSpotify, purgeObservations, removeImported,
  setSpotifySync, missingHistoryTable,
};
