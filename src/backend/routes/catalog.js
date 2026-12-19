const express = require('express');
const db = require('../config/db');
const { LRUCache } = require('../../dsa');
const { getSearchTrie } = require('../services/dsaRegistry');
const { ADAPTERS, normalizeArtworkUrl } = require('../providers');
const { optionalAuth, requireAuth } = require('../middleware/auth');
const { findBestCandidateMatch } = require('../services/trackMatcher');
const { verifyPlatformSourceRow } = require('../services/playbackResolver');
const {
  searchMusicBrainzArtists,
  scheduleTrackGenreEnrichment,
} = require('../services/musicBrainzService');

const router = express.Router();

// Ephemeral in-memory cache (60s TTL) to avoid redundant quota hits (especially YouTube search.list)
const catalogSearchCache = new LRUCache(100);
const CACHE_TTL_MS = 60 * 1000;
const DEFAULT_PROVIDER_SEARCH_DEADLINE_MS = 12_000;

function getProviderSearchDeadlineMs() {
  const configured = Number(process.env.PROVIDER_SEARCH_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_PROVIDER_SEARCH_DEADLINE_MS;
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

router.get('/artists', async (req, res, next) => {
  try {
    const query = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';
    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 50);
    const search = `%${query.replace(/[\\%_]/g, '\\$&')}%`;
    const localArtists = await db.query(
      `SELECT artist_id, name, image_url
       FROM Artists
       WHERE ? = '' OR name LIKE ?
       ORDER BY name ASC
       LIMIT ?`,
      [query, search, limit]
    );
    const artists = [];
    const seenNames = new Set();
    let globalSearchStatus = query.length >= 2 ? 'available' : 'not_searched';

    if (query.length >= 2) {
      try {
        const globalArtists = await searchMusicBrainzArtists(query, limit);
        for (const match of globalArtists) {
          const key = match.name.toLocaleLowerCase();
          if (seenNames.has(key)) continue;
          seenNames.add(key);

          let artist = localArtists.find((item) => String(item.name || '').toLocaleLowerCase() === key);
          if (!artist) {
            const existing = await db.query(
              `SELECT artist_id, name, image_url FROM Artists WHERE LOWER(name) = LOWER(?) LIMIT 1`,
              [match.name]
            );
            artist = existing[0];
          }
          if (!artist) {
            const created = await db.query(
              `INSERT INTO Artists (name, is_verified) VALUES (?, FALSE)`,
              [match.name]
            );
            artist = { artist_id: created.insertId, name: match.name, image_url: null };
          }
          artists.push(artist);
        }
      } catch (error) {
        globalSearchStatus = 'unavailable';
        console.warn('[musicbrainz-artist-search]', error.status || error.name || 'error');
      }
    }

    for (const artist of localArtists) {
      const key = String(artist.name || '').toLocaleLowerCase();
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      artists.push(artist);
    }

    return res.json({ artists: artists.slice(0, limit), global_search_status: globalSearchStatus });
  } catch (error) {
    next(error);
  }
});

router.get('/artist-suggestions', async (req, res, next) => {
  try {
    const ids = [...new Set(String(req.query.artist_ids || '').split(',')
      .map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0))].slice(0, 5);
    if (!ids.length) return res.json({ tracks: [] });
    const placeholders = ids.map(() => '?').join(', ');
    const tracks = await db.query(
      `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.genre_id,
              g.genre_name, COALESCE(album.cover_art_url, mt.artwork_url) AS cover_art_url,
              GROUP_CONCAT(DISTINCT artists.name ORDER BY artists.name SEPARATOR ', ') AS artists,
              GROUP_CONCAT(DISTINCT verified.platform ORDER BY verified.platform SEPARATOR ',') AS verified_platforms,
              COUNT(DISTINCT verified.source_id) AS available_sources
       FROM Master_Tracks mt
       INNER JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Albums album ON album.album_id = mt.album_id
       INNER JOIN Track_Artists selected_artist ON selected_artist.master_track_id = mt.master_track_id
       INNER JOIN Artists selected ON selected.artist_id = selected_artist.artist_id
       INNER JOIN Platform_Sources verified ON verified.master_track_id = mt.master_track_id
         AND verified.platform IN ('Spotify', 'YouTube', 'SoundCloud')
         AND verified.is_available = TRUE AND verified.verification_status = 'Verified'
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists artists ON artists.artist_id = ta.artist_id
       WHERE selected_artist.artist_id IN (${placeholders}) AND mt.status = 'Active' AND mt.is_demo = FALSE
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.genre_id, g.genre_name,
                album.cover_art_url, mt.artwork_url
       ORDER BY mt.total_plays DESC, mt.title ASC LIMIT 30`,
      ids
    );
    return res.json({ tracks, artist_ids: ids });
  } catch (error) {
    next(error);
  }
});

async function runLocalSearch(rawQuery, limit, userId) {
  if (!userId) return [];
  const likePattern = `%${rawQuery}%`;
  const rows = await db.query(
    `SELECT mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name,
            MAX(al.title) AS album_title,
            COALESCE(MAX(al.cover_art_url), MAX(mt.artwork_url)) AS cover_art_url,
            COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.image_url END), MAX(a.image_url)) AS artist_image_url,
            COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.name END), MAX(a.name)) AS primary_artist_name,
            GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists,
            MAX(CASE WHEN lu.upload_id IS NOT NULL THEN 1 ELSE 0 END) AS is_local_upload,
            MAX(lu.upload_id) AS upload_id,
            MAX(lu.original_filename) AS original_filename,
            MAX(CASE WHEN ust.user_id IS NOT NULL THEN 1 ELSE 0 END) AS is_saved
     FROM Master_Tracks mt
     INNER JOIN Genres g ON g.genre_id = mt.genre_id
     LEFT JOIN Albums al ON al.album_id = mt.album_id
     LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
     LEFT JOIN Artists a ON a.artist_id = ta.artist_id
     LEFT JOIN User_Saved_Tracks ust
       ON ust.master_track_id = mt.master_track_id AND ust.user_id = ?
     LEFT JOIN Local_Uploads lu
       ON lu.master_track_id = mt.master_track_id AND lu.owner_id = ?
     WHERE mt.status = 'Active' AND mt.is_demo = FALSE
       AND (ust.user_id IS NOT NULL OR lu.upload_id IS NOT NULL)
       AND (mt.title LIKE ? OR a.name LIKE ? OR lu.original_filename LIKE ?)
     GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name
     ORDER BY is_local_upload DESC, mt.total_plays DESC, MAX(ust.saved_at) DESC
     LIMIT ?`,
    [userId, userId, likePattern, likePattern, likePattern, limit]
  );
  return rows.map((row) => {
    const isLocalUpload = Boolean(Number(row.is_local_upload));
    return {
      ...row,
      is_local_upload: isLocalUpload,
      is_saved: Boolean(Number(row.is_saved)),
      source_scope: isLocalUpload ? 'local_upload' : 'local',
      distance: 0,
    };
  });
}

router.get('/search', optionalAuth, async (req, res, next) => {
  try {
    const rawQuery = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!rawQuery) {
      return res.json({
        query: '',
        local_results: [],
        provider_results: [],
        provider_status: {},
        cached: false,
      });
    }
    if (rawQuery.length > 100) {
      return res.status(400).json({ error: 'Query length must not exceed 100 characters' });
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 5, 1), 10);
    const requestedProviders = typeof req.query.providers === 'string' && req.query.providers.trim()
      ? req.query.providers.split(',').map((s) => s.trim()).filter((p) => ADAPTERS[p])
      : Object.keys(ADAPTERS);

    const cacheKey = `${req.user?.user_id || 'anonymous'}|${rawQuery.toLowerCase()}|${requestedProviders.slice().sort().join(',')}|${limit}`;
    const cachedEntry = catalogSearchCache.get(cacheKey);
    if (cachedEntry && Date.now() < cachedEntry.expiresAt) {
      return res.json({ ...cachedEntry.payload, cached: true });
    }

    const localPromise = runLocalSearch(rawQuery, limit, req.user?.user_id).catch(() => []);

    const providerStatus = {};
    const providerTasks = [];

    for (const providerName of requestedProviders) {
      const adapter = ADAPTERS[providerName];
      if (!adapter.isSearchConfigured()) {
        providerStatus[providerName] = { status: 'disabled', count: 0, retry_after_seconds: null };
        continue;
      }
      providerTasks.push({
        providerName,
        promise: adapter.searchTracks(rawQuery, limit, {
          signal: AbortSignal.timeout(getProviderSearchDeadlineMs()),
        }),
      });
    }

    const [localResults, settledProviders] = await Promise.all([
      localPromise,
      Promise.allSettled(providerTasks.map((t) => t.promise)),
    ]);

    const providerResults = [];
    for (let i = 0; i < providerTasks.length; i++) {
      const { providerName } = providerTasks[i];
      const outcome = settledProviders[i];
      if (outcome.status === 'fulfilled') {
        const items = outcome.value || [];
        providerStatus[providerName] = { status: 'ok', count: items.length, retry_after_seconds: null };
        for (const item of items) {
          providerResults.push({ ...item, source_scope: 'live_provider' });
        }
      } else {
        const err = outcome.reason;
        const errorCode = err?.code || 'UPSTREAM_ERROR';
        let status = 'error';
        if (errorCode === 'RATE_LIMITED') status = 'rate_limited';
        else if (errorCode === 'QUOTA_EXCEEDED') status = 'quota_exceeded';
        else if (errorCode === 'TIMEOUT') status = 'timeout';
        else if (['ACCESS_DENIED', 'ACCOUNT_NOT_ALLOWED', 'MISSING_SCOPE', 'PROVIDER_NOT_ENABLED'].includes(errorCode)) {
          status = 'forbidden';
        }
        providerStatus[providerName] = {
          status,
          count: 0,
          retry_after_seconds: err?.retryAfterSeconds ?? null,
          error: err?.message || 'Provider search failed',
          code: errorCode,
          recovery: err?.recovery || '',
          operation: err?.operation || null,
          request_id: err?.requestId || null,
        };
      }
    }

    const payload = {
      query: rawQuery,
      local_results: localResults,
      provider_results: providerResults,
      provider_status: providerStatus,
    };

    catalogSearchCache.put(cacheKey, {
      payload,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });

    return res.json({ ...payload, cached: false });
  } catch (err) {
    next(err);
  }
});

router.post('/save', requireAuth, async (req, res, next) => {
  let connection;
  try {
    const item = req.body || {};
    const provider = item.provider;
    const externalId = typeof item.external_id === 'string' ? item.external_id.trim() : '';
    const title = typeof item.title === 'string' ? item.title.trim() : '';

    if (!ADAPTERS[provider] || !externalId || !title) {
      return res.status(400).json({ error: 'Valid provider, external_id, and title are required' });
    }

    const adapter = ADAPTERS[provider];
    if (typeof adapter.verifySource !== 'function') {
      return res.status(400).json({ error: 'This provider result cannot be verified for saving' });
    }
    const verified = await adapter.verifySource(externalId, item.canonical_url || item.embed_url);
    if (!verified?.canonical_url) {
      return res.status(422).json({ error: 'The provider could not verify this track result' });
    }

    const verifiedItem = {
      ...item,
      canonical_url: verified.canonical_url,
      embed_url: verified.embed_url || item.embed_url,
      playable: verified.playable,
    };
    const artworkUrl = normalizeArtworkUrl(verifiedItem.artwork_url);
    const userId = req.user.user_id;
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();

    const [bySource] = await connection.execute(
      `SELECT master_track_id FROM Platform_Sources
       WHERE platform = ? AND external_track_id = ? LIMIT 1`,
      [provider, externalId]
    );

    let masterTrackId = bySource[0]?.master_track_id || null;
    const existingSource = Boolean(bySource.length);
    if (!masterTrackId && item.isrc) {
      const [byIsrc] = await connection.execute(
        `SELECT master_track_id FROM Master_Tracks WHERE isrc_code = ? AND is_demo = FALSE LIMIT 1`,
        [item.isrc]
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
      const match = findBestCandidateMatch(item, candidates || []);
      if (match.outcome === 'auto_match') {
        masterTrackId = match.master_track_id;
      } else {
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
        const durationSec = Math.max(Math.round((Number(item.duration_ms) || 0) / 1000), 1);
        const [trackRes] = await connection.execute(
          `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, isrc_code, status, is_demo, genre_source, artwork_url)
           VALUES (?, ?, ?, ?, 'Active', FALSE, 'unknown', ?)`,
          [genreId, title.slice(0, 255), durationSec, item.isrc || null, artworkUrl]
        );
        masterTrackId = trackRes.insertId;
      }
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
         VALUES (?, ?, ?, ?, 'live_search', ?, ?)`,
        [srcRes.insertId, masterTrackId, provider, externalId, userId, item.canonical_url || null]
      );
    } else {
      await connection.execute(
        `UPDATE Platform_Sources SET is_available = ?, verification_status = ?, last_verified_at = NOW(), stream_uri = ?
         WHERE platform = ? AND external_track_id = ?`,
        [verifiedItem.playable !== false, verifiedItem.playable !== false ? 'Verified' : 'Unavailable', verifiedItem.canonical_url, provider, externalId]
      );
    }

    await connection.execute(
      `INSERT IGNORE INTO User_Saved_Tracks (user_id, master_track_id) VALUES (?, ?)`,
      [userId, masterTrackId]
    );
    await connection.execute(
      `INSERT IGNORE INTO User_Import_Entries
         (user_id, master_track_id, provider, source_type, external_track_id, provider_url)
       VALUES (?, ?, ?, 'live_search', ?, ?)`,
      [userId, masterTrackId, provider, externalId, verifiedItem.canonical_url]
    );
    await connection.commit();
    getSearchTrie(true).catch(() => {});
    scheduleTrackGenreEnrichment(masterTrackId, {
      title,
      artists: verifiedItem.artists,
      isrc: item.isrc,
      duration_ms: item.duration_ms,
    });

    return res.status(201).json({ saved: true, master_track_id: masterTrackId });
  } catch (err) {
    if (connection) await connection.rollback().catch(() => {});
    next(err);
  } finally {
    if (connection) connection.release();
  }
});

router.get('/review-queue', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT mr.review_id, mr.candidate_master_track_id, mt.title AS candidate_title,
              mr.provider, mr.external_id, mr.provider_url, mr.artwork_url, mr.title, mr.artists,
              mr.duration_ms, mr.match_score, mr.status, mr.created_at
       FROM Match_Review_Queue mr
       INNER JOIN Master_Tracks mt ON mt.master_track_id = mr.candidate_master_track_id
       WHERE mr.user_id = ? AND mr.status = 'Pending'
       ORDER BY mr.created_at DESC`,
      [req.user.user_id]
    );
    return res.json({ items: rows });
  } catch (err) {
    next(err);
  }
});

router.post('/review-queue/:reviewId/resolve', requireAuth, async (req, res, next) => {
  let connection;
  try {
    const reviewId = Number(req.params.reviewId);
    const action = String(req.body?.action || '');
    if (!Number.isInteger(reviewId) || reviewId <= 0 || !['merge', 'separate', 'dismiss'].includes(action)) {
      return res.status(400).json({ error: 'Use a valid review id and action: merge, separate, or dismiss' });
    }
    const [reviewRows] = await db.getPool().execute(
      `SELECT * FROM Match_Review_Queue WHERE review_id = ? AND user_id = ? AND status = 'Pending' LIMIT 1`,
      [reviewId, req.user.user_id]
    );
    const review = reviewRows[0];
    if (!review) return res.status(404).json({ error: 'Pending match review not found' });

    connection = await db.getPool().getConnection();
    await connection.beginTransaction();
    const [lockedRows] = await connection.execute(
      `SELECT * FROM Match_Review_Queue
       WHERE review_id = ? AND user_id = ? AND status = 'Pending' FOR UPDATE`,
      [reviewId, req.user.user_id]
    );
    if (!lockedRows.length) {
      await connection.rollback();
      return res.status(409).json({ error: 'This match review was already resolved' });
    }

    if (action === 'dismiss') {
      await connection.execute(
        `UPDATE Match_Review_Queue SET status = 'Rejected' WHERE review_id = ? AND user_id = ?`,
        [reviewId, req.user.user_id]
      );
      await connection.commit();
      return res.json({ review_id: reviewId, action, resolved: true });
    }

    const canonicalUrl = review.provider_url || (
      review.provider === 'Spotify' ? `https://open.spotify.com/track/${encodeURIComponent(review.external_id)}`
        : review.provider === 'YouTube' ? `https://www.youtube.com/watch?v=${encodeURIComponent(review.external_id)}`
          : null
    );
    if (!canonicalUrl) {
      await connection.rollback();
      return res.status(422).json({ error: 'A real provider URL is required before resolving this source' });
    }
    const verified = await verifyPlatformSourceRow({
      platform: review.provider,
      external_track_id: review.external_id,
      stream_uri: canonicalUrl,
    });
    if (!verified?.playable) {
      await connection.rollback();
      return res.status(422).json({ error: verified?.reason || 'Provider source is unavailable' });
    }

    let masterTrackId;
    const reviewArtworkUrl = normalizeArtworkUrl(review.artwork_url);
    if (action === 'separate') {
      const [genres] = await connection.execute(`SELECT genre_id FROM Genres WHERE genre_name = 'Unclassified' LIMIT 1`);
      let genreId = genres[0]?.genre_id;
      if (!genreId) {
        const [genreResult] = await connection.execute(`INSERT INTO Genres (genre_name) VALUES ('Unclassified')`);
        genreId = genreResult.insertId;
      }
      const [created] = await connection.execute(
        `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, status, is_demo, genre_source, artwork_url)
         VALUES (?, ?, ?, 'Active', FALSE, 'unknown', ?)`,
        [
          genreId,
          review.title,
          Math.max(Math.round((Number(review.duration_ms) || 0) / 1000), 1),
          reviewArtworkUrl,
        ]
      );
      masterTrackId = created.insertId;
      await ensureCatalogTrackArtists(connection, masterTrackId, String(review.artists || '').split(',').map((name) => name.trim()).filter(Boolean));
    } else {
      masterTrackId = Number(req.body?.master_track_id) || Number(review.candidate_master_track_id);
      const [targets] = await connection.execute(
        `SELECT master_track_id FROM Master_Tracks
         WHERE master_track_id = ? AND status = 'Active' AND is_demo = FALSE LIMIT 1`,
        [masterTrackId]
      );
      if (!targets.length) {
        await connection.rollback();
        return res.status(404).json({ error: 'Merge target not found or is a demo track' });
      }
      if (reviewArtworkUrl) {
        await connection.execute(
          `UPDATE Master_Tracks SET artwork_url = COALESCE(artwork_url, ?) WHERE master_track_id = ?`,
          [reviewArtworkUrl, masterTrackId]
        );
      }
    }

    const [sourceRows] = await connection.execute(
      `SELECT source_id, master_track_id FROM Platform_Sources
       WHERE platform = ? AND external_track_id = ? LIMIT 1`,
      [review.provider, review.external_id]
    );
    let sourceId = sourceRows[0]?.source_id;
    if (sourceId) {
      if (action === 'separate' && Number(sourceRows[0].master_track_id) !== masterTrackId) {
        await connection.rollback();
        return res.status(409).json({ error: 'This provider ID is already linked to another catalog track; merge it instead' });
      }
      if (action === 'merge') masterTrackId = Number(sourceRows[0].master_track_id);
      await connection.execute(
        `UPDATE Platform_Sources SET is_available = TRUE, verification_status = 'Verified', last_verified_at = NOW()
         WHERE source_id = ?`,
        [sourceId]
      );
    } else {
      const [sourceResult] = await connection.execute(
        `INSERT INTO Platform_Sources
          (master_track_id, platform, external_track_id, stream_uri, is_available, verification_status, last_verified_at)
         VALUES (?, ?, ?, ?, TRUE, 'Verified', NOW())`,
        [masterTrackId, review.provider, review.external_id, verified.canonical_url || canonicalUrl]
      );
      sourceId = sourceResult.insertId;
      await connection.execute(
        `INSERT INTO Source_Provenance
           (source_id, master_track_id, provider, external_id, origin_type, imported_by_user_id, rights_attribution_url)
         VALUES (?, ?, ?, ?, 'user_import', ?, ?)`,
        [sourceId, masterTrackId, review.provider, review.external_id, req.user.user_id, verified.canonical_url || canonicalUrl]
      );
    }
    await connection.execute(
      `INSERT IGNORE INTO User_Saved_Tracks (user_id, master_track_id) VALUES (?, ?)`,
      [req.user.user_id, masterTrackId]
    );
    await connection.execute(
      `INSERT IGNORE INTO User_Import_Entries
         (user_id, master_track_id, provider, source_type, external_track_id, provider_url)
       VALUES (?, ?, ?, 'match_review', ?, ?)`,
      [req.user.user_id, masterTrackId, review.provider, review.external_id, verified.canonical_url || canonicalUrl]
    );
    await connection.execute(
      `UPDATE Match_Review_Queue SET status = ?, candidate_master_track_id = ?
       WHERE review_id = ? AND user_id = ?`,
      [action === 'separate' ? 'Kept_Separate' : 'Merged', masterTrackId, reviewId, req.user.user_id]
    );
    await connection.commit();
    getSearchTrie(true).catch(() => {});
    scheduleTrackGenreEnrichment(masterTrackId, {
      title: review.title,
      artists: String(review.artists || '').split(',').map((name) => name.trim()).filter(Boolean),
      duration_ms: review.duration_ms,
    });
    return res.json({ review_id: reviewId, action, master_track_id: masterTrackId, resolved: true });
  } catch (err) {
    if (connection) await connection.rollback().catch(() => {});
    next(err);
  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;
