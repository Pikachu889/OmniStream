const { randomUUID } = require('node:crypto');
const db = require('../config/db');
const spotify = require('../providers/spotifyAdapter');
const { getFencedValidAccessToken } = require('./providerSyncService');
const {
  ISO_FORMAT, TRACK_ID, artistNames, cleanTitle, isoUtc, sqlTime, pollingEnabled, hasSpotifyScope,
  lockUser, transaction, writeObservations,
} = require('./listeningHistoryService');

const PAGE_SIZE = 50;
const MAX_PAGES = 3;
const COVERAGE_OUTAGE_MS = 2 * 60 * 60_000;
const JITTER_SECONDS = 180;

function setting(key, fallback, min, max) {
  const value = Number(process.env[key]);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function jitter() {
  return Math.floor(Math.random() * JITTER_SECONDS);
}

async function throttleRemaining() {
  const rows = await db.query(`SELECT GREATEST(0, CEIL(TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(6),
    next_allowed_at) / 1000000)) AS seconds FROM Spotify_History_Poll_Throttle WHERE singleton_id = 1`);
  return Number(rows[0]?.seconds ?? 0);
}

async function checkThrottle() {
  const seconds = await throttleRemaining();
  if (seconds > 0) throw Object.assign(new Error('Spotify history polling is deferred'), { code: 'POLL_THROTTLED', seconds });
}

async function claim(row) {
  const owner = randomUUID();
  const result = await db.query(`UPDATE Spotify_History_Sync
    SET lease_owner = ?, lease_expires_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL 180 SECOND)
    WHERE connection_id = ? AND user_id = ? AND enabled = TRUE
      AND BINARY external_user_id = BINARY ? AND subject_generation = CAST(? AS UNSIGNED)
      AND next_poll_at <= UTC_TIMESTAMP(6) AND (lease_expires_at IS NULL OR lease_expires_at <= UTC_TIMESTAMP(6))`,
  [owner, row.connection_id, row.user_id, row.external_user_id, row.subject_generation]);
  if (result.affectedRows !== 1) return null;
  // Read progress after the claim in case another worker finished after the due-row scan.
  const rows = await db.query(`SELECT cursor_ms, consecutive_failures,
      DATE_FORMAT(last_success_at, '${ISO_FORMAT}') AS last_success_at
    FROM Spotify_History_Sync WHERE connection_id = ? AND lease_owner = ?`, [row.connection_id, owner]);
  return rows.length ? { ...row, ...rows[0], lease_owner: owner } : null;
}

async function finalize(lease, action, allowMissingScope = false) {
  const stale = new Error('Spotify history lease is stale');
  try {
    return await transaction(async query => {
      if ((await lockUser(query, lease.user_id))[0]?.account_status !== 'Active') throw stale;
      const [account] = await query(`SELECT external_user_id, CAST(subject_generation AS CHAR) AS subject_generation, granted_scopes
        FROM Connected_Accounts WHERE connection_id = ? AND user_id = ? AND platform_name = 'Spotify' FOR UPDATE`,
      [lease.connection_id, lease.user_id]);
      if (!account || account.external_user_id !== lease.external_user_id ||
          String(account.subject_generation) !== String(lease.subject_generation) ||
          (!allowMissingScope && !hasSpotifyScope(account.granted_scopes))) throw stale;
      const rows = await query(`SELECT enabled FROM Spotify_History_Sync
        WHERE connection_id = ? AND user_id = ? AND enabled = TRUE
          AND BINARY external_user_id = BINARY ? AND subject_generation = CAST(? AS UNSIGNED)
          AND lease_owner = ? AND lease_expires_at > UTC_TIMESTAMP(6) FOR UPDATE`,
      [lease.connection_id, lease.user_id, lease.external_user_id, lease.subject_generation, lease.lease_owner]);
      if (!rows.length || !pollingEnabled()) throw stale;
      await action(query);
      return true;
    });
  } catch (error) {
    if (error === stale) return false;
    throw error;
  }
}

async function readPages(lease, accessToken) {
  const previous = lease.cursor_ms == null ? null : Number(lease.cursor_ms);
  const observations = [];
  let before = null;
  let earliest = null;
  let newest = previous;
  let gap = Boolean(lease.last_success_at && Date.now() - Date.parse(lease.last_success_at) > COVERAGE_OUTAGE_MS);
  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
    await checkThrottle();
    const page = await spotify.fetchRecentlyPlayedHistoryPage(accessToken, { limit: PAGE_SIZE, before });
    let oldestMs = Infinity;
    for (const item of page.items) {
      const playedAt = isoUtc(item.played_at);
      if (!playedAt) {
        gap = true;
        continue;
      }
      const playedMs = Date.parse(playedAt);
      oldestMs = Math.min(oldestMs, playedMs);
      newest = newest === null ? playedMs : Math.max(newest, playedMs);
      if (previous !== null && playedMs < previous) continue;
      if (!earliest || playedAt < earliest) earliest = playedAt;
      if (item.is_local || item.is_episode || typeof item.track_id !== 'string' ||
        item.track_id.length !== 22 || !TRACK_ID.test(item.track_id)) continue;
      observations.push({
        provider: 'Spotify', external_id: item.track_id, source_kind: 'spotify_recent',
        observed_at: playedAt, source_key: `v1:${item.track_id}:${playedAt}`,
        connection_id: lease.connection_id, listened_ms: null, title: cleanTitle(item.title), artists: artistNames(item.artists),
      });
    }
    if (page.items.length >= PAGE_SIZE && previous !== null && oldestMs > previous) gap = true;
    if (page.items.length < PAGE_SIZE || (previous !== null && oldestMs <= previous)) break;
    const next = Number(page.cursors?.before ?? oldestMs);
    if (!Number.isSafeInteger(next) || next <= 0 || before !== null && next >= before) {
      if (previous !== null) gap = true;
      break;
    }
    if (pageIndex === MAX_PAGES - 1 && previous !== null && oldestMs > previous) gap = true;
    before = next;
  }
  observations.sort((a, b) => a.observed_at.localeCompare(b.observed_at) || a.source_key.localeCompare(b.source_key, 'en'));
  return { observations, earliest, newest, gap };
}

async function fetchForLease(lease) {
  const fence = {
    connectionId: lease.connection_id, expectedExternalUserId: lease.external_user_id,
    expectedSubjectGeneration: lease.subject_generation,
  };
  await checkThrottle();
  const token = await getFencedValidAccessToken(lease.user_id, fence);
  try {
    return await readPages(lease, token);
  } catch (error) {
    if (error.upstreamStatus !== 401 && error.statusCode !== 401) throw error;
    await checkThrottle();
    const fresh = await getFencedValidAccessToken(lease.user_id, { ...fence, forceRefresh: true });
    return readPages(lease, fresh);
  }
}

async function pollLease(lease) {
  let batch;
  try {
    batch = await fetchForLease(lease);
  } catch (error) {
    const rateLimited = error.statusCode === 429 || error.upstreamStatus === 429 || error.code === 'RATE_LIMITED';
    const throttled = error.code === 'POLL_THROTTLED';
    const reconnect = ['MISSING_SCOPE', 'TOKEN_EXPIRED', 'AUTH_EXPIRED', 'UNAUTHORIZED', 'INVALID_GRANT'].includes(error.code)
      || [401, 403].includes(error.upstreamStatus) || [401, 403].includes(error.statusCode);
    if (error.code === 'STALE_CONNECTION') return false;
    let retry = Math.min(1800 * 2 ** Math.min(Number(lease.consecutive_failures), 4), 21600);
    if (rateLimited) {
      retry = Math.min(2147483647, Math.max(1, Math.ceil(Number(error.retryAfterSeconds) || 60)));
      await db.query(`UPDATE Spotify_History_Poll_Throttle
        SET next_allowed_at = GREATEST(next_allowed_at, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ? SECOND))
        WHERE singleton_id = 1`, [retry]);
    } else if (throttled) {
      retry = error.seconds;
    }
    const status = rateLimited || throttled ? 'paused_rate_limit' : reconnect ? 'reconnect_required' : 'error';
    const message = status === 'paused_rate_limit' ? 'Spotify rate limit' :
      reconnect ? 'Reconnect Spotify to resume listening history' : 'Spotify history polling failed';
    const expectedGap = !reconnect && (retry * 1000 >= COVERAGE_OUTAGE_MS ||
      Boolean(lease.last_success_at && Date.now() + retry * 1000 - Date.parse(lease.last_success_at) > COVERAGE_OUTAGE_MS));
    return finalize(lease, query => query(`UPDATE Spotify_History_Sync
      SET enabled = ?, status = ?, consecutive_failures = LEAST(consecutive_failures + ?, 65535),
          last_error = ?, coverage_gap = coverage_gap OR ?,
          next_poll_at = IF(?, NULL, DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ? SECOND)),
          lease_owner = NULL, lease_expires_at = NULL
      WHERE connection_id = ?`, [
      !reconnect, status, Number(!throttled), message, expectedGap, reconnect, retry + jitter(), lease.connection_id,
    ]), reconnect);
  }

  // The next 30-minute cron tick must see this row as due.
  const delay = setting('SPOTIFY_HISTORY_POLL_INTERVAL_SECONDS', 1800, 300, 86400) - jitter() - 1;
  return finalize(lease, async query => {
    await writeObservations(query, lease.user_id, batch.observations);
    await query(`UPDATE Spotify_History_Sync
      SET status = 'active', coverage_started_at = COALESCE(coverage_started_at, ?, UTC_TIMESTAMP(6)),
        cursor_ms = ?, last_success_at = UTC_TIMESTAMP(6), coverage_gap = coverage_gap OR ?,
        next_poll_at = DATE_ADD(UTC_TIMESTAMP(6), INTERVAL ? SECOND), consecutive_failures = 0, last_error = NULL,
        lease_owner = NULL, lease_expires_at = NULL
      WHERE connection_id = ?`, [batch.earliest ? sqlTime(batch.earliest) : null, batch.newest, batch.gap, delay, lease.connection_id]);
  });
}

async function runSpotifyHistoryPoller() {
  let processed = 0;
  let failed = 0;
  if (!pollingEnabled() || await throttleRemaining() > 0) return { processed, failed };
  const limit = setting('SPOTIFY_HISTORY_POLL_BATCH_SIZE', 25, 1, 100);
  const rows = await db.query(`SELECT s.connection_id, s.user_id, s.external_user_id,
      CAST(s.subject_generation AS CHAR) AS subject_generation FROM Spotify_History_Sync s
    JOIN Users u ON u.user_id = s.user_id AND u.account_status = 'Active'
    WHERE s.enabled = TRUE AND s.next_poll_at <= UTC_TIMESTAMP(6)
      AND (s.lease_expires_at IS NULL OR s.lease_expires_at <= UTC_TIMESTAMP(6))
    ORDER BY s.next_poll_at, s.connection_id LIMIT ?`, [limit]);
  for (const row of rows) {
    if (!pollingEnabled() || await throttleRemaining() > 0) break;
    try {
      const lease = await claim(row);
      if (lease && await pollLease(lease)) processed++;
    } catch {
      // Keep processing other accounts. An unfinished claim expires automatically.
      failed++;
    }
  }
  return { processed, failed };
}

function startSpotifyHistoryScheduler() {
  if (!pollingEnabled() || process.env.SPOTIFY_HISTORY_IN_PROCESS_ENABLED !== 'true') return;
  async function tick() {
    try {
      const result = await runSpotifyHistoryPoller();
      if (result.failed) console.warn('[spotify-history] one or more polling jobs failed');
    } catch {
      console.warn('[spotify-history] polling run failed');
    } finally {
      setTimeout(tick, 60_000 + jitter() * 1000).unref();
    }
  }
  setTimeout(tick, 10_000 + jitter() * 1000).unref();
}

module.exports = { runSpotifyHistoryPoller, startSpotifyHistoryScheduler };
