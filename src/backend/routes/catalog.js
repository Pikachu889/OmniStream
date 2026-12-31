const express = require('express');
const db = require('../config/db');
const { LRUCache } = require('../../dsa');
const { getSearchTrie } = require('../services/dsaRegistry');
const { ADAPTERS, normalizeArtworkUrl } = require('../providers');
const { optionalAuth, requireAuth } = require('../middleware/auth');
const { verifyPlatformSourceRow, buildPlaybackMetadata } = require('../services/playbackResolver');
const {
  ensureCatalogTrackArtists,
  materializeProviderTrack,
} = require('../services/catalogMaterializer');
const {
  escapeSqlLike,
  encodeSearchPageToken,
  decodeSearchPageToken,
  buildGroupedCatalogResults,
} = require('../services/searchService');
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

// ensureCatalogTrackArtists is imported from ../services/catalogMaterializer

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
  const likePattern = `%${escapeSqlLike(rawQuery)}%`;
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
       AND (
         mt.title LIKE ?
         OR EXISTS (
           SELECT 1
           FROM Track_Artists ta_match
           INNER JOIN Artists a_match ON a_match.artist_id = ta_match.artist_id
           WHERE ta_match.master_track_id = mt.master_track_id
             AND a_match.name LIKE ?
         )
         OR lu.original_filename LIKE ?
       )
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

async function fetchLocalSourcesForMasters(masterIds, userId) {
  const byMaster = new Map();
  if (!Array.isArray(masterIds) || masterIds.length === 0) return byMaster;
  try {
    const placeholders = masterIds.map(() => '?').join(', ');
    const rows = await db.query(
      `SELECT ps.source_id, ps.master_track_id, ps.platform, ps.external_track_id, ps.stream_uri, ps.is_available,
              (SELECT lu.owner_id FROM Local_Uploads lu WHERE lu.source_id = ps.source_id LIMIT 1) AS local_upload_owner_id
       FROM Platform_Sources ps
       WHERE ps.master_track_id IN (${placeholders}) AND ps.is_available = TRUE
       ORDER BY ps.source_id ASC`,
      masterIds
    );
    for (const row of rows || []) {
      if (row.platform === 'Local_Upload') {
        if (!userId || Number(row.local_upload_owner_id) !== Number(userId)) continue;
      }
      const meta = buildPlaybackMetadata(row);
      const id = Number(row.master_track_id);
      if (!byMaster.has(id)) byMaster.set(id, []);
      byMaster.get(id).push({
        ...row,
        canonical_url: meta.canonical_url || row.stream_uri,
        embed_url: meta.embed_url,
      });
    }
  } catch {
    // Degrade cleanly if mock or DB does not serve cross-provider lookup
  }
  return byMaster;
}

async function fetchBoundedProviderSearch(adapter, providerName, rawQuery, limit, startCursor, signal) {
  const usePaging = limit > 10 || Boolean(startCursor);
  if (!usePaging) {
    if (typeof adapter.searchTracksPage === 'function') {
      return adapter.searchTracksPage(rawQuery, limit, { signal });
    }
    const items = await adapter.searchTracks(rawQuery, limit, { signal });
    return { items: items || [], nextCursor: null };
  }

  // Official Spotify /v1/search caps at 10 per request; use bounded provider-native paging.
  if (providerName === 'Spotify' && typeof adapter.searchTracksPage === 'function') {
    const maxPages = Math.min(Math.ceil(limit / 10), 3);
    const collected = [];
    let cursor = startCursor || '0';
    let lastNextCursor = null;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
      const remaining = Math.min(limit - collected.length, 10);
      if (remaining <= 0) break;
      const page = await adapter.searchTracksPage(rawQuery, remaining, { cursor, signal });
      collected.push(...(page.items || []));
      lastNextCursor = page.nextCursor || null;
      if (!lastNextCursor || (page.items || []).length === 0) break;
      cursor = lastNextCursor;
    }
    return { items: collected.slice(0, limit), nextCursor: lastNextCursor };
  }

  if (typeof adapter.searchTracksPage === 'function') {
    const page = await adapter.searchTracksPage(rawQuery, limit, {
      cursor: startCursor || undefined,
      signal,
    });
    return { items: (page.items || []).slice(0, limit), nextCursor: page.nextCursor || null };
  }
  const items = await adapter.searchTracks(rawQuery, Math.min(limit, 10), { signal });
  return { items: items || [], nextCursor: null };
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
        groups: [],
        next_page_token: null,
        artist_results: [],
        album_results: [],
        cached: false,
      });
    }
    if (rawQuery.length > 100) {
      return res.status(400).json({ error: 'Query length must not exceed 100 characters' });
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 5, 1), 25);
    const rawPageToken = typeof req.query.page_token === 'string' ? req.query.page_token.trim() : '';
    let pageCursors = null;
    if (rawPageToken) {
      pageCursors = decodeSearchPageToken(rawPageToken);
      if (!pageCursors) {
        return res.status(400).json({ error: 'Invalid page_token parameter' });
      }
    }

    const requestedProviders = typeof req.query.providers === 'string' && req.query.providers.trim()
      ? req.query.providers.split(',').map((s) => s.trim()).filter((p) => ADAPTERS[p])
      : Object.keys(ADAPTERS);

    const cacheKey = `${req.user?.user_id || 'anonymous'}|${rawQuery.toLowerCase()}|${requestedProviders.slice().sort().join(',')}|${limit}|${rawPageToken}`;
    const cachedEntry = catalogSearchCache.get(cacheKey);
    if (cachedEntry && Date.now() < cachedEntry.expiresAt) {
      return res.json({ ...cachedEntry.payload, cached: true });
    }

    const localPromise = rawPageToken
      ? Promise.resolve([])
      : runLocalSearch(rawQuery, limit, req.user?.user_id).catch(() => []);

    const providerStatus = {};
    const providerTasks = [];

    for (const providerName of requestedProviders) {
      const adapter = ADAPTERS[providerName];
      if (!adapter.isSearchConfigured()) {
        providerStatus[providerName] = { status: 'disabled', count: 0, retry_after_seconds: null };
        continue;
      }
      if (rawPageToken && !pageCursors[providerName]) {
        providerStatus[providerName] = { status: 'ok', count: 0, retry_after_seconds: null };
        continue;
      }
      providerTasks.push({
        providerName,
        promise: fetchBoundedProviderSearch(
          adapter,
          providerName,
          rawQuery,
          limit,
          pageCursors ? pageCursors[providerName] : null,
          AbortSignal.timeout(getProviderSearchDeadlineMs())
        ),
      });
    }

    const [localResults, settledProviders] = await Promise.all([
      localPromise,
      Promise.allSettled(providerTasks.map((t) => t.promise)),
    ]);

    const providerResults = [];
    const nextCursors = {};
    for (let i = 0; i < providerTasks.length; i++) {
      const { providerName } = providerTasks[i];
      const outcome = settledProviders[i];
      if (outcome.status === 'fulfilled') {
        const items = outcome.value?.items || [];
        if (outcome.value?.nextCursor) {
          nextCursors[providerName] = outcome.value.nextCursor;
        }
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

    const localMasterIds = localResults
      .map((r) => Number(r.master_track_id))
      .filter((id) => Number.isInteger(id) && id > 0);
    const localSourcesByMasterId = await fetchLocalSourcesForMasters(
      localMasterIds,
      req.user?.user_id
    );

    const { groups, artist_results, album_results } = buildGroupedCatalogResults({
      query: rawQuery,
      localResults,
      providerResults,
      localSourcesByMasterId,
    });

    const next_page_token = encodeSearchPageToken(nextCursors);

    const payload = {
      query: rawQuery,
      local_results: localResults,
      provider_results: providerResults,
      provider_status: providerStatus,
      groups,
      next_page_token,
      artist_results,
      album_results,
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
  try {
    const result = await materializeProviderTrack({
      userId: req.user.user_id,
      item: req.body || {},
      addToSavedTracks: true,
      recordImportEntry: true,
      requirePlayable: false,
      originType: 'live_search',
    });
    return res.status(201).json({ saved: true, master_track_id: result.master_track_id });
  } catch (err) {
    next(err);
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
