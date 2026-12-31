const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const childProcess = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const validId = 'AbCdEfGhIjKlMnOpQrStUv';
const workerPath = path.join(root, 'scripts', 'spotify_play_counts.py');
const adapterPath = require.resolve('../../src/backend/providers/spotifyPlayCountAdapter');
const db = require('../../src/backend/config/db');
const {
  getTrackPlayCounts,
  resetPlayStatsCache,
} = require('../../src/backend/services/playStatsService');

function setMockDb(handler) {
  db.setPool({
    execute: async (sql, params = []) => [
      await handler(String(sql).replace(/\s+/g, ' ').trim(), params),
      [],
    ],
  });
}

function getPython() {
  const venvPython = process.platform === 'win32'
    ? path.join(root, '.venv-spotify-counts', 'Scripts', 'python.exe')
    : path.join(root, '.venv-spotify-counts', 'bin', 'python');
  return fs.existsSync(venvPython) ? venvPython : (process.platform === 'win32' ? 'python' : 'python3');
}

function runWorker(ids, options = {}) {
  const fixtureDir = path.join(root, 'tests', 'fixtures', 'spotify_scraper_mock');
  const env = {
    ...process.env,
    PYTHONPATH: options.noFixture ? '' : fixtureDir,
    OMNISTREAM_TEST_SPOTIFY_MODE: options.mode || '',
  };
  const args = [...(options.pythonArgs || []), workerPath, ...ids];
  return JSON.parse(execFileSync(getPython(), args, {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 5000,
  }));
}

test('Spotify count worker rejects invalid IDs without importing or calling the provider', () => {
  const result = runWorker(['not-a-track-id']);
  assert.deepEqual(result.counts, {});
  assert.equal(result.errors['not-a-track-id'], 'invalid_track_id');
  assert.equal(result.rate_limited, false);
});

test('Spotify count worker limits a request to 20 validated IDs', () => {
  const ids = Array.from({ length: 21 }, (_, index) => `${String(index).padStart(2, '0')}${validId.slice(2)}`);
  const result = runWorker(ids);
  assert.equal(Object.keys(result.counts).length, 20);
  assert.equal(result.errors[ids[20]], 'batch_limit_exceeded');
});

test('Spotify count worker keeps zero, omits None, and returns safe package failures', () => {
  const zeroId = `${validId.slice(0, -1)}0`;
  const noneId = `${validId.slice(0, -1)}1`;
  const counts = runWorker([zeroId, noneId]);
  assert.equal(counts.counts[zeroId], '0');
  assert.equal(Object.hasOwn(counts.counts, noneId), false);

  const missingPackage = runWorker([validId], { pythonArgs: ['-S'], noFixture: true });
  assert.equal(missingPackage.errors._runtime, 'package_unavailable');
  assert.deepEqual(missingPackage.counts, {});
});

test('Spotify count worker reports timeout and rate-limit outcomes without exposing exception text', () => {
  const timedOut = runWorker([validId], { mode: 'timeout' });
  assert.equal(timedOut.errors[validId], 'network_error');
  assert.equal(JSON.stringify(timedOut).includes('TimeoutError'), false);

  const limited = runWorker([validId], { mode: 'rate_limited' });
  assert.equal(limited.rate_limited, true);
  assert.equal(limited.errors[validId], 'rate_limited');
});

test('Spotify count worker keeps provider error details private for not-found and scraper exceptions', () => {
  const notFound = runWorker([validId], { mode: 'not_found' });
  assert.equal(notFound.errors[validId], 'not_found');
  const failed = runWorker([validId], { mode: 'error' });
  assert.equal(failed.errors[validId], 'lookup_failed');
  assert.equal(JSON.stringify(failed).includes('SpotifyScraperError'), false);
});

test('Spotify scraper deployment is pinned, hash-locked, isolated in Docker, and migration index is static', () => {
  const requirements = fs.readFileSync(path.join(root, 'requirements-spotify-counts.txt'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  const migration = fs.readFileSync(path.join(root, 'db', '18_listening_history_lookup.sql'), 'utf8');
  assert.match(requirements, /^spotifyscraper==3\.9\.2\s+\\\r?$\s+--hash=sha256:/m);
  assert.match(requirements, /--hash=sha256:[a-f0-9]{64}/);
  assert.match(dockerfile, /python3 -m venv \/opt\/spotify-counts-venv/);
  assert.match(dockerfile, /pip install --no-cache-dir --require-hashes --no-deps/);
  assert.match(dockerfile, /SPOTIFY_SCRAPER_ENABLED=false/);
  assert.match(migration, /ALTER TABLE Listening_History ADD INDEX/i);
  assert.match(migration, /occurrence_id/i);
});

test('Spotify adapter sanitizes subprocess environment and coalesces duplicate IDs while preserving zero', async () => {
  const originalSpawn = childProcess.spawn;
  const originalEnabled = process.env.SPOTIFY_SCRAPER_ENABLED;
  const originalPython = process.env.SPOTIFY_SCRAPER_PYTHON;
  const originalSecret = process.env.SPOTIFY_CLIENT_SECRET;
  let spawnCount = 0;
  let lastOptions;
  let lastArgs;
  let response = null;
  let stall = false;
  const children = [];

  childProcess.spawn = (_binary, args, options) => {
    spawnCount += 1;
    lastArgs = args;
    lastOptions = options;
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.exitCode = null;
    children.push(child);
    child.stdout.on('end', () => {
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    child.kill = () => {
      child.killed = true;
      child.exitCode = 1;
      process.nextTick(() => child.emit('close', 1, 'SIGTERM'));
      return true;
    };
    process.nextTick(() => {
      if (stall) return;
      child.stdout.end(JSON.stringify(response || {
        counts: Object.fromEntries(args.slice(1).map((id) => [id, '0'])),
        rate_limited: false,
        as_of: 'mock',
      }));
    });
    return child;
  };

  delete require.cache[adapterPath];
  const adapter = require(adapterPath);
  process.env.SPOTIFY_SCRAPER_ENABLED = 'true';
  process.env.SPOTIFY_SCRAPER_PYTHON = 'mock-python';
  process.env.SPOTIFY_CLIENT_SECRET = 'must-not-leak';
  try {
    adapter.resetSpotifyPlayCountCache();
    process.env.SPOTIFY_SCRAPER_ENABLED = 'false';
    assert.deepEqual(await adapter.fetchTrackPlayCounts([validId]), new Map());
    assert.equal(spawnCount, 0, 'disabled scraper must not spawn');

    process.env.SPOTIFY_SCRAPER_ENABLED = 'true';
    assert.deepEqual(await adapter.fetchTrackPlayCounts(['bad-id']), new Map());
    assert.equal(spawnCount, 0);

    const [first, duplicate] = await Promise.all([
      adapter.fetchTrackPlayCounts([validId]),
      adapter.fetchTrackPlayCounts([validId]),
    ]);
    assert.equal(spawnCount, 1);
    assert.equal(first.get(validId).value, '0');
    assert.equal(duplicate.get(validId).value, '0');
    assert.equal(lastOptions.shell, false);
    assert.equal(lastOptions.env.SPOTIFY_CLIENT_SECRET, undefined);
    assert.equal(lastOptions.env.PYTHONNOUSERSITE, '1');
    assert.equal((await adapter.fetchTrackPlayCounts([validId])).get(validId).value, '0');
    assert.equal(spawnCount, 1, 'cached zero must not spawn another process');

    adapter.resetSpotifyPlayCountCache();
    response = null;
    const boundedIds = Array.from({ length: 16 }, (_, index) => `${String(index).padStart(2, '0')}${validId.slice(2)}`);
    await adapter.fetchTrackPlayCounts(boundedIds);
    assert.ok(lastArgs.length - 1 <= adapter.MAX_BATCH_SIZE, 'subprocess arguments stay within the adapter batch cap');

    adapter.resetSpotifyPlayCountCache();
    response = { counts: {}, rate_limited: true, as_of: 'mock' };
    const limitedId = 'ZyXwVuTsRqPoNmLkJiHgFe';
    const beforeCooldown = spawnCount;
    assert.deepEqual(await adapter.fetchTrackPlayCounts([limitedId]), new Map());
    assert.equal(spawnCount, beforeCooldown + 1);
    assert.deepEqual(await adapter.fetchTrackPlayCounts(['BcDeFgHiJkLmNoPqRsTuVw']), new Map());
    assert.equal(spawnCount, beforeCooldown + 1, 'rate-limit cooldown prevents immediate new subprocesses');

    adapter.resetSpotifyPlayCountCache();
    response = null;
    stall = true;
    const beforeTimeout = spawnCount;
    assert.deepEqual(await adapter.fetchTrackPlayCounts(['QrStUvWxYzAbCdEfGhIjKl'], { timeoutMs: 1000 }), new Map());
    assert.equal(spawnCount, beforeTimeout + 1);
    assert.equal(children.at(-1).killed, true, 'deadline terminates a stuck child');
  } finally {
    adapter.resetSpotifyPlayCountCache();
    childProcess.spawn = originalSpawn;
    if (originalEnabled === undefined) delete process.env.SPOTIFY_SCRAPER_ENABLED;
    else process.env.SPOTIFY_SCRAPER_ENABLED = originalEnabled;
    if (originalPython === undefined) delete process.env.SPOTIFY_SCRAPER_PYTHON;
    else process.env.SPOTIFY_SCRAPER_PYTHON = originalPython;
    if (originalSecret === undefined) delete process.env.SPOTIFY_CLIENT_SECRET;
    else process.env.SPOTIFY_CLIENT_SECRET = originalSecret;
    delete require.cache[adapterPath];
  }
});

test('play stats aggregate qualified local occurrences through verified canonical aliases only', async () => {
  resetPlayStatsCache();
  const canonicalId = validId;
  const externalId = 'legacy-sp-track';
  const seenQueries = [];
  setMockDb((sql, params) => {
    seenQueries.push({ sql, params });
    if (sql.includes('INNER JOIN Master_Tracks mt') && sql.includes('external_track_id')) {
      return [{ platform: 'Spotify', external_track_id: externalId, master_track_id: 41 }];
    }
    if (sql.includes('FROM Local_Uploads')) return [];
    if (sql.includes('COUNT(*) AS local_listens') && sql.includes('master_track_id IN')) {
      return [{ master_track_id: 41, local_listens: 4 }];
    }
    if (sql.includes('SELECT master_track_id, platform, external_track_id, stream_uri')) {
      return [{
        master_track_id: 41,
        platform: 'Spotify',
        external_track_id: externalId,
        stream_uri: `https://open.spotify.com/track/${canonicalId}`,
      }];
    }
    if (sql.includes('COUNT(*) AS local_listens') && sql.includes('source_used = ?')) {
      assert.match(sql, /occurrence_id IS NOT NULL/);
      assert.match(sql, /master_track_id IS NULL/);
      return [{ source_used: 'Spotify', external_id: canonicalId, local_listens: 3 }];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });

  try {
    const result = await getTrackPlayCounts({
      tracks: [
        { master_track_id: 41 },
        { provider: 'Spotify', external_id: externalId },
      ],
      includeReported: false,
    });
    assert.deepEqual(result.counts.map((row) => row.local_listens), [7, 7]);
    assert.deepEqual(result.counts.map((row) => row.reported_counts), [[], []]);
    assert.equal(JSON.stringify(result).includes('Local_Upload'), false);
    const historicalLookup = seenQueries.find(({ sql }) => sql.includes('source_used = ?'));
    assert.ok(historicalLookup.params.includes(canonicalId), 'verified alias expands to canonical provider ID');
  } finally {
    resetPlayStatsCache();
  }
});
