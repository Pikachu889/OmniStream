const express = require('express');
const db = require('../config/db');
const { LRUCache } = require('../../dsa');
const { getSearchTrie } = require('../services/dsaRegistry');
const { ADAPTERS } = require('../providers');
const { requireAuth } = require('../middleware/auth');
const { findBestCandidateMatch } = require('../services/trackMatcher');

const router = express.Router();

// Ephemeral in-memory cache (60s TTL) to avoid redundant quota hits (especially YouTube search.list)
const catalogSearchCache = new LRUCache(100);
const CACHE_TTL_MS = 60 * 1000;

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

async function runLocalSearch(rawQuery, limit) {
  const trie = await getSearchTrie();
  const seenIds = new Set();
  const localMatches = [];

  for (const hit of trie.searchPrefix(rawQuery, limit * 2)) {
    const id = hit.metadata?.master_track_id;
    if (id != null && !seenIds.has(id)) {
      seenIds.add(id);
      localMatches.push({ ...hit.metadata, source_scope: 'local', distance: 0 });
    }
    if (localMatches.length >= limit) break;
  }

  if (localMatches.length < limit) {
    const likePattern = `%${rawQuery}%`;
    const dbRows = await db.query(
      `SELECT mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists
       FROM Master_Tracks mt
       INNER JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       WHERE mt.status = 'Active' AND (mt.title LIKE ? OR a.name LIKE ?)
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name
       ORDER BY mt.total_plays DESC, mt.master_track_id ASC
       LIMIT ?`,
      [likePattern, likePattern, limit]
    );

    for (const row of dbRows) {
      if (!seenIds.has(row.master_track_id)) {
        seenIds.add(row.master_track_id);
        localMatches.push({ ...row, source_scope: 'local', distance: 0 });
      }
      if (localMatches.length >= limit) break;
    }
  }

  return localMatches;
}

router.get('/search', async (req, res, next) => {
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

    const cacheKey = `${rawQuery.toLowerCase()}|${requestedProviders.slice().sort().join(',')}|${limit}`;
    const cachedEntry = catalogSearchCache.get(cacheKey);
    if (cachedEntry && Date.now() < cachedEntry.expiresAt) {
      return res.json({ ...cachedEntry.payload, cached: true });
    }

    const localPromise = runLocalSearch(rawQuery, limit).catch(() => []);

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
        promise: adapter.searchTracks(rawQuery, limit, { signal: AbortSignal.timeout(4500) }),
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
        const isRateLimited = err?.code === 'RATE_LIMITED';
        providerStatus[providerName] = {
          status: isRateLimited ? 'rate_limited' : 'error',
          count: 0,
          retry_after_seconds: err?.retryAfterSeconds || null,
          error: err?.message || 'Provider search failed',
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
          `SELECT genre_id FROM Genres WHERE genre_name = 'Electronic' LIMIT 1`
        );
        let genreId = genres[0]?.genre_id;
        if (!genreId) {
          const [genreResult] = await connection.execute(
            `INSERT INTO Genres (genre_name) VALUES ('Electronic')`
          );
          genreId = genreResult.insertId;
        }
        const durationSec = Math.max(Math.round((Number(item.duration_ms) || 0) / 1000), 1);
        const [trackRes] = await connection.execute(
          `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, isrc_code, status, is_demo)
           VALUES (?, ?, ?, ?, 'Active', FALSE)`,
          [genreId, title.slice(0, 255), durationSec, item.isrc || null]
        );
        masterTrackId = trackRes.insertId;
      }
    }

    await ensureCatalogTrackArtists(connection, masterTrackId, item.artists);

    if (!existingSource) {
      const [srcRes] = await connection.execute(
        `INSERT INTO Platform_Sources
           (master_track_id, platform, external_track_id, stream_uri, is_available)
         VALUES (?, ?, ?, ?, ?)`,
        [
          masterTrackId,
          provider,
          externalId,
          item.canonical_url || item.embed_url || `${provider}:${externalId}`,
          item.playable !== false,
        ]
      );

      await connection.execute(
        `INSERT INTO Source_Provenance
           (source_id, master_track_id, provider, external_id, origin_type, imported_by_user_id, rights_attribution_url)
         VALUES (?, ?, ?, ?, 'live_search', ?, ?)`,
        [srcRes.insertId, masterTrackId, provider, externalId, userId, item.canonical_url || null]
      );
    }

    await connection.execute(
      `INSERT IGNORE INTO User_Saved_Tracks (user_id, master_track_id) VALUES (?, ?)`,
      [userId, masterTrackId]
    );

    await connection.commit();
    getSearchTrie(true).catch(() => {});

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
      `SELECT review_id, candidate_master_track_id, provider, external_id,
              title, artists, duration_ms, match_score, status, created_at
       FROM Match_Review_Queue
       WHERE user_id = ? AND status = 'Pending'
       ORDER BY created_at DESC`,
      [req.user.user_id]
    );
    return res.json({ items: rows });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
