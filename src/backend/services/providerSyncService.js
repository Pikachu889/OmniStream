const db = require('../config/db');
const { decryptToken, encryptToken } = require('./tokenCrypto');
const { getProviderAdapter, ProviderError, normalizeArtworkUrl } = require('../providers');
const { getSearchTrie } = require('./dsaRegistry');
const { findBestCandidateMatch } = require('./trackMatcher');
const { verifyPlatformSourceRow } = require('./playbackResolver');
const { scheduleTrackGenreEnrichment } = require('./musicBrainzService');
const {
  withTokenRefreshLock,
  recordAuditLog,
} = require('./operationalSafety');

async function getValidAccessToken(userId, platform) {
  const adapter = getProviderAdapter(platform);
  if (!adapter) {
    throw new ProviderError(400, platform, 'UNSUPPORTED', 'Unsupported platform');
  }
  adapter.assertConfigured();

  const rows = await db.query(
    `SELECT connection_id, access_token, refresh_token, token_expires_at
     FROM Connected_Accounts
     WHERE user_id = ? AND platform_name = ?
     LIMIT 1`,
    [userId, platform]
  );

  const conn = rows[0];
  if (!conn) {
    throw new ProviderError(404, platform, 'NOT_CONNECTED', `No connected ${platform} account found`);
  }

  const expiresAt = conn.token_expires_at ? new Date(conn.token_expires_at).getTime() : 0;
  const isExpiringSoon = expiresAt > 0 && expiresAt - Date.now() < 60_000;

  if (isExpiringSoon && conn.refresh_token) {
    return withTokenRefreshLock(`${userId}:${platform}`, async () => {
      const plainRefresh = decryptToken(conn.refresh_token);
      const refreshed = await adapter.refreshAccessToken(plainRefresh);
      const encAccess = encryptToken(refreshed.access_token);
      const encRefresh = refreshed.refresh_token
        ? encryptToken(refreshed.refresh_token)
        : conn.refresh_token;
      const expiresIn = Math.max(Number(refreshed.expires_in) || 3600, 60);

      await db.query(
        `UPDATE Connected_Accounts
         SET access_token = ?, refresh_token = ?, token_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND)
         WHERE connection_id = ? AND user_id = ?`,
        [encAccess, encRefresh, expiresIn, conn.connection_id, userId]
      );
      await recordAuditLog({
        userId,
        action: 'oauth_token_refresh',
        resourceType: 'Connected_Accounts',
        resourceId: conn.connection_id,
        outcome: 'Success',
      });
      return { adapter, accessToken: refreshed.access_token };
    });
  }

  return { adapter, accessToken: decryptToken(conn.access_token) };
}

async function matchTracksAgainstCatalog(platform, items) {
  const results = [];
  for (const item of items) {
    let matchedTrackId = null;

    const bySource = await db.query(
      `SELECT ps.master_track_id FROM Platform_Sources ps
       INNER JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
       WHERE ps.platform = ? AND ps.external_track_id = ? AND mt.is_demo = FALSE LIMIT 1`,
      [platform, item.external_id]
    );
    if (bySource.length) {
      matchedTrackId = bySource[0].master_track_id;
    } else if (item.isrc) {
      const byIsrc = await db.query(
        `SELECT master_track_id FROM Master_Tracks WHERE isrc_code = ? AND is_demo = FALSE LIMIT 1`,
        [item.isrc]
      );
      if (byIsrc.length) {
        matchedTrackId = byIsrc[0].master_track_id;
      }
    }

    results.push({
      ...item,
      matched: matchedTrackId !== null,
      master_track_id: matchedTrackId,
    });
  }
  return results;
}

async function ensureTrackArtists(connection, masterTrackId, artists = []) {
  const names = [...new Map(
    (Array.isArray(artists) ? artists : [artists])
      .map((name) => String(name || '').trim().slice(0, 150))
      .filter(Boolean)
      .map((name) => [name.toLocaleLowerCase(), name])
  ).values()];

  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    const [existing] = await connection.execute(
      `SELECT artist_id FROM Artists WHERE LOWER(name) = LOWER(?) LIMIT 1`,
      [name]
    );
    let artistId = existing[0]?.artist_id;
    if (!artistId) {
      const [created] = await connection.execute(
        `INSERT INTO Artists (name, is_verified) VALUES (?, FALSE)`,
        [name]
      );
      artistId = created.insertId;
    }
    await connection.execute(
      `INSERT IGNORE INTO Track_Artists (master_track_id, artist_id, role)
       VALUES (?, ?, ?)`,
      [masterTrackId, artistId, index === 0 ? 'Primary' : 'Featured']
    );
  }
}

async function previewProviderPlaylistPage(userId, platform, playlistId, cursor) {
  const { adapter, accessToken } = await getValidAccessToken(userId, platform);
  const page = await adapter.fetchPlaylistTracksPage(accessToken, playlistId, cursor);
  const matchedItems = await matchTracksAgainstCatalog(platform, page.items);
  const matched_count = matchedItems.filter((i) => i.matched).length;

  return {
    platform,
    playlist_id: playlistId,
    items: matchedItems,
    matched_count,
    unmatched_count: matchedItems.length - matched_count,
    next_cursor: page.nextCursor,
  };
}

async function importProviderPlaylistPage(
  userId,
  platform,
  playlistId,
  targetTitle,
  cursor,
  idempotencyKey = null,
  maxItems = 25
) {
  const previousCounts = { tracks_processed: 0, imported_count: 0, matched_count: 0, duplicate_count: 0, skipped_count: 0, review_queued_count: 0 };
  if (idempotencyKey) {
    const existingJobs = await db.query(
      `SELECT job_id, checkpoint_cursor, tracks_processed, imported_count, matched_count,
              duplicate_count, skipped_count, review_queued_count, status
       FROM Import_Jobs
       WHERE idempotency_key = ? AND user_id = ?
       LIMIT 1`,
      [idempotencyKey, userId]
    );
    const existing = existingJobs[0];
    if (existing) {
      Object.keys(previousCounts).forEach((key) => {
        previousCounts[key] = Number(existing[key]) || 0;
      });
    }
    if (existing && existing.status === 'Completed') {
      return {
        rate_limited: false,
        idempotent_replay: true,
        status: 'Success',
        tracks_processed: previousCounts.tracks_processed,
        imported_count: previousCounts.imported_count,
        matched_count: previousCounts.matched_count,
        duplicate_count: previousCounts.duplicate_count,
        skipped_count: previousCounts.skipped_count,
        review_queued_count: previousCounts.review_queued_count,
        next_cursor: existing.checkpoint_cursor,
        items: [],
      };
    }
    const requestCursor = cursor || '0';
    const checkpointCursor = existing?.checkpoint_cursor || '0';
    if (existing && requestCursor !== checkpointCursor) {
      return {
        rate_limited: false,
        idempotent_replay: true,
        status: existing.status === 'Failed' ? 'Partial_Failure' : 'Success',
        tracks_processed: previousCounts.tracks_processed,
        imported_count: previousCounts.imported_count,
        matched_count: previousCounts.matched_count,
        duplicate_count: previousCounts.duplicate_count,
        skipped_count: previousCounts.skipped_count,
        review_queued_count: previousCounts.review_queued_count,
        next_cursor: existing.checkpoint_cursor,
        items: [],
      };
    }
  }

  const { adapter, accessToken } = await getValidAccessToken(userId, platform);
  if (idempotencyKey) {
    await db.query(
      `INSERT INTO Import_Jobs
         (user_id, platform, external_playlist_id, idempotency_key, checkpoint_cursor, status)
       VALUES (?, ?, ?, ?, ?, 'Running')
       ON DUPLICATE KEY UPDATE status = 'Running', last_error = NULL`,
      [userId, platform, playlistId, idempotencyKey, cursor || null]
    );
  }

  let page;
  try {
    page = await adapter.fetchPlaylistTracksPage(
      accessToken,
      playlistId,
      cursor,
      Math.min(Math.max(Number(maxItems) || 25, 1), 50)
    );
  } catch (err) {
    if (err.code === 'RATE_LIMITED') {
      if (idempotencyKey) {
        await db.query(
          `INSERT INTO Import_Jobs
             (user_id, platform, external_playlist_id, idempotency_key, checkpoint_cursor, tracks_processed, status, last_error)
           VALUES (?, ?, ?, ?, ?, 0, 'Paused_Rate_Limit', ?)
           ON DUPLICATE KEY UPDATE
             checkpoint_cursor = VALUES(checkpoint_cursor),
             status = 'Paused_Rate_Limit',
             last_error = VALUES(last_error)`,
          [userId, platform, playlistId, idempotencyKey, cursor || '0', err.message]
        ).catch(() => {});
      }
      await db.query(
        `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
         VALUES (?, ?, 'Import', 0, 'Partial_Failure', ?)`,
        [userId, platform, `Rate limited at cursor=${cursor || '0'}; retry after ${err.retryAfterSeconds}s`]
      ).catch(() => {});

      return {
        rate_limited: true,
        status: 'Partial_Failure',
        resume_cursor: cursor || '0',
        retry_after_seconds: err.retryAfterSeconds || 60,
        tracks_processed: previousCounts.tracks_processed,
        imported_count: previousCounts.imported_count,
        matched_count: previousCounts.matched_count,
        duplicate_count: previousCounts.duplicate_count,
        skipped_count: previousCounts.skipped_count,
        review_queued_count: previousCounts.review_queued_count,
        items: [],
      };
    }
    if (idempotencyKey) {
      await db.query(
        `UPDATE Import_Jobs SET status = 'Failed', last_error = ?
         WHERE user_id = ? AND idempotency_key = ?`,
        [String(err.message || 'Import provider request failed').slice(0, 1000), userId, idempotencyKey]
      ).catch(() => {});
    }
    throw err;
  }

  let connection;
  try {
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();

    const sourceType = playlistId === '__spotify_saved_tracks__'
      ? 'saved_tracks'
      : playlistId === '__spotify_recently_played__'
        ? 'recently_played'
        : 'playlist';
    const sourceTitle = sourceType === 'saved_tracks'
      ? 'Spotify Liked Songs'
      : sourceType === 'recently_played'
        ? 'Spotify Recently Played'
        : (targetTitle || `${platform} Imported Playlist`).slice(0, 150);
    const externalPlaylistId = sourceType === 'playlist' ? playlistId : null;
    const playlistTitle = sourceTitle.slice(0, 150);
    const [existingPl] = await connection.execute(
      `SELECT playlist_id FROM Playlists
       WHERE owner_id = ? AND title = ? AND playlist_type = 'Imported'
       LIMIT 1`,
      [userId, playlistTitle]
    );

    let omniPlaylistId;
    if (existingPl.length) {
      omniPlaylistId = existingPl[0].playlist_id;
    } else {
      const [plRes] = await connection.execute(
        `INSERT INTO Playlists (owner_id, title, description, playlist_type, is_public)
         VALUES (?, ?, ?, 'Imported', FALSE)`,
        [userId, playlistTitle, `Imported from ${platform} (${playlistId})`]
      );
      omniPlaylistId = plRes.insertId;
    }

    const [maxOrderRows] = await connection.execute(
      `SELECT COALESCE(MAX(order_index), 0) AS max_idx FROM Playlist_Tracks WHERE playlist_id = ?`,
      [omniPlaylistId]
    );
    let orderIdx = Number(maxOrderRows[0]?.max_idx || 0);

    const [unclassifiedGenreRows] = await connection.execute(
      `SELECT genre_id FROM Genres WHERE genre_name = 'Unclassified' LIMIT 1`
    );
    let importedGenreId = unclassifiedGenreRows[0]?.genre_id;
    if (!importedGenreId) {
      const [genreResult] = await connection.execute(
        `INSERT INTO Genres (genre_name) VALUES ('Unclassified')`
      );
      importedGenreId = genreResult.insertId;
    }

    const perItemResults = [];
    const genreEnrichmentJobs = [];
    let processed = 0;
    let importedCount = 0;
    let matchedCount = 0;
    let duplicateCount = 0;
    let skippedCount = 0;
    let reviewQueuedCount = 0;

    for (const item of page.items) {
      if (!item.external_id || !item.title || !item.canonical_url) {
        skippedCount += 1;
        perItemResults.push({ external_id: item.external_id || null, title: item.title || '', outcome: 'skipped_invalid_source' });
        continue;
      }
      const artworkUrl = normalizeArtworkUrl(item.artwork_url);
      let verification;
      try {
        verification = await verifyPlatformSourceRow({
          platform,
          external_track_id: item.external_id,
          stream_uri: item.canonical_url,
        });
      } catch (verifyError) {
        verification = { playable: false, reason: verifyError.message || 'Source verification failed' };
      }
      if (!verification?.playable) {
        skippedCount += 1;
        perItemResults.push({
          external_id: item.external_id,
          title: item.title,
          outcome: 'skipped_unavailable',
          reason: verification?.reason || 'Provider source unavailable',
        });
        continue;
      }

      const [bySource] = await connection.execute(
        `SELECT ps.master_track_id FROM Platform_Sources ps
         INNER JOIN Master_Tracks mt ON mt.master_track_id = ps.master_track_id
         WHERE ps.platform = ? AND ps.external_track_id = ? AND mt.is_demo = FALSE LIMIT 1`,
        [platform, item.external_id]
      );

      let masterTrackId = bySource[0]?.master_track_id || null;
      const existingProviderSource = Boolean(bySource.length);
      if (existingProviderSource) {
        await connection.execute(
          `UPDATE Platform_Sources SET is_available = TRUE, verification_status = 'Verified', last_verified_at = NOW()
           WHERE platform = ? AND external_track_id = ?`,
          [platform, item.external_id]
        );
      }
      let outcome = 'matched_existing';

      if (!masterTrackId && item.isrc) {
        const [byIsrc] = await connection.execute(
          `SELECT master_track_id FROM Master_Tracks WHERE isrc_code = ? AND is_demo = FALSE LIMIT 1`,
          [item.isrc]
        );
        if (byIsrc.length) {
          masterTrackId = byIsrc[0].master_track_id;
        }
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
        if (match.outcome === 'ambiguous') {
          await connection.execute(
            `INSERT INTO Match_Review_Queue
               (user_id, candidate_master_track_id, provider, external_id, provider_url, artwork_url, title, artists, duration_ms, match_score)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              userId,
              match.master_track_id,
              platform,
              item.external_id,
              item.canonical_url,
              artworkUrl,
              item.title.slice(0, 255),
              (Array.isArray(item.artists) ? item.artists : [item.artists]).filter(Boolean).join(', ').slice(0, 255),
              Number(item.duration_ms) || 0,
              match.match_score,
            ]
          );
          reviewQueuedCount += 1;
          perItemResults.push({
            external_id: item.external_id,
            title: item.title,
            master_track_id: null,
            outcome: 'queued_for_review',
            candidate_master_track_id: match.master_track_id,
            match_score: match.match_score,
          });
          continue;
        }

        if (match.outcome === 'auto_match') {
          masterTrackId = match.master_track_id;
          outcome = 'matched_fuzzy';
        } else {
          const durationSec = Math.max(Math.round((Number(item.duration_ms) || 0) / 1000), 1);
          const [trackRes] = await connection.execute(
            `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, isrc_code, status, is_demo, genre_source, artwork_url)
             VALUES (?, ?, ?, ?, 'Active', FALSE, 'unknown', ?)`, 
            [importedGenreId, item.title.slice(0, 255), durationSec, item.isrc || null, artworkUrl]
          );
          masterTrackId = trackRes.insertId;
          outcome = 'imported_new';
        }
      }

      if (artworkUrl && outcome !== 'imported_new') {
        await connection.execute(
          `UPDATE Master_Tracks SET artwork_url = COALESCE(artwork_url, ?) WHERE master_track_id = ?`,
          [artworkUrl, masterTrackId]
        );
      }

      await ensureTrackArtists(connection, masterTrackId, item.artists);

      if (!existingProviderSource) {
        const [srcRes] = await connection.execute(
          `INSERT INTO Platform_Sources
             (master_track_id, platform, external_track_id, stream_uri, is_available, verification_status, last_verified_at)
           VALUES (?, ?, ?, ?, TRUE, 'Verified', NOW())`,
          [
            masterTrackId,
            platform,
            item.external_id,
            verification.canonical_url || item.canonical_url,
          ]
        );

        await connection.execute(
          `INSERT INTO Source_Provenance
             (source_id, master_track_id, provider, external_id, origin_type, imported_by_user_id, rights_attribution_url)
           VALUES (?, ?, ?, ?, 'user_import', ?, ?)`,
          [
            srcRes.insertId,
            masterTrackId,
            platform,
            item.external_id,
            userId,
            verification.canonical_url || item.canonical_url,
          ]
        );
      }

      const [savedBefore] = await connection.execute(
        `SELECT 1 FROM User_Saved_Tracks WHERE user_id = ? AND master_track_id = ? LIMIT 1`,
        [userId, masterTrackId]
      );
      await connection.execute(
        `INSERT IGNORE INTO User_Saved_Tracks (user_id, master_track_id) VALUES (?, ?)`,
        [userId, masterTrackId]
      );
      if (savedBefore.length) duplicateCount += 1;
      else if (outcome === 'imported_new') importedCount += 1;
      else matchedCount += 1;
      await connection.execute(
        `INSERT IGNORE INTO User_Import_Entries
           (user_id, master_track_id, provider, source_type, external_playlist_id,
            external_playlist_title, external_track_id, provider_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          userId,
          masterTrackId,
          platform,
          sourceType,
          externalPlaylistId,
          sourceTitle,
          item.external_id,
          item.canonical_url,
        ]
      );

      orderIdx += 1;
      await connection.execute(
        `INSERT IGNORE INTO Playlist_Tracks (playlist_id, master_track_id, added_by_user_id, order_index)
         VALUES (?, ?, ?, ?)`,
        [omniPlaylistId, masterTrackId, userId, orderIdx]
      );

      genreEnrichmentJobs.push({
        masterTrackId,
        metadata: {
          title: item.title,
          artists: item.artists,
          isrc: item.isrc,
          duration_ms: item.duration_ms,
        },
      });
      processed += 1;
      perItemResults.push({
        external_id: item.external_id,
        title: item.title,
        master_track_id: masterTrackId,
        outcome,
      });
    }

    await connection.execute(
      `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
       VALUES (?, ?, 'Import', ?, 'Success', NULL)`,
      [userId, platform, processed]
    );

    await connection.execute(
      `UPDATE Connected_Accounts SET last_synced_at = NOW()
       WHERE user_id = ? AND platform_name = ?`,
      [userId, platform]
    );

    if (idempotencyKey) {
      await connection.execute(
        `INSERT INTO Import_Jobs
           (user_id, platform, external_playlist_id, idempotency_key, checkpoint_cursor,
            tracks_processed, imported_count, matched_count, duplicate_count, skipped_count,
            review_queued_count, status, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON DUPLICATE KEY UPDATE
           checkpoint_cursor = VALUES(checkpoint_cursor),
           tracks_processed = tracks_processed + VALUES(tracks_processed),
           imported_count = imported_count + VALUES(imported_count),
           matched_count = matched_count + VALUES(matched_count),
           duplicate_count = duplicate_count + VALUES(duplicate_count),
           skipped_count = skipped_count + VALUES(skipped_count),
           review_queued_count = review_queued_count + VALUES(review_queued_count),
           status = VALUES(status),
           last_error = NULL`,
        [
          userId,
          platform,
          playlistId,
          idempotencyKey,
          page.nextCursor || null,
          processed,
          importedCount,
          matchedCount,
          duplicateCount,
          skippedCount,
          reviewQueuedCount,
          page.nextCursor ? 'Running' : 'Completed',
        ]
      );
    }

    await connection.commit();
    for (const job of genreEnrichmentJobs) {
      scheduleTrackGenreEnrichment(job.masterTrackId, job.metadata);
    }
    getSearchTrie(true).catch(() => {});
    await recordAuditLog({
      userId,
      action: 'provider_import_page',
      resourceType: 'Playlists',
      resourceId: omniPlaylistId,
      outcome: 'Success',
      detail: `Imported ${processed} item(s) from ${platform}`,
    });

    return {
      rate_limited: false,
      status: 'Success',
      playlist_id: omniPlaylistId,
      tracks_processed: processed,
      imported_count: importedCount,
      matched_count: matchedCount,
      duplicate_count: duplicateCount,
      skipped_count: skippedCount,
      review_queued_count: reviewQueuedCount,
      totals: {
        tracks_processed: previousCounts.tracks_processed + processed,
        imported_count: previousCounts.imported_count + importedCount,
        matched_count: previousCounts.matched_count + matchedCount,
        duplicate_count: previousCounts.duplicate_count + duplicateCount,
        skipped_count: previousCounts.skipped_count + skippedCount,
        review_queued_count: previousCounts.review_queued_count + reviewQueuedCount,
      },
      next_cursor: page.nextCursor,
      items: perItemResults,
    };
  } catch (err) {
    if (connection) {
      await connection.rollback().catch(() => {});
    }
    if (idempotencyKey && err.code !== 'RATE_LIMITED') {
      await db.query(
        `UPDATE Import_Jobs SET status = 'Failed', last_error = ?
         WHERE user_id = ? AND idempotency_key = ?`,
        [String(err.message || 'Import failed').slice(0, 1000), userId, idempotencyKey]
      ).catch(() => {});
    }
    throw err;
  } finally {
    if (connection) connection.release();
  }
}

async function exportOmniStreamPlaylist(userId, platform, omniPlaylistId, approved) {
  if (approved !== true) {
    throw new ProviderError(
      400,
      platform,
      'APPROVAL_REQUIRED',
      'User approval is required before modifying an external playlist'
    );
  }

  const { adapter, accessToken } = await getValidAccessToken(userId, platform);

  const playlists = await db.query(
    `SELECT playlist_id, owner_id, title FROM Playlists WHERE playlist_id = ? LIMIT 1`,
    [omniPlaylistId]
  );
  if (!playlists.length || playlists[0].owner_id !== userId) {
    throw new ProviderError(403, platform, 'FORBIDDEN', 'Playlist not found or not owned by user');
  }

  const tracks = await db.query(
    `SELECT pt.master_track_id, mt.title, ps.external_track_id
     FROM Playlist_Tracks pt
     INNER JOIN Master_Tracks mt ON mt.master_track_id = pt.master_track_id
     LEFT JOIN Platform_Sources ps
       ON ps.master_track_id = pt.master_track_id
      AND ps.platform = ?
      AND ps.is_available = TRUE
     WHERE pt.playlist_id = ?
     ORDER BY pt.order_index ASC`,
    [platform, omniPlaylistId]
  );

  const matchedIds = tracks.filter((t) => t.external_track_id).map((t) => t.external_track_id);
  const unmatchedTracks = tracks
    .filter((t) => !t.external_track_id)
    .map((t) => ({ master_track_id: t.master_track_id, title: t.title }));

  if (matchedIds.length === 0) {
    await db.query(
      `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
       VALUES (?, ?, 'Export', 0, 'Rolled_Back', ?)`,
      [userId, platform, `No tracks have an available ${platform} mapping`]
    );
    return {
      status: 'Rolled_Back',
      tracks_processed: 0,
      unmatched_tracks: unmatchedTracks,
      error_message: `No tracks have an available ${platform} mapping`,
    };
  }

  const exported = await adapter.exportPlaylistTracks(
    accessToken,
    playlists[0].title,
    matchedIds
  );

  const status = unmatchedTracks.length > 0 ? 'Partial_Failure' : 'Success';
  const errorMessage =
    unmatchedTracks.length > 0
      ? `${unmatchedTracks.length} track(s) lacked a ${platform} mapping`
      : null;

  await db.query(`UPDATE Playlists SET last_exported_at = NOW() WHERE playlist_id = ?`, [
    omniPlaylistId,
  ]);
  await db.query(
    `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
     VALUES (?, ?, 'Export', ?, ?, ?)`,
    [userId, platform, exported.exported_count, status, errorMessage]
  );

  return {
    status,
    external_playlist_id: exported.external_playlist_id,
    tracks_processed: exported.exported_count,
    unmatched_tracks: unmatchedTracks,
    error_message: errorMessage,
  };
}

module.exports = {
  getValidAccessToken,
  previewProviderPlaylistPage,
  importProviderPlaylistPage,
  exportOmniStreamPlaylist,
};
