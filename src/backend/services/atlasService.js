const {
  ISO_FORMAT, PROVIDERS, genuineTrack, visibleListen, canonicalKey, artistNames, transaction, backfillApp,
  positiveInteger, isoUtc, sqlTime, packCursor, unpackCursor, httpError,
} = require('./listeningHistoryService');

function jsonArray(value) {
  if (typeof value === 'string') return JSON.parse(value);
  return value ?? [];
}

function parseOptions(options) {
  const { scope = 'combined', provider, genre_id, q = '', cursor } = options;
  if (!['saved', 'recent', 'combined'].includes(scope)) throw httpError(400, 'Invalid Atlas scope');
  if (provider !== undefined && !PROVIDERS.includes(provider)) throw httpError(400, 'Invalid provider');
  if (typeof q !== 'string' || q.length > 100) throw httpError(400, 'Search must be at most 100 characters');
  const unsorted = typeof genre_id === 'string' && genre_id.toLowerCase() === 'unsorted';
  const genre = unsorted ? 'unsorted' : genre_id === undefined ? undefined : positiveInteger(genre_id, undefined, 2147483647);
  const limit = positiveInteger(options.limit, 60, 100);
  const recentDays = positiveInteger(options.recent_days, 90, 365);
  const after = cursor === undefined ? null : unpackCursor(cursor);
  if (after && (typeof after.key !== 'string' || !/^(?:mt:[1-9]\d*|(?:Spotify|YouTube|SoundCloud):.+)$/.test(after.key)
    || after.key.length > 270 || after.key.trim() !== after.key || isoUtc(after.sort_at) !== after.sort_at || !after.sort_at
    || isoUtc(after.as_of) !== after.as_of || !after.as_of)) {
    throw httpError(400, 'Invalid cursor');
  }
  return { scope, provider, genre, search: q.trim(), limit, recentDays, after };
}

function atlasQuery(userId, options, asOf) {
  const { scope, provider, genre, search, recentDays } = options;
  const params = [userId, recentDays, sqlTime(asOf)];
  if (provider) params.push(provider);
  if (typeof genre === 'number') params.push(genre);
  if (search) params.push(search, search, search);
  const cte = `WITH viewer AS (
    SELECT CAST(? AS UNSIGNED) AS id, TIMESTAMPADD(DAY, -CAST(? AS SIGNED), CAST(? AS DATETIME(6))) AS cutoff
  ), saved AS (
    SELECT s.master_track_id, CONVERT(CONCAT('mt:', s.master_track_id) USING utf8mb4) COLLATE utf8mb4_bin AS track_key,
      TIMESTAMPADD(SECOND, UNIX_TIMESTAMP(s.saved_at), '1970-01-01 00:00:00') AS saved_at
    FROM viewer v JOIN User_Saved_Tracks s ON s.user_id = v.id
    JOIN Master_Tracks mt ON mt.master_track_id = s.master_track_id AND ${genuineTrack('mt', 'v.id')}
  ), valid_listens AS (
    SELECT l.listen_id, l.provider, l.master_track_id,
      CASE WHEN l.provider = 'Local_Upload' THEN (
        SELECT CAST(MIN(lu.upload_id) AS CHAR) FROM Local_Uploads lu
        WHERE lu.master_track_id = l.master_track_id AND lu.owner_id = v.id
      ) ELSE l.external_id END AS external_id,
      l.played_at, l.title, l.artists, ${canonicalKey('l')} AS track_key, (l.played_at >= v.cutoff) AS is_recent
    FROM viewer v JOIN User_Listens l ON l.user_id = v.id
    WHERE ${visibleListen('l')}
  ), ranked AS (
    SELECT l.*, ROW_NUMBER() OVER (PARTITION BY l.track_key ORDER BY l.played_at DESC, l.listen_id DESC) AS position,
      COUNT(*) OVER (PARTITION BY l.track_key) AS plays,
      SUM(l.is_recent) OVER (PARTITION BY l.track_key) AS recent_plays
    FROM valid_listens l
  ), track_keys AS (
    SELECT track_key, master_track_id FROM saved
      ${scope === 'recent' ? 'WHERE FALSE' : ''}
    UNION
    SELECT track_key, master_track_id FROM ranked
      WHERE position = 1 AND ${scope === 'saved' ? 'FALSE' : 'recent_plays > 0'}
  ), available AS (
    SELECT k.track_key, ps.platform AS provider,
      CONVERT(CASE WHEN ps.platform = 'Local_Upload' THEN CAST(lu.upload_id AS CHAR) ELSE ps.external_track_id END
        USING utf8mb4) COLLATE utf8mb4_bin AS external_id, 'available' AS relationship
    FROM track_keys k JOIN Platform_Sources ps ON ps.master_track_id = k.master_track_id AND ps.is_available = TRUE
    CROSS JOIN viewer v
    LEFT JOIN Local_Uploads lu ON lu.source_id = ps.source_id AND lu.owner_id = v.id AND ps.platform = 'Local_Upload'
    WHERE ps.platform <> 'Local_Upload' OR lu.upload_id IS NOT NULL
  ), sources AS (
    SELECT * FROM available
    UNION DISTINCT
    SELECT l.track_key, l.provider, l.external_id, 'listened'
    FROM valid_listens l JOIN track_keys k USING (track_key)
  ), details AS (
    SELECT k.track_key, k.master_track_id, COALESCE(mt.title, l.title) AS title, l.artists AS snapshot_artists,
      COALESCE(l.external_id, (SELECT MIN(a.external_id) FROM available a WHERE a.track_key = k.track_key)) AS external_id,
      g.genre_id, g.genre_name, s.saved_at, l.played_at AS last_played_at,
      GREATEST(COALESCE(s.saved_at, l.played_at), COALESCE(l.played_at, s.saved_at)) AS sort_at,
      COALESCE(l.plays, 0) AS plays, COALESCE(l.recent_plays, 0) AS recent_plays
    FROM track_keys k
    LEFT JOIN saved s USING (track_key)
    LEFT JOIN ranked l ON l.track_key = k.track_key AND l.position = 1
    LEFT JOIN Master_Tracks mt ON mt.master_track_id = k.master_track_id
    LEFT JOIN Genres g ON g.genre_id = mt.genre_id AND mt.genre_source <> 'unknown'
      AND LOWER(g.genre_name) NOT IN ('unknown', 'unclassified')
  ), filtered AS (
    SELECT d.* FROM details d WHERE 1 = 1
      ${provider ? 'AND EXISTS (SELECT 1 FROM sources src WHERE src.track_key = d.track_key AND src.provider = ?)' : ''}
      ${genre === 'unsorted' ? 'AND d.genre_id IS NULL' : typeof genre === 'number' ? 'AND d.genre_id = ?' : ''}
      ${search ? `AND (LOCATE(LOWER(?), LOWER(d.title)) > 0
        OR EXISTS (SELECT 1 FROM Track_Artists ta JOIN Artists a USING (artist_id)
          WHERE ta.master_track_id = d.master_track_id AND LOCATE(LOWER(?), LOWER(a.name)) > 0)
        OR EXISTS (SELECT 1 FROM JSON_TABLE(COALESCE(d.snapshot_artists, JSON_ARRAY()), '$[*]'
          COLUMNS (artist_name VARCHAR(255) PATH '$')) names WHERE LOCATE(LOWER(?), LOWER(names.artist_name)) > 0))` : ''}
  )`;
  return { cte, params };
}

async function getAtlas(userId, options) {
  const input = parseOptions(options);
  const { scope, recentDays, limit, after } = input;
  await backfillApp(userId);
  return transaction(async query => {
    const asOf = after?.as_of ?? (await query(`SELECT DATE_FORMAT(UTC_TIMESTAMP(6), '${ISO_FORMAT}') AS as_of`))[0].as_of;
    const { cte, params } = atlasQuery(userId, input, asOf);
    const rows = await query(`${cte}, page AS (
      SELECT * FROM filtered f
      ${after ? 'WHERE (f.sort_at < ? OR (f.sort_at = ? AND f.track_key < ?))' : ''}
      ORDER BY f.sort_at DESC, f.track_key DESC LIMIT ?
    )
    SELECT p.*, DATE_FORMAT(p.sort_at, '${ISO_FORMAT}') AS sort_iso,
      DATE_FORMAT(p.saved_at, '${ISO_FORMAT}') AS saved_iso,
      DATE_FORMAT(p.last_played_at, '${ISO_FORMAT}') AS played_iso,
      (SELECT JSON_ARRAYAGG(JSON_OBJECT('artist_id', a.artist_id, 'name', a.name))
        FROM Track_Artists ta JOIN Artists a USING (artist_id) WHERE ta.master_track_id = p.master_track_id) AS artists,
      (SELECT JSON_ARRAYAGG(JSON_OBJECT('provider', s.provider, 'external_id', s.external_id, 'relationship', s.relationship))
        FROM sources s WHERE s.track_key = p.track_key) AS sources
    FROM page p ORDER BY p.sort_at DESC, p.track_key DESC`,
    [...params, ...(after ? [sqlTime(after.sort_at), sqlTime(after.sort_at), after.key] : []), limit + 1]);
    const providers = await query(`${cte}
      SELECT s.provider, COUNT(DISTINCT f.track_key) AS track_count,
        COUNT(DISTINCT CASE WHEN f.saved_at IS NOT NULL THEN f.track_key END) AS saved_count,
        COUNT(DISTINCT CASE WHEN s.relationship = 'listened' THEN f.track_key END) AS listened_count
      FROM filtered f JOIN sources s USING (track_key) GROUP BY s.provider ORDER BY s.provider`, params);
    const genres = await query(`${cte}
      SELECT genre_id AS id, COALESCE(genre_name, 'Unsorted') AS name, COUNT(*) AS track_count
      FROM filtered GROUP BY genre_id, genre_name ORDER BY genre_id IS NULL, name, id`, params);

    const tracks = rows.slice(0, limit).map(row => {
      const sources = jsonArray(row.sources).sort((a, b) => PROVIDERS.indexOf(a.provider) - PROVIDERS.indexOf(b.provider)
        || a.relationship.localeCompare(b.relationship) || String(a.external_id).localeCompare(String(b.external_id), 'en'));
      const artists = jsonArray(row.artists).sort((a, b) => a.artist_id - b.artist_id).map(artist => ({
        key: 'Local:artist:' + artist.artist_id, name: artist.name, artist_id: artist.artist_id,
        provider: 'Local', external_id: String(artist.artist_id),
      }));
      if (!artists.length) {
        const provider = sources.find(source => source.relationship === 'listened')?.provider ?? sources[0]?.provider;
        for (const name of new Set(artistNames(row.snapshot_artists))) {
          artists.push({ key: provider + ':artist-name:' + name, name, artist_id: null, provider, external_id: null });
        }
      }
      return {
        key: row.track_key, master_track_id: row.master_track_id, external_id: row.external_id, title: row.title,
        artists, genre: row.genre_id == null ? null : { id: row.genre_id, name: row.genre_name }, sources,
        saved_at: row.saved_iso, last_played_at: row.played_iso, plays: Number(row.plays), recent_plays: Number(row.recent_plays),
      };
    });
    const last = rows[limit - 1];
    return {
      scope, recent_window_days: recentDays, tracks,
      facets: {
        providers: providers.map(row => ({
          provider: row.provider, track_count: Number(row.track_count), saved_count: Number(row.saved_count),
          listened_count: Number(row.listened_count),
        })),
        genres: genres.map(row => ({ ...row, id: row.id ?? 'unsorted', track_count: Number(row.track_count) })),
      },
      next_cursor: rows.length > limit ? packCursor({ key: last.track_key, sort_at: last.sort_iso, as_of: asOf }) : null,
    };
  });
}

module.exports = { getAtlas };
