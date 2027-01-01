require('dotenv').config({ quiet: true });
const db = require('../src/backend/config/db');
const {
  decimalId, isoUtc, lockUser, transaction,
} = require('../src/backend/services/listeningHistoryService');

const HELP = `Usage: node scripts/backfill-listening-history.js --user-id=<N>
  [--before=<ISO time with timezone>] [--after-id=<N>] [--limit=<1–500>]
  [--use-track-duration] [--apply]

Defaults to a read-only preview of up to 100 history rows logged at 30–31 seconds.
Uses an exact app occurrence or a uniquely linked Spotify Extended History observation.
Pass --use-track-duration to fill remaining entries with their catalog song length
as an estimate. Re-run with --apply to write.`;

function parseArgs(args) {
  const options = { userId: null, before: null, afterId: '0', limit: 100, useTrackDuration: false, apply: false };
  for (const arg of args) {
    if (arg === '--apply') {
      options.apply = true;
      continue;
    }
    if (arg === '--use-track-duration') {
      options.useTrackDuration = true;
      continue;
    }
    const [flag, value] = arg.split('=');
    if (flag === '--user-id' && decimalId(value) && Number(value) <= 2147483647) {
      options.userId = Number(value);
    } else if (flag === '--after-id' && (value === '0' || decimalId(value))) {
      options.afterId = value;
    } else if (flag === '--limit' && /^\d{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= 500) {
      options.limit = Number(value);
    } else if (flag === '--before' && isoUtc(value)) {
      options.before = Date.parse(value) / 1000;
    } else {
      throw new Error(`Invalid argument: ${flag}`);
    }
  }
  if (!options.userId) throw new Error('--user-id is required.');
  return options;
}

async function repair(query, options) {
  const { userId, afterId, before, limit, useTrackDuration, apply } = options;
  const rows = await query(
    `WITH candidates AS (
       SELECT history_id, user_id, occurrence_id, source_used, master_track_id, external_id,
              duration_listened_seconds
       FROM Listening_History
       WHERE user_id = ? AND history_id > CAST(? AS UNSIGNED)
         AND duration_listened_seconds IN (30, 31)
         ${before === null ? '' : 'AND UNIX_TIMESTAMP(played_at) < ?'}
       ORDER BY history_id LIMIT ?
     )
     SELECT CAST(h.history_id AS CHAR) AS history_id, h.duration_listened_seconds,
            app.listened_ms AS app_ms,
            ${useTrackDuration ? 'mt.duration_seconds' : 'NULL'} AS track_seconds,
            CASE WHEN h.source_used = 'Spotify' AND app.external_id IS NOT NULL
                 AND (SELECT COUNT(*) FROM User_Listen_Observations other
                      WHERE other.user_id = h.user_id AND other.listen_id = app.listen_id
                        AND other.source_kind = 'app') = 1
                 THEN (SELECT MAX(ext.listened_ms) FROM User_Listen_Observations ext
                       WHERE ext.user_id = h.user_id AND ext.listen_id = app.listen_id
                         AND ext.source_kind = 'spotify_extended' AND ext.provider = 'Spotify'
                       HAVING COUNT(*) = 1 AND MAX(ext.external_id) = app.external_id)
            END AS spotify_ms
     FROM candidates h
     ${useTrackDuration ? `LEFT JOIN Platform_Sources ps ON h.master_track_id IS NULL
       AND h.external_id IS NOT NULL AND ps.platform = h.source_used
       AND BINARY ps.external_track_id = BINARY h.external_id
       LEFT JOIN Master_Tracks mt ON mt.master_track_id = COALESCE(h.master_track_id, ps.master_track_id)` : ''}
     LEFT JOIN User_Listen_Observations app ON app.user_id = h.user_id
       AND app.source_kind = 'app'
       AND app.source_key = CONVERT(LOWER(h.occurrence_id) USING utf8mb4) COLLATE utf8mb4_bin
       AND app.provider = h.source_used
       AND app.master_track_id <=> h.master_track_id
       AND (h.external_id IS NULL OR app.external_id = BINARY h.external_id)
     ORDER BY h.history_id`,
    [userId, afterId, ...(before === null ? [] : [before]), limit]
  );

  const changes = [];
  let updated = 0;
  for (const row of rows) {
    const previous = Number(row.duration_listened_seconds);
    const evidence = [
      ['app occurrence', row.app_ms],
      ['linked Spotify Extended History', row.spotify_ms],
      ['catalog song length (estimate)', useTrackDuration ? Number(row.track_seconds) * 1000 : null],
    ].find(([, milliseconds]) => Number(milliseconds) >= (previous + 1) * 1000
      && Number(milliseconds) <= 86_400_000);
    if (!evidence) continue;

    const [source, milliseconds] = evidence;
    const seconds = Math.floor(Number(milliseconds) / 1000);
    changes.push({ history_id: row.history_id, previous, seconds, source });
    if (apply) {
      const result = await query(
        `UPDATE Listening_History SET duration_listened_seconds = ?
         WHERE user_id = ? AND history_id = CAST(? AS UNSIGNED) AND duration_listened_seconds = ?`,
        [seconds, userId, row.history_id, previous]
      );
      updated += result.affectedRows;
    }
  }
  return { scanned: rows.length, changes, updated, lastId: rows.at(-1)?.history_id };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log(HELP);
    return;
  }
  const options = parseArgs(args);
  try {
    const result = options.apply
      ? await transaction(async (query) => {
        await lockUser(query, options.userId);
        return repair(query, options);
      })
      : await repair(db.query, options);
    if (result.changes.length) console.table(result.changes);
    console.log(`[${options.apply ? 'APPLY' : 'DRY-RUN'}] Scanned ${result.scanned}, repairable ${result.changes.length}, updated ${result.updated}.`);
    if (result.scanned === options.limit) console.log(`Next batch: --after-id=${result.lastId}`);
  } finally {
    await db.getPool().end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.code ? `Backfill failed (${error.code}). Check database access and migrations.` : error.message);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, repair };
