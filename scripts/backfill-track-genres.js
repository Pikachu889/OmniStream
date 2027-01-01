require('dotenv').config();
const db = require('../src/backend/config/db');
const { enrichTrackGenre } = require('../src/backend/services/musicBrainzService');
const discogsService = require('../src/backend/services/discogsService');

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const DEFAULT_BATCH_SIZE = 25;
const MAX_BATCH_SIZE = 100;

function parsePositiveInt(raw, fallback, min, max, flagName) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`${flagName} must be an integer between ${min} and ${max}`);
  }
  return num;
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    apply: false,
    afterId: 0,
    limit: DEFAULT_LIMIT,
    batchSize: DEFAULT_BATCH_SIZE,
  };

  for (const arg of argv) {
    if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--dry-run') {
      opts.apply = false;
    } else if (arg.startsWith('--after-id=')) {
      opts.afterId = parsePositiveInt(arg.slice('--after-id='.length), 0, 0, Number.MAX_SAFE_INTEGER, '--after-id');
    } else if (arg.startsWith('--limit=')) {
      opts.limit = parsePositiveInt(arg.slice('--limit='.length), DEFAULT_LIMIT, 1, MAX_LIMIT, '--limit');
    } else if (arg.startsWith('--batch-size=')) {
      opts.batchSize = parsePositiveInt(arg.slice('--batch-size='.length), DEFAULT_BATCH_SIZE, 1, MAX_BATCH_SIZE, '--batch-size');
    } else {
      throw new Error(`Unknown flag: ${arg}. Supported flags: --apply, --dry-run, --after-id=<N>, --limit=<N>, --batch-size=<N>`);
    }
  }

  return opts;
}

async function fetchEligibleBatch(afterId, batchSize) {
  return db.query(
    `SELECT mt.master_track_id, mt.title, mt.isrc_code,
            mt.duration_seconds * 1000 AS duration_ms,
            GROUP_CONCAT(DISTINCT a.name ORDER BY CASE WHEN ta.role = 'Primary' THEN 0 ELSE 1 END, a.name SEPARATOR ' || ') AS artists
     FROM Master_Tracks mt
     INNER JOIN Genres g ON g.genre_id = mt.genre_id
     LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
     LEFT JOIN Artists a ON a.artist_id = ta.artist_id
     WHERE mt.master_track_id > ?
       AND mt.genre_source = 'unknown'
       AND mt.status = 'Active'
       AND mt.is_demo = FALSE
       AND NOT EXISTS (
         SELECT 1 FROM Local_Uploads lu
         WHERE lu.master_track_id = mt.master_track_id
       )
       AND EXISTS (
         SELECT 1 FROM Platform_Sources ps
         WHERE ps.master_track_id = mt.master_track_id
           AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
           AND ps.is_available = TRUE
       )
     GROUP BY mt.master_track_id, mt.title, mt.isrc_code, mt.duration_seconds
     ORDER BY mt.master_track_id ASC
     LIMIT ?`,
    [afterId, batchSize]
  );
}

async function main() {
  const opts = parseCliArgs();
  const hasMusicBrainz = Boolean(String(process.env.MUSICBRAINZ_CONTACT || '').trim());
  const hasDiscogs = discogsService.isConfigured();

  if (opts.apply && !hasMusicBrainz && !hasDiscogs) {
    throw new Error('Set MUSICBRAINZ_CONTACT (and/or DISCOGS_ACCESS_TOKEN for fallback) before running genre backfill with --apply.');
  }

  const modeLabel = opts.apply ? 'APPLY' : 'DRY-RUN';
  console.log(
    `[${modeLabel}] Backfill track genres (after-id=${opts.afterId}, limit=${opts.limit}, batch-size=${opts.batchSize}, musicbrainz=${hasMusicBrainz ? 'enabled' : 'disabled'}, discogs_fallback=${hasDiscogs ? 'enabled' : 'disabled'})`
  );

  try {
    let cursorId = opts.afterId;
    let scanned = 0;
    let enriched = 0;
    let remaining = opts.limit;
    let firstId = null;
    let lastId = null;

    while (remaining > 0) {
      const fetchSize = Math.min(opts.batchSize, remaining);
      const batch = await fetchEligibleBatch(cursorId, fetchSize);
      if (!batch.length) break;

      for (const track of batch) {
        const trackId = Number(track.master_track_id);
        if (firstId === null) firstId = trackId;
        lastId = trackId;
        cursorId = trackId;
        scanned += 1;
        remaining -= 1;

        if (!opts.apply) {
          continue;
        }

        const artists = typeof track.artists === 'string' && track.artists.trim()
          ? track.artists.split(' || ').map((name) => name.trim()).filter(Boolean)
          : [];
        const result = await enrichTrackGenre(trackId, {
          isrc: track.isrc_code,
          title: track.title,
          artists,
          duration_ms: track.duration_ms,
        });
        if (result) enriched += 1;
      }

      console.log(
        `[${modeLabel}] Processed ${scanned}/${opts.limit} candidate(s); last_id=${lastId}`
        + (opts.apply ? `; enriched=${enriched}` : ' (no DB writes or external lookups performed)')
      );

      if (batch.length < fetchSize) break;
    }

    if (scanned === 0) {
      console.log(`[${modeLabel}] No eligible provider tracks found after master_track_id=${opts.afterId}.`);
    } else if (!opts.apply) {
      console.log(
        `[DRY-RUN] Found ${scanned} eligible track(s) (master_track_id ${firstId}..${lastId}). `
        + `Re-run with --apply --after-id=${opts.afterId} --limit=${opts.limit} to enrich.`
      );
    } else {
      console.log(
        `[APPLY] Completed ${scanned} track(s); enriched=${enriched}; next cursor: --after-id=${lastId}. `
        + 'Tracks without a confident match remain Unclassified.'
      );
    }
  } finally {
    await db.getPool().end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Genre backfill failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  parseCliArgs,
  fetchEligibleBatch,
};
