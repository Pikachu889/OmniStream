const db = require('../config/db');
const { decryptToken, encryptToken } = require('./tokenCrypto');
const { getProviderAdapter, ProviderError, normalizeArtworkUrl } = require('../providers');
const { normalizeCanonicalGenre } = require('../providers/baseAdapter');
const {
  isGenreSourceEnumError,
  resolveGenreId,
  applyVerifiedProviderGenre,
} = require('./catalogMaterializer');
const spotifyAdapter = require('../providers/spotifyAdapter');
const youtubeAdapter = require('../providers/youtubeAdapter');
const { getSearchTrie } = require('./dsaRegistry');
const { findBestCandidateMatch, findBestPlaybackMatch } = require('./trackMatcher');
const { MIN_FALLBACK_CONFIDENCE, verifyPlatformSourceRow } = require('./playbackResolver');
const { scheduleTrackGenreEnrichment } = require('./musicBrainzService');
const {
  withTokenRefreshLock,
  recordAuditLog,
} = require('./operationalSafety');

const { hasSpotifyScope } = require('./listeningHistoryService');
const { verifiedDurationSeconds, updatePlaceholderDuration } = require('./importDurationRepair');

const EXPORT_PLATFORMS = new Set(['Spotify', 'YouTube']);
const MAX_EXPORT_SEARCH_LOOKUPS = 10;
const MAX_EXPORT_SEARCH_BUDGET_MS = 8_000;

async function getValidAccessToken(userId, platform, options = {}) {
  const forceRefresh = Boolean(options.forceRefresh);
  const adapter = getProviderAdapter(platform);
  if (!adapter) {
    throw new ProviderError(400, platform, 'UNSUPPORTED', 'Unsupported platform');
  }
  adapter.assertConfigured();

  const rows = await db.query(
    `SELECT connection_id, access_token, refresh_token, token_expires_at, granted_scopes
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
  const isExpired = expiresAt > 0 && expiresAt <= Date.now();
  const isExpiringSoon = expiresAt > 0 && expiresAt - Date.now() < 60_000;

  if ((isExpiringSoon || forceRefresh) && conn.refresh_token) {
    return withTokenRefreshLock(`${userId}:${platform}`, async () => {
      const plainRefresh = decryptToken(conn.refresh_token);
      const refreshed = await adapter.refreshAccessToken(plainRefresh);
      const encAccess = encryptToken(refreshed.access_token);
      const encRefresh = refreshed.refresh_token
        ? encryptToken(refreshed.refresh_token)
        : conn.refresh_token;
      const expiresIn = Math.max(Number(refreshed.expires_in) || 3600, 60);

      const result = await db.query(
        `UPDATE Connected_Accounts
         SET access_token = ?, refresh_token = ?, token_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND),
             granted_scopes = COALESCE(?, granted_scopes)
         WHERE connection_id = ? AND user_id = ?${platform === 'Spotify' ? ' AND BINARY access_token = BINARY ?' : ''}`,
        [encAccess, encRefresh, expiresIn, refreshed.scope || null, conn.connection_id, userId,
          ...(platform === 'Spotify' ? [conn.access_token] : [])]
      );
      if (platform === 'Spotify' && result.affectedRows === 0) {
        throw new ProviderError(409, platform, 'STALE_CONNECTION', 'Spotify connection changed during refresh');
      }
      await recordAuditLog({
        userId,
        action: 'oauth_token_refresh',
        resourceType: 'Connected_Accounts',
        resourceId: conn.connection_id,
        outcome: 'Success',
      });
      return {
        adapter,
        accessToken: refreshed.access_token,
        grantedScopes: refreshed.scope || conn.granted_scopes || null,
        refreshed: true,
      };
    });
  }

  if ((forceRefresh || isExpired) && !conn.refresh_token) {
    throw new ProviderError(
      502,
      platform,
      'TOKEN_EXPIRED',
      `${platform} authorization expired and cannot be refreshed. Reconnect the ${platform} account.`,
      null,
      { recovery: `Reconnect the ${platform} account and try again.` }
    );
  }

  return {
    adapter,
    accessToken: decryptToken(conn.access_token),
    grantedScopes: conn.granted_scopes || null,
    refreshed: false,
  };
}

async function getFencedValidAccessToken(userId, {
  connectionId, expectedExternalUserId, expectedSubjectGeneration, forceRefresh = false,
}) {
  const platform = 'Spotify';
  const adapter = getProviderAdapter(platform);
  adapter.assertConfigured();
  const fence = [connectionId, userId, expectedExternalUserId, String(expectedSubjectGeneration)];
  const lockKey = JSON.stringify(['spotify-history', ...fence]);
  return withTokenRefreshLock(lockKey, async () => {
    const rows = await db.query(`SELECT connection_id, external_user_id, CAST(subject_generation AS CHAR) AS subject_generation,
        access_token, refresh_token, token_expires_at, granted_scopes
      FROM Connected_Accounts WHERE connection_id = ? AND user_id = ? AND platform_name = 'Spotify'`,
    [connectionId, userId]);
    const conn = rows[0];
    const stale = () => new ProviderError(409, platform, 'STALE_CONNECTION', 'Spotify connection changed');
    const missingScope = () => new ProviderError(409, platform, 'MISSING_SCOPE', 'Reconnect Spotify to grant history access');
    if (!conn || conn.external_user_id !== expectedExternalUserId || String(conn.subject_generation) !== fence[3]) throw stale();
    if (!hasSpotifyScope(conn.granted_scopes)) throw missingScope();

    const expiresAt = conn.token_expires_at ? new Date(conn.token_expires_at).getTime() : Infinity;
    if (!forceRefresh && expiresAt - Date.now() >= 60_000) return decryptToken(conn.access_token);
    if (!conn.refresh_token) {
      if (!forceRefresh && expiresAt > Date.now()) return decryptToken(conn.access_token);
      throw new ProviderError(401, platform, 'TOKEN_EXPIRED', 'Reconnect Spotify to refresh authorization');
    }

    const refreshed = await adapter.refreshAccessToken(decryptToken(conn.refresh_token));
    const scopes = refreshed.scope || null;
    const result = await db.query(`UPDATE Connected_Accounts
      SET access_token = ?, refresh_token = ?, token_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND),
          granted_scopes = COALESCE(?, granted_scopes)
      WHERE connection_id = ? AND user_id = ? AND BINARY external_user_id = BINARY ?
        AND subject_generation = CAST(? AS UNSIGNED) AND BINARY access_token = BINARY ?`, [
      encryptToken(refreshed.access_token),
      refreshed.refresh_token ? encryptToken(refreshed.refresh_token) : conn.refresh_token,
      Math.max(Number(refreshed.expires_in) || 3600, 60), scopes, ...fence, conn.access_token,
    ]);
    if (result.affectedRows !== 1) throw stale();
    if (scopes && !hasSpotifyScope(scopes)) throw missingScope();
    return refreshed.access_token;
  });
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

    // For authentic Spotify/YouTube playlist imports, match existing Playlist_Provider_Links
    // by (user_id, platform, external_user_id, external_playlist_id) before title fallback,
    // and avoid merging unrelated remote playlists by title collision.
    let connectedExternalUserId = null;
    let omniPlaylistId = null;
    const supportsDriftLink =
      sourceType === 'playlist' &&
      Boolean(externalPlaylistId) &&
      !String(externalPlaylistId).startsWith('__') &&
      (platform === 'Spotify' || platform === 'YouTube');

    if (supportsDriftLink) {
      try {
        const [connUserRows] = await connection.execute(
          `SELECT external_user_id FROM Connected_Accounts WHERE user_id = ? AND platform_name = ? LIMIT 1`,
          [userId, platform]
        );
        connectedExternalUserId = connUserRows[0]?.external_user_id || null;
        if (connectedExternalUserId) {
          const [linkedPlRows] = await connection.execute(
            `SELECT ppl.playlist_id
             FROM Playlist_Provider_Links ppl
             INNER JOIN Playlists p ON p.playlist_id = ppl.playlist_id
             WHERE ppl.user_id = ? AND ppl.platform = ? AND ppl.external_user_id = ? AND ppl.external_playlist_id = ?
             LIMIT 1`,
            [userId, platform, String(connectedExternalUserId), String(externalPlaylistId)]
          );
          if (linkedPlRows.length) {
            omniPlaylistId = linkedPlRows[0].playlist_id;
          }
        }
      } catch {
        // Non-fatal fallback if Playlist_Provider_Links is unavailable in older schemas/mocks
      }
    }

    if (!omniPlaylistId) {
      const [existingPl] = await connection.execute(
        `SELECT playlist_id FROM Playlists
         WHERE owner_id = ? AND title = ? AND playlist_type = 'Imported'
         LIMIT 1`,
        [userId, playlistTitle]
      );

      if (existingPl.length) {
        let collidesWithOtherRemote = false;
        if (supportsDriftLink) {
          try {
            const [otherLinks] = await connection.execute(
              `SELECT external_playlist_id FROM Playlist_Provider_Links
               WHERE user_id = ? AND playlist_id = ? AND platform = ?
               LIMIT 1`,
              [userId, existingPl[0].playlist_id, platform]
            );
            if (
              otherLinks.length &&
              String(otherLinks[0].external_playlist_id) !== String(externalPlaylistId)
            ) {
              collidesWithOtherRemote = true;
            }
          } catch {
            // Non-fatal
          }
        }
        if (!collidesWithOtherRemote) {
          omniPlaylistId = existingPl[0].playlist_id;
        }
      }
    }

    if (!omniPlaylistId) {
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
        const duration = verifiedDurationSeconds(verification.duration_ms) || verifiedDurationSeconds(item.duration_ms);
        if (duration) {
          await updatePlaceholderDuration(
            async (sql, params) => (await connection.execute(sql, params))[0], masterTrackId, duration
          );
        }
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
          const verifiedProviderGenre = normalizeCanonicalGenre(verification?.genre_name || item?.genre_name);
          const verifiedProviderGenreRef = verifiedProviderGenre
            ? String(verification?.genre_reference || item?.genre_reference || `${platform.toLowerCase()}:${item.external_id}`).slice(0, 64)
            : null;
          let insertedWithProviderGenre = false;
          if (verifiedProviderGenre) {
            const provGenreId = await resolveGenreId(connection, verifiedProviderGenre);
            if (provGenreId) {
              let trackRes;
              try {
                [trackRes] = await connection.execute(
                  `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, isrc_code, status, is_demo, genre_source, artwork_url)
                   VALUES (?, ?, ?, ?, 'Active', FALSE, 'provider', ?)`,
                  [provGenreId, item.title.slice(0, 255), durationSec, item.isrc || null, artworkUrl]
                );
              } catch (err) {
                if (!isGenreSourceEnumError(err)) throw err;
                [trackRes] = await connection.execute(
                  `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, isrc_code, status, is_demo, genre_source, artwork_url)
                   VALUES (?, ?, ?, ?, 'Active', FALSE, 'preserved', ?)`,
                  [provGenreId, item.title.slice(0, 255), durationSec, item.isrc || null, artworkUrl]
                );
              }
              masterTrackId = trackRes.insertId;
              insertedWithProviderGenre = true;
              await connection.execute(
                `INSERT INTO Track_Metadata_Provenance
                  (master_track_id, field_name, field_value, source_name, source_recording_id, match_score)
                 VALUES (?, 'genre', ?, ?, ?, 100.00)
                 ON DUPLICATE KEY UPDATE field_value = VALUES(field_value), match_score = VALUES(match_score), created_at = NOW()`,
                [masterTrackId, verifiedProviderGenre, platform, verifiedProviderGenreRef]
              ).catch(() => {});
            }
          }
          if (!insertedWithProviderGenre) {
            const [trackRes] = await connection.execute(
              `INSERT INTO Master_Tracks (genre_id, title, duration_seconds, isrc_code, status, is_demo, genre_source, artwork_url)
               VALUES (?, ?, ?, ?, 'Active', FALSE, 'unknown', ?)`,
              [importedGenreId, item.title.slice(0, 255), durationSec, item.isrc || null, artworkUrl]
            );
            masterTrackId = trackRes.insertId;
          }
          outcome = 'imported_new';
        }
      }

      const itemProviderGenre = normalizeCanonicalGenre(verification?.genre_name || item?.genre_name);
      let appliedImportProviderGenre = outcome === 'imported_new' && Boolean(itemProviderGenre);
      if (outcome !== 'imported_new' && itemProviderGenre) {
        appliedImportProviderGenre = await applyVerifiedProviderGenre(connection, {
          masterTrackId,
          provider: platform,
          genreName: itemProviderGenre,
          genreReference: verification?.genre_reference || item?.genre_reference || `${platform.toLowerCase()}:${item.external_id}`,
        });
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

      if (!appliedImportProviderGenre) {
        genreEnrichmentJobs.push({
          masterTrackId,
          metadata: {
            title: item.title,
            artists: item.artists,
            album_title: item.album_title || null,
            isrc: item.isrc,
            duration_ms: item.duration_ms,
          },
        });
      }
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

    // Seed Playlist_Provider_Links on completed authentic playlist imports (non-fatal).
    if (supportsDriftLink && !page.nextCursor && connectedExternalUserId) {
      try {
        const {
          buildLocalPlaylistSnapshot,
          fetchRemotePlaylistSnapshot,
          upsertPlaylistProviderLink,
        } = require('./playlistDriftService');
        const localData = await buildLocalPlaylistSnapshot(omniPlaylistId, platform);
        const isSinglePageImport = !cursor || cursor === '0';
        let remoteSnapshot = null;
        if (isSinglePageImport) {
          let remoteTitle = playlistTitle;
          let remoteDescription = '';
          if (typeof adapter.getPlaylistMetadata === 'function') {
            try {
              const meta = await adapter.getPlaylistMetadata(accessToken, externalPlaylistId);
              if (meta?.title) remoteTitle = meta.title;
              if (typeof meta?.description === 'string') remoteDescription = meta.description;
            } catch {
              // Keep imported title and empty description when metadata endpoint is unavailable
            }
          }
          remoteSnapshot = {
            title: remoteTitle,
            description: remoteDescription,
            items: (page.items || []).filter((i) => i?.external_id).map((i) => String(i.external_id)),
          };
        } else {
          try {
            const fetched = await fetchRemotePlaylistSnapshot(
              adapter,
              accessToken,
              platform,
              externalPlaylistId
            );
            if (!fetched.partial && fetched.snapshot) {
              remoteSnapshot = fetched.snapshot;
            }
          } catch {
            // Leave remote_baseline NULL so drift reports 'unknown' instead of fabricating
          }
        }
        await upsertPlaylistProviderLink({
          userId,
          playlistId: omniPlaylistId,
          platform,
          externalUserId: connectedExternalUserId,
          externalPlaylistId,
          localSnapshot: localData?.snapshot || null,
          remoteSnapshot,
        });
      } catch {
        // Non-fatal: drift link seeding must never break playlist imports or unit mocks
      }
    }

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

function hasRequiredExportScope(platform, grantedScopes) {
  if (typeof grantedScopes !== 'string' || !grantedScopes.trim()) {
    return true; // Backwards-compatible when legacy rows have NULL scope metadata
  }
  const scopes = new Set(grantedScopes.trim().split(/\s+/).filter(Boolean));
  if (platform === 'Spotify') {
    return scopes.has('playlist-modify-private');
  }
  if (platform === 'YouTube') {
    return (
      scopes.has('https://www.googleapis.com/auth/youtube') ||
      scopes.has('https://www.googleapis.com/auth/youtube.force-ssl')
    );
  }
  return false;
}

function extractValidExportId(platform, externalTrackId, streamUri) {
  if (platform === 'Spotify') {
    return spotifyAdapter.extractSpotifyTrackId(externalTrackId, streamUri);
  }
  if (platform === 'YouTube') {
    return youtubeAdapter.extractYouTubeVideoId(externalTrackId, streamUri);
  }
  return null;
}

function buildExportSearchQuery(platform, track) {
  const isrc = typeof track.isrc_code === 'string' ? track.isrc_code.trim() : '';
  if (platform === 'Spotify' && isrc) {
    return `isrc:${isrc}`;
  }
  const title = String(track.title || '').trim();
  const artists = String(track.artists || '').trim();
  return `${title} ${artists}`.trim();
}

function buildExportErrorMessage({
  platform,
  unmatchedCount,
  deferredCount,
  failedCount,
  rateLimited,
  retryAfterSeconds,
  writeError,
}) {
  const parts = [];
  if (unmatchedCount > 0) {
    parts.push(`${unmatchedCount} track(s) lacked a valid ${platform} mapping`);
  }
  if (deferredCount > 0) {
    parts.push(`${deferredCount} track(s) deferred`);
  }
  if (failedCount > 0) {
    parts.push(`${failedCount} track(s) failed during export`);
  }
  if (rateLimited) {
    parts.push(
      retryAfterSeconds != null
        ? `${platform} rate limit reached (retry after ${retryAfterSeconds}s)`
        : `${platform} rate limit or quota reached`
    );
  } else if (writeError && failedCount === 0) {
    parts.push(writeError);
  }
  return parts.length > 0 ? parts.join('; ') : null;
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
  if (!EXPORT_PLATFORMS.has(platform)) {
    throw new ProviderError(
      400,
      platform,
      'UNSUPPORTED',
      'Playlist export is supported only for Spotify and YouTube'
    );
  }

  // Enforce ownership before any remote OAuth refresh or provider API calls.
  const playlists = await db.query(
    `SELECT playlist_id, owner_id, title FROM Playlists WHERE playlist_id = ? LIMIT 1`,
    [omniPlaylistId]
  );
  if (!playlists.length || Number(playlists[0].owner_id) !== Number(userId)) {
    throw new ProviderError(403, platform, 'FORBIDDEN', 'Playlist not found or not owned by user');
  }

  const tokenInfo = await getValidAccessToken(userId, platform);
  const { adapter, accessToken } = tokenInfo;

  function requireExportScope(grantedScopes) {
    if (hasRequiredExportScope(platform, grantedScopes)) return;
    throw new ProviderError(
      403,
      platform,
      'MISSING_SCOPE',
      `${platform} export permission was not granted. Reconnect ${platform} for export and approve playlist permissions.`,
      null,
      {
        reason: 'missing_scope',
        recovery: `Reconnect ${platform} with export permissions and try again.`,
      }
    );
  }
  requireExportScope(tokenInfo.grantedScopes);

  const rows = await db.query(
    `SELECT pt.order_index, pt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.is_demo,
            ps.source_id, ps.external_track_id, ps.stream_uri,
            (
              SELECT sp.origin_type
              FROM Source_Provenance sp
              WHERE sp.source_id = ps.source_id
              ORDER BY sp.provenance_id DESC
              LIMIT 1
            ) AS origin_type,
            (
              SELECT GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ')
              FROM Track_Artists ta
              INNER JOIN Artists a ON a.artist_id = ta.artist_id
              WHERE ta.master_track_id = mt.master_track_id
            ) AS artists
     FROM Playlist_Tracks pt
     INNER JOIN Master_Tracks mt ON mt.master_track_id = pt.master_track_id
     LEFT JOIN Platform_Sources ps
       ON ps.master_track_id = pt.master_track_id
      AND ps.platform = ?
      AND ps.is_available = TRUE
     WHERE pt.playlist_id = ?
     ORDER BY pt.order_index ASC, ps.source_id ASC`,
    [platform, omniPlaylistId]
  );

  // Deduplicate to one deterministic entry per master_track_id in playlist order.
  const tracksById = new Map();
  for (const row of rows) {
    const id = Number(row.master_track_id);
    if (!tracksById.has(id)) {
      tracksById.set(id, {
        master_track_id: id,
        title: row.title || '',
        duration_seconds: Number(row.duration_seconds) || 0,
        isrc_code: row.isrc_code || null,
        is_demo: Boolean(row.is_demo),
        artists: row.artists || '',
        sources: [],
      });
    }
    if (row.external_track_id || row.stream_uri) {
      tracksById.get(id).sources.push({
        source_id: row.source_id ?? null,
        external_track_id: row.external_track_id || null,
        stream_uri: row.stream_uri || null,
        origin_type: row.origin_type || null,
      });
    }
  }

  const orderedTracks = [...tracksById.values()];
  const matchedEntries = [];
  const unmatchedTracks = [];
  let searchLookupsUsed = 0;
  const searchDeadlineMs = Date.now() + MAX_EXPORT_SEARCH_BUDGET_MS;

  for (const track of orderedTracks) {
    if (track.is_demo) {
      unmatchedTracks.push({ master_track_id: track.master_track_id, title: track.title });
      continue;
    }

    let validExternalId = null;
    for (const src of track.sources) {
      if (src.origin_type === 'demo_fixture') continue;
      const extracted = extractValidExportId(platform, src.external_track_id, src.stream_uri);
      if (extracted) {
        validExternalId = extracted;
        break;
      }
    }

    // Bounded high-confidence lookup for tracks missing a valid destination mapping.
    const hasViableMetadata =
      Boolean(String(track.title || '').trim()) &&
      (Boolean(String(track.artists || '').trim()) || track.duration_seconds > 0 || Boolean(track.isrc_code));

    if (
      !validExternalId &&
      hasViableMetadata &&
      typeof adapter.searchTracks === 'function' &&
      searchLookupsUsed < MAX_EXPORT_SEARCH_LOOKUPS &&
      Date.now() < searchDeadlineMs
    ) {
      searchLookupsUsed += 1;
      const remainingMs = Math.max(250, searchDeadlineMs - Date.now());
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(remainingMs, 3500));
      try {
        const query = buildExportSearchQuery(platform, track);
        if (query) {
          const candidates = await adapter.searchTracks(query, 5, {
            accessToken,
            signal: controller.signal,
          });
          const validCandidates = (candidates || [])
            .map((cand) => {
              const extracted = extractValidExportId(platform, cand.external_id, cand.canonical_url);
              if (!extracted || cand.playable === false) return null;
              return { ...cand, external_id: extracted };
            })
            .filter(Boolean);

          const match = findBestPlaybackMatch(
            {
              title: track.title,
              artists: track.artists,
              duration_seconds: track.duration_seconds,
              isrc: track.isrc_code,
            },
            validCandidates,
            { minConfidence: MIN_FALLBACK_CONFIDENCE }
          );
          if (match.matched && match.candidate?.external_id) {
            validExternalId = match.candidate.external_id;
          }
        }
      } catch {
        // Non-fatal: leave track unmatched if fallback lookup fails.
      } finally {
        clearTimeout(timer);
      }
    }

    if (validExternalId) {
      matchedEntries.push({
        master_track_id: track.master_track_id,
        title: track.title,
        external_id: validExternalId,
      });
    } else {
      unmatchedTracks.push({
        master_track_id: track.master_track_id,
        title: track.title,
      });
    }
  }

  if (orderedTracks.length === 0 || matchedEntries.length === 0) {
    const errorMessage =
      orderedTracks.length === 0
        ? 'Playlist has no tracks to export'
        : `No tracks have an available ${platform} mapping`;
    try {
      await db.query(
        `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
         VALUES (?, ?, 'Export', 0, 'Rolled_Back', ?)`,
        [userId, platform, errorMessage]
      );
    } catch {
      // Non-fatal logging failure on preflight rollback
    }
    return {
      status: 'Rolled_Back',
      external_playlist_id: null,
      external_playlist_url: null,
      tracks_processed: 0,
      total_count: orderedTracks.length,
      attempted_count: 0,
      deferred_count: 0,
      unmatched_tracks: unmatchedTracks,
      failed_tracks: [],
      rate_limited: false,
      retry_after_seconds: null,
      error_message: errorMessage,
    };
  }

  const exported = await adapter.exportPlaylistTracks(accessToken, playlists[0].title, matchedEntries, {
    refreshAccessToken: tokenInfo.refreshed ? undefined : async () => {
      const refreshedTokenInfo = await getValidAccessToken(userId, platform, { forceRefresh: true });
      requireExportScope(refreshedTokenInfo.grantedScopes);
      return refreshedTokenInfo.accessToken;
    },
  });

  const tracksProcessed = Number(exported.exported_count || 0);
  const attemptedCount = Number(exported.attempted_count ?? tracksProcessed);
  const deferredCount = Number(exported.deferred_count || 0);
  const failedTracks = Array.isArray(exported.failed_tracks) ? exported.failed_tracks : [];
  const rateLimited = Boolean(exported.rate_limited);
  const retryAfterSeconds = exported.retry_after_seconds ?? null;
  const externalPlaylistId = exported.external_playlist_id || null;
  const externalPlaylistUrl =
    exported.external_playlist_url ||
    (externalPlaylistId
      ? platform === 'Spotify'
        ? `https://open.spotify.com/playlist/${encodeURIComponent(externalPlaylistId)}`
        : `https://www.youtube.com/playlist?list=${encodeURIComponent(externalPlaylistId)}`
      : null);

  const isIncomplete =
    unmatchedTracks.length > 0 ||
    deferredCount > 0 ||
    failedTracks.length > 0 ||
    rateLimited ||
    Boolean(exported.write_error) ||
    tracksProcessed < matchedEntries.length;

  const status = isIncomplete ? 'Partial_Failure' : 'Success';
  const errorMessage = isIncomplete
    ? buildExportErrorMessage({
        platform,
        unmatchedCount: unmatchedTracks.length,
        deferredCount,
        failedCount: failedTracks.length,
        rateLimited,
        retryAfterSeconds,
        writeError: exported.write_error || null,
      }) || `Export completed with incomplete writes (${tracksProcessed}/${matchedEntries.length} added)`
    : null;

  // Remote playlist already exists; DB log failures must not erase external_playlist_id/url.
  try {
    await db.query(`UPDATE Playlists SET last_exported_at = NOW() WHERE playlist_id = ?`, [
      omniPlaylistId,
    ]);
  } catch (logErr) {
    console.warn('[export-playlist-timestamp-error]', logErr.code || logErr.message);
  }
  try {
    await db.query(
      `INSERT INTO Sync_Logs (user_id, platform, sync_direction, tracks_processed, status, error_message)
       VALUES (?, ?, 'Export', ?, ?, ?)`,
      [userId, platform, tracksProcessed, status, errorMessage]
    );
  } catch (logErr) {
    console.warn('[export-sync-log-error]', logErr.code || logErr.message);
  }

  // Seed Playlist_Provider_Links ONLY on complete export success (non-fatal).
  if (status === 'Success' && externalPlaylistId) {
    try {
      const connRows = await db.query(
        `SELECT external_user_id FROM Connected_Accounts WHERE user_id = ? AND platform_name = ? LIMIT 1`,
        [userId, platform]
      );
      const externalUserId = connRows[0]?.external_user_id || null;
      if (externalUserId) {
        const {
          upsertPlaylistProviderLink,
          buildLocalPlaylistSnapshot,
        } = require('./playlistDriftService');
        const localData = await buildLocalPlaylistSnapshot(omniPlaylistId, platform).catch(() => null);
        const fallbackLocalSnap = {
          title: playlists[0].title || '',
          description: '',
          items: matchedEntries.map((entry) => `ext:${entry.external_id}`),
        };
        const remoteSnap = {
          title: playlists[0].title || '',
          description: '',
          items: matchedEntries.map((entry) => String(entry.external_id)),
        };
        await upsertPlaylistProviderLink({
          userId,
          playlistId: omniPlaylistId,
          platform,
          externalUserId,
          externalPlaylistId,
          localSnapshot: localData?.snapshot || fallbackLocalSnap,
          remoteSnapshot: remoteSnap,
        });
      }
    } catch {
      // Non-fatal: link seeding must never fail completed exports or strict unit mocks
    }
  }

  const response = {
    status,
    external_playlist_id: externalPlaylistId,
    external_playlist_url: externalPlaylistUrl,
    tracks_processed: tracksProcessed,
    total_count: orderedTracks.length,
    attempted_count: attemptedCount,
    deferred_count: deferredCount,
    unmatched_tracks: unmatchedTracks,
    failed_tracks: failedTracks,
    rate_limited: rateLimited,
    retry_after_seconds: retryAfterSeconds,
    error_message: errorMessage,
  };
  Object.defineProperty(response, '_exported_external_ids', {
    value: matchedEntries.map((entry) => String(entry.external_id)),
    enumerable: false,
  });
  return response;
}

module.exports = {
  getValidAccessToken,
  getFencedValidAccessToken,
  hasRequiredExportScope,
  previewProviderPlaylistPage,
  importProviderPlaylistPage,
  exportOmniStreamPlaylist,
};
