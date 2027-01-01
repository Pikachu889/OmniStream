const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const youtubeAdapter = require('../../src/backend/providers/youtubeAdapter');

const root = path.resolve(__dirname, '../..');
const workerPath = path.join(root, 'scripts', 'spotify_charts.py');
const fixtureDir = path.join(root, 'tests', 'fixtures', 'spotify_charts_mock');
const adapterPath = require.resolve('../../src/backend/providers/spotifyChartsAdapter');
const chartServicePath = require.resolve('../../src/backend/services/chartService');

function getPython() {
  const venvPython = process.platform === 'win32'
    ? path.join(root, '.venv-spotify-counts', 'Scripts', 'python.exe')
    : path.join(root, '.venv-spotify-counts', 'bin', 'python');
  return fs.existsSync(venvPython) ? venvPython : (process.platform === 'win32' ? 'python' : 'python3');
}

function runChartWorker(chartKey, mode = '', options = {}) {
  const env = {
    ...process.env,
    PYTHONPATH: options.noFixture ? '' : fixtureDir,
    OMNISTREAM_TEST_CHARTS_MODE: mode,
  };
  const args = [...(options.pythonArgs || []), workerPath, ...(chartKey === null ? [] : [chartKey])];
  return JSON.parse(execFileSync(getPython(), args, {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 5000,
  }));
}

function withEnv(patch, fn) {
  const prev = {};
  for (const key of Object.keys(patch)) prev[key] = process.env[key];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function fakeChild({ stdoutText = '', exitCode = 0, stall = false, stderrText = '' } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.exitCode = null;
  child.kill = (signal) => {
    child.killed = true;
    child.exitCode = 1;
    process.nextTick(() => child.emit('close', 1, signal));
    return true;
  };
  child.stdout.on('end', () => {
    if (child.exitCode === null) child.exitCode = exitCode;
    child.emit('close', exitCode, null);
  });
  process.nextTick(() => {
    if (stall) return;
    if (stderrText) child.stderr.write(stderrText);
    child.stdout.end(stdoutText);
  });
  return child;
}

function chartWorkerPayload(overrides = {}) {
  return {
    ok: true,
    chart_key: 'top-50-usa',
    title: 'Mock Chart top-50-usa',
    source_url: 'https://open.spotify.com/playlist/37i9dQZEVXbLRQDuF5jeBp',
    as_of: '2026-01-01T00:00:00Z',
    items: [
      {
        rank: 1,
        external_id: 'AbCdEfGhIjKlMnOpQrStUv',
        title: 'Mock Chart Song 1',
        artists: ['Mock Artist 1'],
        album_title: 'Mock Album 1',
        duration_ms: 181000,
        artwork_url: 'https://i.scdn.co/image/art1',
        canonical_url: 'https://open.spotify.com/track/AbCdEfGhIjKlMnOpQrStUv',
        playable: true,
        play_count: '1001',
      },
      {
        rank: 2,
        external_id: 'AbCdEfGhIjKlMnOpQrStWx',
        title: 'Mock Chart Song 2',
        artists: ['Mock Artist 2'],
        duration_ms: 182000,
        artwork_url: 'https://i.scdn.co/image/art2',
        canonical_url: 'https://open.spotify.com/track/AbCdEfGhIjKlMnOpQrStWx',
        playable: false,
      },
    ],
    rate_limited: false,
    ...overrides,
  };
}

async function withMockedSpawn(handler, fn) {
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = handler;
  delete require.cache[adapterPath];
  delete require.cache[chartServicePath];
  const adapter = require(adapterPath);
  const chartService = require(chartServicePath);
  try {
    return await fn({ adapter, chartService });
  } finally {
    childProcess.spawn = originalSpawn;
    delete require.cache[adapterPath];
    delete require.cache[chartServicePath];
  }
}

async function withServer(fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('Phase 20: Spotify chart Python worker enforces allowlist, caps tracks, and redacts unsafe fields', () => {
  const ok = runChartWorker('top-50-usa', '');
  assert.equal(ok.ok, true);
  assert.equal(ok.chart_key, 'top-50-usa');
  assert.equal(ok.items.length, 3);
  assert.equal(ok.items[0].rank, 1);
  assert.equal(ok.items[0].play_count, '1001');
  assert.equal(JSON.stringify(ok).includes('preview_url'), false);

  const invalid = runChartWorker('https://evil.test/playlist', 'error');
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, 'invalid_chart_key');
  assert.equal(runChartWorker(null, '').error, 'invalid_chart_key');

  const oversized = runChartWorker('top-50-global', 'oversized');
  assert.equal(oversized.ok, true);
  assert.equal(oversized.items.length, 50);
  assert.equal(oversized.items[49].rank, 50);

  const partial = runChartWorker('top-50-usa', 'partial');
  assert.equal(partial.ok, true);
  assert.equal(partial.items.length, 2);
  assert.equal(partial.items[0].rank, 1);
  assert.equal(partial.items[1].rank, 2);

  const wrapped = runChartWorker('top-50-usa', 'wrapped');
  assert.equal(wrapped.ok, true);
  assert.deepEqual(wrapped.items.map((item) => [item.rank, item.position]), [[1, 1], [4, 4]],
    '3.9.2 PlaylistTrack wrappers retain published position while local/null entries are omitted');
  assert.deepEqual(wrapped.items.map((item) => item.external_id), [
    'AbCdEfGhIjKlMnOpQrSt01',
    'AbCdEfGhIjKlMnOpQrSt03',
  ]);
  assert.ok(wrapped.items.every((item) => item.artwork_url.startsWith('https://i.scdn.co/')));

  const unsafe = runChartWorker('top-50-usa', 'unsafe');
  assert.equal(unsafe.ok, true);
  assert.equal(unsafe.items.length, 2);
  assert.equal(unsafe.items[0].artwork_url, 'https://i.scdn.co/image/mock1', 'unsafe track images must fall back to safe album art');
  assert.equal(unsafe.items[0].canonical_url, 'https://open.spotify.com/track/AbCdEfGhIjKlMnOpQrSt01');
  assert.equal(Object.hasOwn(unsafe.items[0], 'play_count'), false);
  assert.equal(unsafe.items[0].duration_ms, 0);
  assert.equal(JSON.stringify(unsafe).includes('synthetic'), false);

  const empty = runChartWorker('top-50-usa', 'empty');
  assert.equal(empty.ok, true);
  assert.deepEqual(empty.items, []);

  const limited = runChartWorker('top-50-usa', 'rate_limited');
  assert.equal(limited.ok, false);
  assert.equal(limited.rate_limited, true);
  assert.equal(limited.error, 'rate_limited');
  assert.equal(limited.retry_after_seconds, 37);
  assert.equal(JSON.stringify(limited).includes('RateLimitedError'), false);

  const authError = runChartWorker('top-50-usa', 'auth_error');
  assert.equal(authError.ok, false);
  assert.equal(authError.error, 'auth_error');
  assert.equal(JSON.stringify(authError).includes('synthetic'), false);

  const statusLimited = runChartWorker('top-50-usa', 'status_429');
  assert.equal(statusLimited.rate_limited, true);
  assert.equal(statusLimited.error, 'rate_limited');

  assert.equal(runChartWorker('top-50-usa', 'not_found').error, 'not_found');
  assert.equal(runChartWorker('top-50-usa', 'network_error').error, 'network_error');
  assert.equal(runChartWorker('top-50-usa', 'timeout').error, 'network_error');
  assert.equal(runChartWorker('top-50-usa', 'error').error, 'lookup_failed');
  assert.equal(runChartWorker('top-50-usa', '', { pythonArgs: ['-S'], noFixture: true }).error, 'package_unavailable');
});

test('Phase 20: Spotify chart adapter sanitizes child environment and normalizes chart items', async () => {
  const spawns = [];
  await withEnv({ SPOTIFY_CHARTS_ENABLED: 'true', SPOTIFY_SCRAPER_PYTHON: 'mock-python' }, () =>
    withMockedSpawn((bin, args, options) => {
      spawns.push({ bin, args, options });
      return fakeChild({ stdoutText: JSON.stringify(chartWorkerPayload()) });
    }, async ({ adapter }) => {
      const env = adapter.buildSanitizedEnv({
        PATH: '/usr/bin',
        SPOTIFY_CLIENT_SECRET: 'must-not-leak',
        GENIUS_CLIENT_ACCESS_TOKEN: 'must-not-leak',
        DB_PASSWORD: 'must-not-leak',
      });
      assert.equal(env.PATH, '/usr/bin');
      assert.equal(env.SPOTIFY_CLIENT_SECRET, undefined);
      assert.equal(env.GENIUS_CLIENT_ACCESS_TOKEN, undefined);
      assert.equal(env.DB_PASSWORD, undefined);
      assert.equal(env.PYTHONUTF8, '1');

      assert.equal(adapter.resolveChartScope('US', 'current').chartKey, 'top-50-usa');
      assert.equal(adapter.resolveChartScope('GLOBAL', 'weekly').chartKey, 'top-songs-global');
      assert.equal(adapter.resolveChartScope('GB', 'current'), null);
      assert.equal(adapter.resolveChartScope('US', 'weekly'), null);

      const result = await adapter.fetchSpotifyChart('US', 'current');
      assert.equal(result.ok, true);
      assert.equal(result.items.length, 2);
      assert.equal(result.items[0].rank, 1);
      assert.equal(result.items[0].track._kind, 'live');
      assert.equal(result.items[0].track.provider, 'Spotify');
      assert.equal(result.items[0].counts.streams, '1001');
      assert.equal(result.items[0].track.playable, true);
      assert.equal(result.items[1].track.playable, false);
      assert.equal(Object.hasOwn(result.items[1], 'counts'), false);
      assert.equal(spawns.length, 1);
      assert.equal(spawns[0].args[1], 'top-50-usa');
      assert.equal(spawns[0].options.shell, false);
      assert.equal(JSON.stringify(result).includes('must-not-leak'), false);
    })
  );
});

test('Phase 20: Spotify chart adapter handles timeout, stdio overflow, rate-limit cooldown, and unsupported scope', async () => {
  let mode = 'timeout';
  const spawns = [];
  await withEnv({ SPOTIFY_CHARTS_ENABLED: 'true', SPOTIFY_SCRAPER_PYTHON: 'mock-python' }, () =>
    withMockedSpawn((_bin, args, options) => {
      spawns.push(args[1]);
      if (mode === 'timeout') return fakeChild({ stall: true, stderrText: 'synthetic traceback secret' });
      if (mode === 'overflow') {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.killed = false;
        child.exitCode = null;
        child.kill = (signal) => {
          child.killed = true;
          child.exitCode = 1;
          process.nextTick(() => child.emit('close', 1, signal));
          return true;
        };
        process.nextTick(() => child.stdout.write('x'.repeat(300 * 1024)));
        return child;
      }
      return fakeChild({
        stdoutText: JSON.stringify(chartWorkerPayload({ ok: false, rate_limited: true, error: 'rate_limited', items: [] })),
      });
    }, async ({ adapter }) => {
      const unsupported = await adapter.fetchSpotifyChart('GB', 'current');
      assert.equal(unsupported.unsupported, true);
      assert.equal(spawns.length, 0);

      const timedOut = await adapter.fetchSpotifyChart('US', 'current', { timeoutMs: 2000 });
      assert.equal(timedOut.ok, false);
      assert.equal(timedOut.error, 'timeout');
      assert.equal(JSON.stringify(timedOut).includes('synthetic traceback'), false);

      mode = 'overflow';
      const overflowed = await adapter.fetchSpotifyChart('US', 'current');
      assert.equal(overflowed.ok, false);
      assert.equal(overflowed.error, 'output_limit_exceeded');

      mode = 'rate_limited';
      const limited = await adapter.fetchSpotifyChart('US', 'current');
      assert.equal(limited.ok, false);
      assert.equal(limited.rateLimited, true);
      const spawnsBeforeCooldown = spawns.length;
      const cooled = await adapter.fetchSpotifyChart('GLOBAL', 'current');
      assert.equal(cooled.error, 'rate_limited');
      assert.equal(spawns.length, spawnsBeforeCooldown, 'rate-limit cooldown must suppress child spawns');
    })
  );
});

test('Phase 20: chart service validates params, scopes, fresh cache, stale fallback, and panel isolation', async () => {
  const dbRows = [{ external_track_id: 'AbCdEfGhIjKlMnOpQrStUv', master_track_id: 9, isrc_code: 'USRC17607839' }];
  const pool = {
    execute: async (sql) => [
      String(sql).includes('FROM Platform_Sources ps') ? dbRows : [],
      [],
    ],
  };
  db.setPool(pool);

  let chartSpawnMode = 'ok';
  let fetchMode = 'ok';
  let ytCalls = 0;
  const realIsSearchConfigured = youtubeAdapter.isSearchConfigured;
  const realFetchMusicChart = youtubeAdapter.fetchMusicChart;
  youtubeAdapter.isSearchConfigured = () => true;
  youtubeAdapter.fetchMusicChart = async () => {
    ytCalls += 1;
    if (fetchMode === 'fail') throw Object.assign(new Error('quota'), { code: 'QUOTA_EXCEEDED' });
    return {
      title: 'YouTube Music — Most Popular (US)',
      sourceUrl: 'https://charts.youtube.com/',
      asOf: '2026-01-01T00:00:00Z',
      items: [{
        rank: 1,
        track: {
          _kind: 'live',
          provider: 'YouTube',
          external_id: 'dQw4w9WgXcQ',
          title: 'Mock YT Song',
          artists: ['Mock YT Artist'],
          duration_ms: 200000,
          artwork_url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
          canonical_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        },
      }],
    };
  };

  try {
    await withEnv({ SPOTIFY_CHARTS_ENABLED: 'true', SPOTIFY_SCRAPER_PYTHON: 'mock-python' }, () =>
      withMockedSpawn((_bin, _args) => {
        if (chartSpawnMode === 'ok') return fakeChild({ stdoutText: JSON.stringify(chartWorkerPayload()) });
        return fakeChild({ stdoutText: JSON.stringify(chartWorkerPayload({ ok: false, error: 'network_error', items: [] })) });
      }, async ({ chartService }) => {
        assert.equal(chartService.validateChartParams().region, 'US');
        assert.equal(chartService.validateChartParams('us', 'CURRENT').timeframe, 'current');
        assert.equal(chartService.validateChartParams('ZZ', 'current').valid, false);
        assert.equal(chartService.validateChartParams('US', 'monthly').valid, false);

        const invalid = await chartService.getCharts({ region: 'ZZ', timeframe: 'current' });
        assert.equal(invalid.statusCode, 400);
        assert.equal(invalid.body.code, 'INVALID_CHART_PARAMS');

        const globalWeekly = await chartService.getCharts({ region: 'GLOBAL', timeframe: 'weekly' });
        assert.equal(globalWeekly.statusCode, 200);
        const ytPanel = globalWeekly.body.panels.find((p) => p.provider === 'YouTube');
        const spPanel = globalWeekly.body.panels.find((p) => p.provider === 'Spotify');
        assert.equal(ytPanel.status, 'unsupported', 'YouTube has no GLOBAL/weekly scope');
        assert.equal(spPanel.status, 'fresh', 'Spotify supports GLOBAL weekly editorial chart');

        const fresh = await chartService.getCharts({ region: 'US', timeframe: 'current' });
        const ytFresh = fresh.body.panels.find((p) => p.provider === 'YouTube');
        const spFresh = fresh.body.panels.find((p) => p.provider === 'Spotify');
        assert.equal(ytFresh.status, 'fresh');
        assert.equal(spFresh.status, 'fresh');
        assert.equal(spFresh.items.length, 2);
        assert.equal(spFresh.items[0].track.master_track_id, 9, 'catalog enrichment must attach master_track_id');
        assert.equal(spFresh.items[0].track.isrc, 'USRC17607839');

        const callsBeforeCache = { yt: ytCalls };
        const cached = await chartService.getCharts({ region: 'US', timeframe: 'current' });
        assert.equal(ytCalls, callsBeforeCache.yt, 'fresh YouTube panel must be cached');
        assert.deepEqual(cached.body.panels.find((p) => p.provider === 'Spotify').items, spFresh.items);

        const realNow = Date.now;
        Date.now = () => realNow() + 11 * 60 * 1000;
        try {
          chartSpawnMode = 'fail';
          fetchMode = 'fail';
          const stale = await chartService.getCharts({ region: 'US', timeframe: 'current' });
          assert.equal(stale.body.panels.find((p) => p.provider === 'Spotify').status, 'stale');
          assert.equal(stale.body.panels.find((p) => p.provider === 'YouTube').status, 'stale');
        } finally {
          Date.now = realNow;
        }

        chartService.resetChartsCache();
        const failed = await chartService.getCharts({ region: 'US', timeframe: 'current' });
        assert.equal(failed.statusCode, 200, 'partial provider failures must degrade to safe panels');
        assert.equal(failed.body.panels.find((p) => p.provider === 'Spotify').status, 'failed');
        assert.equal(failed.body.panels.find((p) => p.provider === 'YouTube').status, 'failed');
        assert.match(failed.body.panels.find((p) => p.provider === 'YouTube').reason, /quota|rate limit/i);
      })
    );
  } finally {
    youtubeAdapter.isSearchConfigured = realIsSearchConfigured;
    youtubeAdapter.fetchMusicChart = realFetchMusicChart;
    db.setPool(null);
  }
});

test('Phase 20: /api/charts returns 400 for invalid scope and 200 with both panels for a valid scope', async () => {
  setMockPoolWithActiveUsers(db, { execute: async () => [[], []] });
  try {
    await withServer(async (baseUrl) => {
      const invalid = await fetch(`${baseUrl}/api/charts?region=XX&timeframe=current`, {
        headers: { 'X-Forwarded-For': '198.51.105.1' },
      });
      assert.equal(invalid.status, 400);

      const valid = await fetch(`${baseUrl}/api/charts?region=US&timeframe=current`, {
        headers: { 'X-Forwarded-For': '198.51.105.2' },
      });
      assert.equal(valid.status, 200);
      const body = await valid.json();
      assert.deepEqual(body.requested, { region: 'US', timeframe: 'current' });
      assert.equal(body.panels.length, 2);
      assert.ok(body.panels.every((p) => Array.isArray(p.items)));
    });
  } finally {
    db.setPool(null);
  }
});
