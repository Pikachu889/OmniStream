const db = require('../config/db');
const { ADAPTERS, normalizeArtworkUrl } = require('../providers');
const { normalizeCanonicalGenre } = require('../providers/baseAdapter');
const { getSearchTrie } = require('./dsaRegistry');
const { findBestCandidateMatch } = require('./trackMatcher');
const { scheduleTrackGenreEnrichment } = require('./musicBrainzService');

function isGenreSourceEnumError(err) {
  return Boolean(
    err
    && (err.code === 'WARN_DATA_TRUNCATED'
      || err.code === 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD'
      || err.errno === 1265)
  );
}

async function resolveGenreId(connection, genreName) {
  const [existing] = await connection.execute(
    `SELECT genre_id FROM Genres WHERE LOWER(genre_name) = LOWER(?) LIMIT 1`,
    [genreName]
  );
  if (existing[0]?.genre_id) return existing[0].genre_id;
  const [created] = await connection.execute(
    `INSERT IGNORE INTO Genres (genre_name) VALUES (?)`,
    [genreName]
  );
  if (created.insertId) return created.insertId;
  const [fallback] = await connection.execute(
    `SELECT genre_id FROM Genres WHERE LOWER(genre_name) = LOWER(?) LIMIT 1`,
    [genreName]
  );
  return fallback[0]?.genre_id || null;
}

async function applyVerifiedProviderGenre(connection, { masterTrackId, provider, genreName, genreReference = null }) {
  const canonical = normalizeCanonicalGenre(genreName);
  if (!canonical || !masterTrackId) return false;
  const genreId = await resolveGenreId(connection, canonical);
  if (!genreId) return false;

  let updateRes;
  try {
    [updateRes] = await connection.execute(
      `UPDATE Master_Tracks SET genre_id = ?, genre_source = 'provider'
       WHERE master_track_id = ? AND genre_source = 'unknown'`,
      [genreId, masterTrackId]
    );
  } catch (err) {
    if (!isGenreSourceEnumError(err)) throw err;
    [updateRes] = await connection.execute(
      `UPDATE Master_Tracks SET genre_id = ?, genre_source = 'preserved'
       WHERE master_track_id = ? AND genre_source = 'unknown'`,
      [genreId, masterTrackId]
    );
  }

  if (!updateRes?.affectedRows) return false;

  await connection.execute(
    `INSERT INTO Track_Metadata_Provenance
      (master_track_id, field_name, field_value, source_name, source_recording_id, match_score)
     VALUES (?, 'genre', ?, ?, ?, 100.00)
     ON DUPLICATE KEY UPDATE field_value = VALUES(field_value), match_score = VALUES(match_score), created_at = NOW()`,
    [masterTrackId, canonical, String(provider || 'Provider').slice(0, 40), genreReference ? String(genreReference).slice(0, 64) : null]
  ).catch(() => {});

  return true;
}

async function ensureCatalogTrackArtists(connection, masterTrackId, artists = []) {
  const names = [...new Map(
    (Array.isArray(artists) ? artists : [artists])
      .map((name) => String(name || '').trim().slice(0, 150))
      .filter(Boolean)
      .map((name) => [name.toLocaleLowerCase(), name])
  ).values()];

  for (let index = 0; index < names.length; index += 1) {
    const [existing] = await connection.execute(
      `SELECT artist_id FROM Artists WHERE LOWER(name) = LOWER(?) LIMIT 1`,
      [names[index]]
    );
    let artistId = existing[0]?.artist_id;
    if (!artistId) {
      const [created] = await connection.execute(
        `INSERT INTO Artists (name, is_verified) VALUES (?, FALSE)`,
        [names[index]]
      );
      artistId = created.insertId;
    }
    await connection.execute(
      `INSERT IGNORE INTO Track_Artists (master_track_id, artist_id, role) VALUES (?, ?, ?)`,
      [masterTrackId, artistId, index === 0 ? 'Primary' : 'Featured']
    );
  }
}

function makeHttpError(statusCode, message, code = null) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

async function materializeProviderTrack({
  userId,
  item = {},
  addToSavedTracks = true,
  recordImportEntry = true,
  requirePlayable = false,
  officialOnly = false,
  originType = 'live_search',
  onAfterTrackReady = null,
}) {
  const provider = item.provider;
  const externalId = typeof item.external_id === 'string' ? item.external_id.trim() : '';
  const rawTitle = typeof item.title === 'string' ? item.title.trim() : '';

  if (!ADAPTERS[provider] || !externalId || !rawTitle) {
    throw makeHttpError(400, 'Valid provider, external_id, and title are required');
  }

  const adapter = ADAPTERS[provider];
  if (typeof adapter.verifySource !== 'function') {
    throw makeHttpError(400, 'This provider result cannot be verified for saving');
  }

  const verified = await adapter.verifySource(
    externalId,
    item.canonical_url || item.embed_url,
    officialOnly ? { officialOnly: true } : {}
  );
  if (!verified?.canonical_url || (requirePlayable && verified.playable === false)) {
    throw makeHttpError(
      422,
      verified?.reason || 'The provider could not verify this track result',
      'VERIFICATION_FAILED'
    );
  }

  const title = rawTitle || (typeof verified.title === 'string' ? verified.title.trim() : '');
  const artists = item.artists && (Array.isArray(item.artists) ? item.artists.length > 0 : String(item.artists).trim())
    ? item.artists
    : (verified.artists || []);
  const durationMs = Number(item.duration_ms) || Number(verified.duration_ms) || 0;
  const isrc = item.isrc || verified.isrc || null;

  const verifiedItem = {
    ...item,
    title,
    artists,
    duration_ms: durationMs,
    isrc,
    canonical_url: verified.canonical_url,
    embed_url: verified.embed_url || item.embed_url,
    playable: verified.playable,
  };
  const artworkUrl = normalizeArtworkUrl(verifiedItem.artwork_url || verified.artwork_url);
  // ONLY trust server-verified adapter genre metadata; never client-submitted item.genre
  const verifiedGenreName = normalizeCanonicalGenre(verified.genre_name);
  const verifiedGenreRef = verifiedGenreName && typeof verified.genre_reference === 'string' && verified.genre_reference.trim()
    ? verified.genre_reference.trim().slice(0, 64)
    : (verifiedGenreName ? `${provider.toLowerCase()}:${externalId}`.slice(0, 64) : null);

  let connection;
  try {
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();

    const [bySource] = await connection.execute(
      `SELECT master_track_id FROM Platform_Sources
       WHERE platform = ? AND external_track_id = ? LIMIT 1`,
      [provider, externalId]
    );

    let masterTrackId = bySource[0]?.master_track_id || null;
    const existingSource = Boolean(bySource.length);
    let createdNewTrack = false;
    let appliedProviderGenre = false;

    if (!masterTrackId && isrc) {
      const [byIsrc] = await connection.execute(
        `SELECT master_track_id FROM Master_Tracks WHERE isrc_code = ? AND is_demo = FALSE LIMIT 1`,
        [isrc]
      );
      if (byIsrc.length) masterTrackId = byIsrc[0].master_track_id;
    }

    if (!masterTrackId) {
      const [candidates] = await connection.execute(
        `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.is_demo,
                GROUP_CONCAT(DISTINCT a.name SEPARATOR ' ') AS artists
         FROM Master_Tracks mt
         LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
         LEFT JOIN Artists a ON a.artist_id = ta.artist_id
         WHERE mt.status = 'Active' AND mt.is_demo = FALSE
         GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.is_demo
         LIMIT 200`
      );
      const match = findBestCandidateMatch(verifiedItem, candidates || []);
      if (match.outcome === 'auto_match') {
        masterTrackId = match.master_track_id;
      } else {
        const durationSec = Math.max(Math.round((Number(durationMs) || 0) / 1000), 1);
        if (verifiedGenreName) {
          const providerGenreId = await resolveGenreId(connection, verifiedGenreName);
          if (providerGenreId) {
            let trackRes;
            try {
              [trackRes] = await connection.execute(
                `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, isrc_code, status, is_demo, genre_source, artwork_url)
                 VALUES (?, ?, ?, ?, 'Active', FALSE, 'provider', ?)`,
                [providerGenreId, title.slice(0, 255), durationSec, isrc || null, artworkUrl]
              );
            } catch (err) {
              if (!isGenreSourceEnumError(err)) throw err;
              [trackRes] = await connection.execute(
                `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, isrc_code, status, is_demo, genre_source, artwork_url)
                 VALUES (?, ?, ?, ?, 'Active', FALSE, 'preserved', ?)`,
                [providerGenreId, title.slice(0, 255), durationSec, isrc || null, artworkUrl]
              );
            }
            masterTrackId = trackRes.insertId;
            createdNewTrack = true;
            appliedProviderGenre = true;
            await connection.execute(
              `INSERT INTO Track_Metadata_Provenance
                (master_track_id, field_name, field_value, source_name, source_recording_id, match_score)
               VALUES (?, 'genre', ?, ?, ?, 100.00)
               ON DUPLICATE KEY UPDATE field_value = VALUES(field_value), match_score = VALUES(match_score), created_at = NOW()`,
              [masterTrackId, verifiedGenreName, provider, verifiedGenreRef]
            ).catch(() => {});
          }
        }
        if (!masterTrackId) {
          const [genres] = await connection.execute(
            `SELECT genre_id FROM Genres WHERE genre_name = 'Unclassified' LIMIT 1`
          );
          let genreId = genres[0]?.genre_id;
          if (!genreId) {
            const [genreResult] = await connection.execute(
              `INSERT INTO Genres (genre_name) VALUES ('Unclassified')`
            );
            genreId = genreResult.insertId;
          }
          const [trackRes] = await connection.execute(
            `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, isrc_code, status, is_demo, genre_source, artwork_url)
             VALUES (?, ?, ?, ?, 'Active', FALSE, 'unknown', ?)`,
            [genreId, title.slice(0, 255), durationSec, isrc || null, artworkUrl]
          );
          masterTrackId = trackRes.insertId;
          createdNewTrack = true;
        }
      }
    }

    if (!createdNewTrack && verifiedGenreName) {
      appliedProviderGenre = await applyVerifiedProviderGenre(connection, {
        masterTrackId,
        provider,
        genreName: verifiedGenreName,
        genreReference: verifiedGenreRef,
      });
    }

    if (artworkUrl) {
      await connection.execute(
        `UPDATE Master_Tracks SET artwork_url = COALESCE(artwork_url, ?) WHERE master_track_id = ?`,
        [artworkUrl, masterTrackId]
      );
    }

    await ensureCatalogTrackArtists(connection, masterTrackId, verifiedItem.artists);

    if (!existingSource) {
      const [srcRes] = await connection.execute(
        `INSERT INTO Platform_Sources
           (master_track_id, platform, external_track_id, stream_uri, is_available, verification_status, last_verified_at)
         VALUES (?, ?, ?, ?, ?, ?, NOW())`,
        [
          masterTrackId,
          provider,
          externalId,
          verifiedItem.canonical_url,
          verifiedItem.playable !== false,
          verifiedItem.playable !== false ? 'Verified' : 'Unavailable',
        ]
      );

      await connection.execute(
        `INSERT INTO Source_Provenance
           (source_id, master_track_id, provider, external_id, origin_type, imported_by_user_id, rights_attribution_url)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [srcRes.insertId, masterTrackId, provider, externalId, originType, userId, item.canonical_url || null]
      );
    } else {
      await connection.execute(
        `UPDATE Platform_Sources SET is_available = ?, verification_status = ?, last_verified_at = NOW(), stream_uri = ?
         WHERE platform = ? AND external_track_id = ?`,
        [
          verifiedItem.playable !== false,
          verifiedItem.playable !== false ? 'Verified' : 'Unavailable',
          verifiedItem.canonical_url,
          provider,
          externalId,
        ]
      );
    }

    if (addToSavedTracks) {
      await connection.execute(
        `INSERT IGNORE INTO User_Saved_Tracks (user_id, master_track_id) VALUES (?, ?)`,
        [userId, masterTrackId]
      );
    }

    if (recordImportEntry) {
      await connection.execute(
        `INSERT IGNORE INTO User_Import_Entries
           (user_id, master_track_id, provider, source_type, external_track_id, provider_url)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [userId, masterTrackId, provider, originType, externalId, verifiedItem.canonical_url]
      );
    }

    if (typeof onAfterTrackReady === 'function') {
      await onAfterTrackReady(connection, masterTrackId, verifiedItem);
    }

    await connection.commit();
    getSearchTrie(true).catch(() => {});
    if (!appliedProviderGenre) {
      scheduleTrackGenreEnrichment(masterTrackId, {
        title,
        artists: verifiedItem.artists,
        album_title: verifiedItem.album_title || verified.album_title || null,
        isrc,
        duration_ms: durationMs,
      });
    }

    return {
      master_track_id: Number(masterTrackId),
      existing_source: existingSource,
      canonical_url: verifiedItem.canonical_url,
    };
  } catch (err) {
    if (connection) await connection.rollback().catch(() => {});
    throw err;
  } finally {
    if (connection) connection.release();
  }
}

module.exports = {
  isGenreSourceEnumError,
  resolveGenreId,
  applyVerifiedProviderGenre,
  ensureCatalogTrackArtists,
  materializeProviderTrack,
};
