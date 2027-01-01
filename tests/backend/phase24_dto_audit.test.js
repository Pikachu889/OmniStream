const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

process.env.AUTH_SECRET = process.env.AUTH_SECRET || 'phase24-dto-audit-test-secret';

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const {
  getAuthSecret,
  signToken,
  verifyToken,
  requireAuth,
  optionalAuth,
} = require('../../src/backend/middleware/auth');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const youtubeAdapter = require('../../src/backend/providers/youtubeAdapter');
const soundcloudAdapter = require('../../src/backend/providers/soundcloudAdapter');
const spotifyPlayCountAdapter = require('../../src/backend/providers/spotifyPlayCountAdapter');
const {
  getTrackPlayCounts,
  resetPlayStatsCache,
} = require('../../src/backend/services/playStatsService');
const listening = require('../../src/backend/services/listeningHistoryService');
const milestones = require('../../src/backend/services/milestoneService');

const spotifyChartsAdapterPath = require.resolve('../../src/backend/providers/spotifyChartsAdapter');
const chartServicePath = require.resolve('../../src/backend/services/chartService');

const USER_A = 7;
const USER_B = 8;
const SP_ID_1 = 'AbCdEfGhIjKlMnOpQrStUv';
const SP_ID_2 = 'ZyXwVuTsRqPoNmLkJiHgFe';
const YT_ID_1 = 'dQw4w9WgXcQ';
const YT_ID_2 = '9bZkp7q19f0';
const SC_ID_1 = '987654321';

function normalizeSql(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function authHeader(userId = USER_A, extra = {}) {
  return {
    Authorization: `Bearer ${signToken({ user_id: userId, role: 'Listener', auth_version: 0, ...extra })}`,
  };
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

function signRawJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', getAuthSecret()).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function fakeChild(stdoutObj) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.exitCode = null;
  child.kill = () => {
    child.killed = true;
    child.exitCode = 1;
    process.nextTick(() => child.emit('close', 1, 'SIGTERM'));
    return true;
  };
  process.nextTick(() => {
    child.stdout.end(JSON.stringify(stdoutObj));
    child.exitCode = 0;
    process.nextTick(() => child.emit('close', 0, null));
  });
  return child;
}

// ---------------------------------------------------------------------------
// AREA 1: Exact provider count ID canonicalization & mismatch rejection
// ---------------------------------------------------------------------------

test('Phase 24 Area 1: playStatsService canonicalizes raw URI/URL IDs across Platform_Sources, Listening_History, cache, singleflight, and rejects mismatched provider/ID', async () => {
  resetPlayStatsCache();
  const origYtConf = youtubeAdapter.isSearchConfigured;
  const origYtFetch = youtubeAdapter.fetchVideoViewCounts;
  const origSpConf = spotifyPlayCountAdapter.isConfigured;
  const origSpFetch = spotifyPlayCountAdapter.fetchTrackPlayCounts;
  const origScConf = soundcloudAdapter.isConfigured;
  const origScFetch = soundcloudAdapter.fetchTrackPlayCounts;

  const ytDispatched = [];
  const spDispatched = [];
  let scDispatched = [];

  youtubeAdapter.isSearchConfigured = () => true;
  youtubeAdapter.fetchVideoViewCounts = async (ids) => {
    ytDispatched.push([...ids]);
    return new Map(ids.map((id) => [id, {
      provider: 'YouTube',
      external_id: id,
      kind: 'views',
      value: id === YT_ID_1 ? '1000' : '2000',
      as_of: '2027-01-01T00:00:00.000Z',
    }]));
  };

  spotifyPlayCountAdapter.isConfigured = () => true;
  spotifyPlayCountAdapter.fetchTrackPlayCounts = async (ids) => {
    spDispatched.push([...ids]);
    const m = new Map();
    for (const id of ids) {
      if (id === SP_ID_1) {
        m.set(id, {
          provider: 'Spotify',
          external_id: id,
          kind: 'plays',
          value: '43210',
          as_of: '2027-01-01T00:00:00.000Z',
        });
      } else if (id === SP_ID_2) {
        // Simulate buggy upstream substituting a different external_id / provider
        m.set(id, {
          provider: 'Spotify',
          external_id: SP_ID_1,
          kind: 'plays',
          value: '999999',
          as_of: '2027-01-01T00:00:00.000Z',
        });
      }
    }
    return m;
  };

  soundcloudAdapter.isConfigured = () => true;
  soundcloudAdapter.fetchTrackPlayCounts = async (ids) => {
    scDispatched.push([...ids]);
    return new Map(ids.map((id) => [id, {
      // Simulate buggy upstream returning wrong provider
      provider: 'YouTube',
      external_id: id,
      kind: 'views',
      value: '777',
      as_of: '2027-01-01T00:00:00.000Z',
    }]));
  };

  db.setPool({
    execute: async (sql, params = []) => {
      const q = normalizeSql(sql);
      if (q.includes('SELECT ps.platform, ps.external_track_id, ps.master_track_id FROM Platform_Sources ps')) {
        // YT_ID_2 belongs to private upload master_track_id 99 owned by USER_B
        const rows = [];
        for (let i = 0; i < params.length; i += 2) {
          if (params[i] === 'YouTube' && params[i + 1] === YT_ID_2) {
            rows.push({ platform: 'YouTube', external_track_id: YT_ID_2, master_track_id: 99 });
          }
        }
        return [rows, []];
      }
      if (q.includes('FROM Local_Uploads')) {
        return [[{ master_track_id: 99, owner_id: USER_B }], []];
      }
      if (q.includes('FROM Listening_History') && q.includes('master_track_id IS NULL')) {
        return [[
          { source_used: 'Spotify', external_id: SP_ID_1, local_listens: 5 },
          { source_used: 'YouTube', external_id: YT_ID_1, local_listens: 2 },
        ], []];
      }
      return [[], []];
    },
  });

  try {
    // 1. URI / URL forms canonicalize cleanly, hit Listening_History canonical ID, and share cache with bare IDs
    const res = await getTrackPlayCounts({
      tracks: [
        { provider: 'Spotify', external_id: `spotify:track:${SP_ID_1}` },
        { provider: 'YouTube', external_id: `https://youtu.be/${YT_ID_1}` },
        // URL form of a video mapped to USER_B's private upload must STILL fail closed!
        { provider: 'YouTube', external_id: `https://www.youtube.com/watch?v=${YT_ID_2}` },
        // Mismatched external_id from upstream must be rejected (never substituted)
        { provider: 'Spotify', external_id: SP_ID_2 },
        // Mismatched provider from upstream must be rejected (never substituted)
        { provider: 'SoundCloud', external_id: SC_ID_1 },
      ],
      userId: USER_A,
      includeReported: true,
    });

    assert.deepEqual(spDispatched, [[SP_ID_1, SP_ID_2]]);
    assert.deepEqual(ytDispatched, [[YT_ID_1]], 'private upload URL must be blocked before YouTube fetch');
    assert.deepEqual(scDispatched, [[SC_ID_1]]);

    const [spUriRow, ytUrlRow, privYtRow, mismatchedIdRow, mismatchedProvRow] = res.counts;
    assert.equal(spUriRow.local_listens, 5);
    assert.equal(spUriRow.reported_counts.length, 1);
    assert.equal(spUriRow.reported_counts[0].external_id, SP_ID_1);
    assert.equal(spUriRow.reported_counts[0].value, '43210');

    assert.equal(ytUrlRow.local_listens, 2);
    assert.equal(ytUrlRow.reported_counts.length, 1);
    assert.equal(ytUrlRow.reported_counts[0].external_id, YT_ID_1);
    assert.equal(ytUrlRow.reported_counts[0].value, '1000');

    assert.equal(privYtRow.local_listens, 0);
    assert.deepEqual(privYtRow.reported_counts, []);
    assert.deepEqual(privYtRow.reported_status, []);

    assert.deepEqual(mismatchedIdRow.reported_counts, [], 'mismatched external_id from upstream must never be substituted');
    assert.deepEqual(mismatchedProvRow.reported_counts, [], 'mismatched provider from upstream must never be substituted');

    // 2. Subsequent bare canonical IDs hit the exact same cache entries (0 new upstream fetches)
    const cached = await getTrackPlayCounts({
      tracks: [
        { provider: 'Spotify', external_id: SP_ID_1 },
        { provider: 'YouTube', external_id: YT_ID_1 },
      ],
      userId: USER_A,
      includeReported: true,
    });
    assert.equal(spDispatched.length, 1);
    assert.equal(ytDispatched.length, 1);
    assert.equal(cached.counts[0].reported_status[0].status, 'cached');
    assert.equal(cached.counts[1].reported_status[0].status, 'cached');
  } finally {
    youtubeAdapter.isSearchConfigured = origYtConf;
    youtubeAdapter.fetchVideoViewCounts = origYtFetch;
    spotifyPlayCountAdapter.isConfigured = origSpConf;
    spotifyPlayCountAdapter.fetchTrackPlayCounts = origSpFetch;
    soundcloudAdapter.isConfigured = origScConf;
    soundcloudAdapter.fetchTrackPlayCounts = origScFetch;
    resetPlayStatsCache();
    db.setPool(null);
  }
});

// ---------------------------------------------------------------------------
// AREA 2: Roundtrip of active dynamic alternates via POST /api/history/counts
// ---------------------------------------------------------------------------

test('Phase 24 Area 2: POST /api/history/counts roundtrips separate dynamic alternates cleanly and keeps master_track_id scoped to verified sources', async () => {
  resetPlayStatsCache();
  const origYtConf = youtubeAdapter.isSearchConfigured;
  const origYtFetch = youtubeAdapter.fetchVideoViewCounts;
  const origSpConf = spotifyPlayCountAdapter.isConfigured;
  const origSpFetch = spotifyPlayCountAdapter.fetchTrackPlayCounts;

  youtubeAdapter.isSearchConfigured = () => true;
  youtubeAdapter.fetchVideoViewCounts = async (ids) => new Map(ids.map((id) => [id, {
    provider: 'YouTube',
    external_id: id,
    kind: 'views',
    value: '808080',
    as_of: '2027-01-01T00:00:00.000Z',
  }]));

  spotifyPlayCountAdapter.isConfigured = () => true;
  spotifyPlayCountAdapter.fetchTrackPlayCounts = async (ids) => new Map(ids.map((id) => [id, {
    provider: 'Spotify',
    external_id: id,
    kind: 'plays',
    value: '12000',
    as_of: '2027-01-01T00:00:00.000Z',
  }]));

  setMockPoolWithActiveUsers(db, {
    execute: async (sql, params = []) => {
      const q = normalizeSql(sql);
      if (q.includes('FROM Local_Uploads')) return [[], []];
      if (q.includes('COUNT(*) AS local_listens') && q.includes('master_track_id IN')) {
        return [[{ master_track_id: 42, local_listens: 9 }], []];
      }
      if (q.includes('SELECT master_track_id, platform, external_track_id, stream_uri')) {
        return [[{
          master_track_id: 42,
          platform: 'Spotify',
          external_track_id: SP_ID_1,
          stream_uri: `https://open.spotify.com/track/${SP_ID_1}`,
        }], []];
      }
      if (q.includes('COUNT(*) AS local_listens') && q.includes('master_track_id IS NULL')) {
        return [[{ source_used: 'YouTube', external_id: YT_ID_1, local_listens: 3 }], []];
      }
      return [[], []];
    },
  });

  try {
    await withEnv({ RATE_LIMIT_MAX: '0' }, () => withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/history/counts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader(USER_A), 'X-Forwarded-For': '198.51.240.1' },
        body: JSON.stringify({
          tracks: [
            { master_track_id: 42 },
            { provider: 'YouTube', external_id: YT_ID_1 },
            // Conservative invariant: uncataloged (provider, external_id) on a master_track_id entry
            // must NOT pollute mt:42 with unverified sources or unlinked local_listens
            { master_track_id: 42, provider: 'YouTube', external_id: YT_ID_2 },
          ],
          include_reported: true,
        }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.match(res.headers.get('vary') || '', /Authorization/i);

      const body = await res.json();
      assert.equal(typeof body.local_as_of, 'string');
      assert.equal(body.counts.length, 3);

      const [primary, dynamicAlt, combinedWithUncataloged] = body.counts;
      assert.equal(primary.key, 'mt:42');
      assert.equal(primary.master_track_id, 42);
      assert.equal(primary.local_listens, 9);
      assert.deepEqual(primary.reported_counts.map((c) => [c.provider, c.external_id, c.value]), [
        ['Spotify', SP_ID_1, '12000'],
      ]);

      assert.equal(dynamicAlt.key, `YouTube:${YT_ID_1}`);
      assert.equal(dynamicAlt.master_track_id, null);
      assert.equal(dynamicAlt.provider, 'YouTube');
      assert.equal(dynamicAlt.external_id, YT_ID_1);
      assert.equal(dynamicAlt.local_listens, 3);
      assert.deepEqual(dynamicAlt.reported_counts.map((c) => [c.provider, c.external_id, c.value]), [
        ['YouTube', YT_ID_1, '808080'],
      ]);
      assert.equal(dynamicAlt.reported_status[0].provider, 'YouTube');
      assert.equal(dynamicAlt.reported_status[0].external_id, YT_ID_1);
      assert.equal(dynamicAlt.reported_status[0].status, 'fresh');

      assert.equal(combinedWithUncataloged.key, 'mt:42');
      assert.equal(combinedWithUncataloged.local_listens, 9);
      assert.deepEqual(combinedWithUncataloged.reported_counts.map((c) => c.external_id), [SP_ID_1]);
    }));
  } finally {
    youtubeAdapter.isSearchConfigured = origYtConf;
    youtubeAdapter.fetchVideoViewCounts = origYtFetch;
    spotifyPlayCountAdapter.isConfigured = origSpConf;
    spotifyPlayCountAdapter.fetchTrackPlayCounts = origSpFetch;
    resetPlayStatsCache();
    db.setPool(null);
  }
});

// ---------------------------------------------------------------------------
// AREA 3: Listening summary overlap rollup & NULL listened_ms coverage
// ---------------------------------------------------------------------------

test('Phase 24 Area 3: summary() handles multi-provider overlap, 0 rows, 1 provider, and NULL listened_ms accurately', async () => {
  const cases = [
    {
      name: 'multi-provider overlap (same master_track_id played across Spotify + YouTube)',
      rows: [
        { provider: 'Spotify', plays: '4', distinct_songs: '3', listened_ms: '240000', plays_with_known_time: '2' },
        { provider: 'YouTube', plays: '2', distinct_songs: '2', listened_ms: '180000', plays_with_known_time: '2' },
        { provider: null, plays: '6', distinct_songs: '4', listened_ms: '420000', plays_with_known_time: '4' },
      ],
      assertResult(res) {
        const providerDistinctSum = res.providers.reduce((sum, p) => sum + p.distinct_songs, 0);
        assert.equal(providerDistinctSum, 5);
        assert.equal(res.total.distinct_songs, 4);
        assert.ok(res.total.distinct_songs < providerDistinctSum, 'total.distinct_songs reflects canonical deduplication across providers');
        assert.equal(res.total.plays, 6);
        assert.equal(res.total.plays_with_known_time, 4);
        assert.equal(res.providers[0].plays_with_known_time, 2);
      },
    },
    {
      name: '0 rows',
      rows: [],
      assertResult(res) {
        assert.deepEqual(res.total, { plays: 0, distinct_songs: 0, listened_ms: 0, plays_with_known_time: 0 });
        assert.deepEqual(res.providers, []);
      },
    },
    {
      name: '1 provider with all NULL listened_ms (spotify_recent)',
      rows: [
        { provider: 'Spotify', plays: 3, distinct_songs: 3, listened_ms: 0, plays_with_known_time: 0 },
        { provider: null, plays: 3, distinct_songs: 3, listened_ms: 0, plays_with_known_time: 0 },
      ],
      assertResult(res) {
        assert.equal(res.providers.length, 1);
        assert.equal(res.total.distinct_songs, res.providers[0].distinct_songs);
        assert.equal(res.total.listened_ms, 0);
        assert.equal(res.total.plays_with_known_time, 0);
        assert.equal(res.total.plays, 3);
      },
    },
  ];

  for (const tc of cases) {
    const sqlSeen = [];
    db.setPool({
      execute: async (sql, params = []) => {
        const q = normalizeSql(sql);
        sqlSeen.push(q);
        if (q.startsWith('SELECT LOWER(h.occurrence_id) AS source_key')) return [[], []];
        if (q.startsWith('SELECT l.provider, COUNT(*) AS plays')) return [tc.rows, []];
        if (q.startsWith('SELECT ca.connection_id, ca.granted_scopes')) return [[], []];
        return [[], []];
      },
      getConnection: async () => ({
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
        execute: async () => [[], []],
      }),
    });

    try {
      const res = await listening.summary(USER_A);
      tc.assertResult(res);
      const summaryQuery = sqlSeen.find((q) => q.startsWith('SELECT l.provider, COUNT(*) AS plays'));
      assert.match(summaryQuery, /COUNT\(DISTINCT CONVERT\(CASE WHEN l\.master_track_id IS NOT NULL/);
      assert.match(summaryQuery, /GROUP BY l\.provider WITH ROLLUP/);
      assert.match(summaryQuery, /COALESCE\(SUM\(l\.listened_ms\), 0\) AS listened_ms/);
      assert.match(summaryQuery, /COUNT\(l\.listened_ms\) AS plays_with_known_time/);
    } finally {
      db.setPool(null);
    }
  }
});

// ---------------------------------------------------------------------------
// AREA 4: Known "0" vs null across adapters, playStatsService, history & durations
// ---------------------------------------------------------------------------

test('Phase 24 Area 4: known "0" counts stay "0" across YouTube/SoundCloud/playStatsService and listened_ms null vs 0 is preserved', async () => {
  const origFetch = global.fetch;
  resetPlayStatsCache();

  try {
    await withEnv({ YOUTUBE_API_KEY: 'mock-yt-key' }, async () => {
      // YouTube fetchVideoViewCounts preserves "0" views
      global.fetch = async () => new Response(JSON.stringify({
        items: [
          { id: YT_ID_1, statistics: { viewCount: '0' } },
          { id: YT_ID_2, statistics: {} },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      const ytMap = await youtubeAdapter.fetchVideoViewCounts([YT_ID_1, YT_ID_2]);
      assert.equal(ytMap.get(YT_ID_1).value, '0');
      assert.equal(ytMap.has(YT_ID_2), false);
      assert.equal(ytMap.meta.missingIds.has(YT_ID_2), true);

      // SoundCloud fetchTrackPlayCounts preserves numeric 0 playback_count as "0"
      global.fetch = async () => new Response(JSON.stringify({
        id: Number(SC_ID_1),
        playback_count: 0,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      const scMap = await soundcloudAdapter.fetchTrackPlayCounts([SC_ID_1], { accessToken: 'mock-sc' });
      assert.equal(scMap.get(SC_ID_1).value, '0');
    });

    // playStatsService preserves local_listens: 0 and reported_counts value: "0"
    const origYtConf = youtubeAdapter.isSearchConfigured;
    const origYtFetch = youtubeAdapter.fetchVideoViewCounts;
    youtubeAdapter.isSearchConfigured = () => true;
    youtubeAdapter.fetchVideoViewCounts = async () => new Map([
      [YT_ID_1, { provider: 'YouTube', external_id: YT_ID_1, kind: 'views', value: 0, as_of: '2027-01-01T00:00:00.000Z' }],
    ]);
    db.setPool({ execute: async () => [[], []] });
    try {
      const countsRes = await getTrackPlayCounts({
        tracks: [{ provider: 'YouTube', external_id: YT_ID_1 }],
        includeReported: true,
      });
      assert.equal(countsRes.counts[0].local_listens, 0);
      assert.equal(countsRes.counts[0].reported_counts[0].value, '0');
    } finally {
      youtubeAdapter.isSearchConfigured = origYtConf;
      youtubeAdapter.fetchVideoViewCounts = origYtFetch;
      resetPlayStatsCache();
      db.setPool(null);
    }

    // listeningHistoryService.list() preserves listened_ms: null vs listened_ms: 0 distinctly
    db.setPool({
      execute: async (sql) => {
        const q = normalizeSql(sql);
        if (q.startsWith('SELECT CAST(l.listen_id AS CHAR) AS id, l.provider')) {
          return [[
            {
              id: '101', provider: 'Spotify', track_key: 'mt:1', master_track_id: 1,
              external_id: SP_ID_1, title: 'Null Time Song', artists: '["Artist A"]',
              played_at: '2026-01-15T12:00:00.000000Z', listened_ms: null, provenance: 'spotify_recent', playable: 1,
            },
            {
              id: '100', provider: 'YouTube', track_key: 'mt:2', master_track_id: 2,
              external_id: YT_ID_1, title: 'Zero Time Song', artists: '["Artist B"]',
              played_at: '2026-01-15T11:00:00.000000Z', listened_ms: 0, provenance: 'app', playable: 1,
            },
          ], []];
        }
        return [[], []];
      },
      getConnection: async () => ({
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
        execute: async () => [[], []],
      }),
    });
    try {
      const listRes = await listening.list(USER_A, {});
      assert.equal(listRes.tracks[0].listened_ms, null);
      assert.equal(listRes.tracks[1].listened_ms, 0);
    } finally {
      db.setPool(null);
    }
  } finally {
    global.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// AREA 5: Auth/session token hardening & Cache-Control / Vary headers
// ---------------------------------------------------------------------------

test('Phase 24 Area 5: verifyToken rejects exp:0 and non-objects; requireAuth/optionalAuth reject purpose tokens; private endpoints emit Cache-Control + Vary: Authorization', async () => {
  // 1. Token verification edge cases
  const expZeroToken = signRawJwt({ user_id: USER_A, exp: 0 });
  assert.equal(verifyToken(expZeroToken), null, 'exp: 0 must be rejected as expired');

  const nonObjectToken = signRawJwt('not-an-object');
  assert.equal(verifyToken(nonObjectToken), null, 'non-object JWT payload must be rejected');

  const oauthStateToken = signToken({
    purpose: 'oauth_state',
    user_id: USER_A,
    platform: 'Spotify',
    action: 'import',
    nonce: 'abc123',
  }, 600);
  const mediaTicket = signToken({
    purpose: 'media_stream',
    upload_id: 1,
    user_id: USER_A,
    auth_version: 0,
  }, 60);

  // verifyToken itself still succeeds for dedicated OAuth callback / media ticket handlers
  assert.equal(verifyToken(oauthStateToken).purpose, 'oauth_state');
  assert.equal(verifyToken(mediaTicket).purpose, 'media_stream');

  // 2. requireAuth & optionalAuth MUST reject purpose tokens as session credentials
  setMockPoolWithActiveUsers(db, {
    execute: async (sql) => {
      const q = normalizeSql(sql);
      if (q.startsWith('SELECT user_id, username, email, avatar_storage_key')) {
        return [[{ user_id: USER_A, username: 'alice', email: 'alice@example.test', avatar_storage_key: null }], []];
      }
      if (q.startsWith('SELECT connection_id, platform_name')) return [[], []];
      if (q.startsWith('SELECT l.provider, COUNT(*) AS plays')) return [[], []];
      if (q.startsWith('SELECT ca.connection_id, ca.granted_scopes')) return [[], []];
      if (q.startsWith('INSERT IGNORE INTO User_Milestone_State')) return [{ affectedRows: 1 }, []];
      if (q.startsWith('SELECT CAST(next_sequence AS CHAR)')) return [[{ next_sequence: '1' }], []];
      if (q.startsWith('WITH viewer AS')) return [[{}], []];
      return [[], []];
    },
    getConnection: async () => ({
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
      execute: async (sql) => {
        const q = normalizeSql(sql);
        if (q.startsWith('INSERT IGNORE INTO User_Milestone_State')) return [{ affectedRows: 1 }, []];
        if (q.startsWith('SELECT CAST(next_sequence AS CHAR)')) return [[{ next_sequence: '1' }], []];
        if (q.startsWith('WITH viewer AS')) return [[{}], []];
        return [[], []];
      },
    }),
  });

  try {
    await withEnv({ RATE_LIMIT_MAX: '0' }, () => withServer(async (baseUrl) => {
      for (const scopedToken of [oauthStateToken, mediaTicket]) {
        const denied = await fetch(`${baseUrl}/api/users/me/profile`, {
          headers: { Authorization: `Bearer ${scopedToken}` },
        });
        assert.equal(denied.status, 401, 'purpose-scoped token must never authenticate session routes');
        assert.equal(denied.headers.get('cache-control'), 'private, no-store');
        assert.match(denied.headers.get('vary') || '', /Authorization/i);
      }

      // optionalAuth also ignores purpose tokens (treats as anonymous: no context_grant)
      const optRes = await fetch(`${baseUrl}/api/charts?region=US&timeframe=current`, {
        headers: { Authorization: `Bearer ${oauthStateToken}` },
      });
      assert.equal(optRes.status, 200);
      assert.match(optRes.headers.get('vary') || '', /Authorization/i);
      const optBody = await optRes.json();
      assert.ok(optBody.panels.every((p) => p.items.every((i) => i.context_grant === undefined)));

      // Private user-scoped endpoints emit Cache-Control: private, no-store + Vary: Authorization
      const privateEndpoints = [
        '/api/users/me/profile',
        '/api/auth/connections/me',
        '/api/history/summary',
        '/api/milestones',
      ];
      for (const endpoint of privateEndpoints) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          headers: authHeader(USER_A),
        });
        assert.equal(res.status, 200, `${endpoint} should return 200`);
        assert.equal(res.headers.get('cache-control'), 'private, no-store', `${endpoint} must set private, no-store`);
        assert.match(res.headers.get('vary') || '', /Authorization/i, `${endpoint} must set Vary: Authorization`);
      }

      // Profile DTO shape preserved
      const profileRes = await fetch(`${baseUrl}/api/users/me/profile`, { headers: authHeader(USER_A) });
      assert.deepEqual(await profileRes.json(), {
        profile: {
          user_id: USER_A,
          username: 'alice',
          email: 'alice@example.test',
          avatar_url: null,
        },
      });
    }));
  } finally {
    db.setPool(null);
  }
});

// ---------------------------------------------------------------------------
// AREA 6: Chart published rank / position / rankDelta safety
// ---------------------------------------------------------------------------

test('Phase 24 Area 6: chartService and adapters preserve unknown rank as null, never emit NaN deltas, and preserve published provider rankDelta', async () => {
  const originalSpawn = childProcess.spawn;
  const origYtConf = youtubeAdapter.isSearchConfigured;
  const origYtFetch = youtubeAdapter.fetchMusicChart;
  const origFetch = global.fetch;

  let spItems = [
    // Missing rank & position -> must stay null (NEVER fabricated as 1)
    {
      rank: null,
      position: null,
      external_id: SP_ID_1,
      title: 'Unranked Song',
      artists: ['Artist A'],
      duration_ms: 180000,
      playable: true,
      play_count: '0',
    },
    // Explicit published rank + published rankDelta -> must NOT be overwritten
    {
      rank: 4,
      position: 4,
      rankDelta: 7,
      external_id: SP_ID_2,
      title: 'Published Delta Song',
      artists: ['Artist B'],
      duration_ms: 200000,
      playable: true,
      play_count: '500',
    },
  ];

  childProcess.spawn = () => fakeChild({
    ok: true,
    chart_key: 'top-50-usa',
    title: 'Top 50 - USA',
    source_url: 'https://open.spotify.com/playlist/37i9dQZEVXbLRQDuF5jeBp',
    as_of: '2027-01-01T00:00:00Z',
    items: spItems,
    rate_limited: false,
  });

  delete require.cache[spotifyChartsAdapterPath];
  delete require.cache[chartServicePath];
  const chartService = require(chartServicePath);

  let ytRefreshCount = 0;
  youtubeAdapter.isSearchConfigured = () => true;
  youtubeAdapter.fetchMusicChart = async () => {
    ytRefreshCount += 1;
    if (ytRefreshCount === 1) {
      return {
        title: 'YouTube Music — Most Popular (US)',
        sourceUrl: 'https://charts.youtube.com/',
        asOf: '2027-01-01T00:00:00Z',
        items: [
          { rank: null, track: { _kind: 'live', provider: 'YouTube', external_id: YT_ID_1, title: 'No Rank YT', artists: ['Ch'], duration_ms: 120000, playable: true } },
          { rank: 5, track: { _kind: 'live', provider: 'YouTube', external_id: YT_ID_2, title: 'Ranked YT', artists: ['Ch2'], duration_ms: 120000, playable: true } },
        ],
      };
    }
    return {
      title: 'YouTube Music — Most Popular (US)',
      sourceUrl: 'https://charts.youtube.com/',
      asOf: '2027-01-01T00:15:00Z',
      items: [
        { rank: 2, track: { _kind: 'live', provider: 'YouTube', external_id: YT_ID_1, title: 'No Rank YT', artists: ['Ch'], duration_ms: 120000, playable: true } },
        { rank: 2, rankDelta: Number.NaN, track: { _kind: 'live', provider: 'YouTube', external_id: YT_ID_2, title: 'Ranked YT', artists: ['Ch2'], duration_ms: 120000, playable: true } },
      ].map((item) => ytRefreshCount === 3 ? { ...item, rank: null } : item),
    };
  };

  db.setPool({ execute: async () => [[], []] });

  const realNow = Date.now;
  let fakeNow = Date.parse('2027-01-01T00:00:00Z');
  Date.now = () => fakeNow;

  try {
    await withEnv({
      SPOTIFY_CHARTS_ENABLED: 'true',
      SPOTIFY_SCRAPER_PYTHON: 'mock-python',
      YOUTUBE_API_KEY: 'mock-yt-key',
    }, async () => {
      // Check youtubeAdapter.fetchMusicChart directly for published slot position & "0" viewCount
      global.fetch = async () => new Response(JSON.stringify({
        items: [
          { id: YT_ID_1, snippet: { title: 'Slot 1', channelTitle: 'Ch1' }, contentDetails: { duration: 'PT3M' }, status: { embeddable: true, privacyStatus: 'public' }, statistics: { viewCount: '0' } },
          null,
          { id: YT_ID_2, snippet: { title: 'Slot 3', channelTitle: 'Ch3' }, contentDetails: { duration: 'PT2M' }, status: { embeddable: true, privacyStatus: 'public' }, statistics: { viewCount: '42' } },
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      const ytDirect = await origYtFetch('US', { limit: 10 });
      assert.equal(ytDirect.items.length, 2);
      assert.equal(ytDirect.items[0].rank, 1);
      assert.equal(ytDirect.items[0].counts.views, '0');
      assert.equal(ytDirect.items[1].rank, 3, 'published slot index must not shift when an earlier slot is null');

      // First chart snapshot
      const first = await chartService.getCharts({ region: 'US', timeframe: 'current' });
      const sp1 = first.body.panels.find((p) => p.provider === 'Spotify');
      const yt1 = first.body.panels.find((p) => p.provider === 'YouTube');

      assert.equal(sp1.items[0].rank, null, 'missing Spotify rank must stay null, never fabricated');
      assert.equal(sp1.items[0].counts.streams, '0', 'known zero Spotify chart streams stays "0"');
      assert.equal(sp1.items[0].rankDelta, undefined);
      assert.equal(sp1.items[1].rank, 4);
      assert.equal(sp1.items[1].position, 4);
      assert.equal(sp1.items[1].rankDelta, 7, 'published provider rankDelta preserved');

      assert.equal(yt1.items[0].rank, null);
      assert.equal(yt1.items[0].rankDelta, undefined);

      // Advance past FRESH_TTL_MS (10m) and refresh
      fakeNow += 11 * 60 * 1000;
      spItems = [
        {
          rank: 3,
          position: 3,
          external_id: SP_ID_1,
          title: 'Unranked Song',
          artists: ['Artist A'],
          duration_ms: 180000,
          playable: true,
        },
        {
          rank: 2,
          position: 2,
          rankDelta: 9,
          external_id: SP_ID_2,
          title: 'Published Delta Song',
          artists: ['Artist B'],
          duration_ms: 200000,
          playable: true,
        },
      ];

      const second = await chartService.getCharts({ region: 'US', timeframe: 'current' });
      const sp2 = second.body.panels.find((p) => p.provider === 'Spotify');
      const yt2 = second.body.panels.find((p) => p.provider === 'YouTube');

      // Prior rank was null -> must NOT fabricate a delta (no 0 - 3 = -3, no NaN)
      assert.equal(sp2.items[0].rank, 3);
      assert.equal(sp2.items[0].rankDelta, undefined);
      // Published provider rankDelta (9) must NOT be overwritten by snapshot diff (4 - 2 = 2)
      assert.equal(sp2.items[1].rankDelta, 9);

      // YT_ID_1 had null prior rank -> must NOT fabricate delta
      assert.equal(yt2.items[0].rankDelta, undefined);
      // YT_ID_2 had valid prior rank 5 -> current rank 2 (invalid NaN input ignored) -> exact delta 3
      assert.equal(yt2.items[1].rankDelta, 3);

      fakeNow += 11 * 60 * 1000;
      const third = await chartService.getCharts({ region: 'US', timeframe: 'current' });
      assert.ok(third.body.panels.find((p) => p.provider === 'YouTube').items.every((item) => item.rank == null));

      fakeNow += 11 * 60 * 1000;
      const fourth = await chartService.getCharts({ region: 'US', timeframe: 'current' });
      assert.equal(fourth.body.panels.find((p) => p.provider === 'YouTube').items[1].rankDelta, undefined,
        'a successful unranked snapshot breaks the rank comparison chain');
    });
  } finally {
    Date.now = realNow;
    global.fetch = origFetch;
    childProcess.spawn = originalSpawn;
    youtubeAdapter.isSearchConfigured = origYtConf;
    youtubeAdapter.fetchMusicChart = origYtFetch;
    delete require.cache[spotifyChartsAdapterPath];
    delete require.cache[chartServicePath];
    db.setPool(null);
  }
});

// ---------------------------------------------------------------------------
// AREA 7: Server XP tiers strictly anchored at 1 / 2 / 4 / 6 / 8 / 11 / 14
// ---------------------------------------------------------------------------

test('Phase 24 Area 7: milestoneService XP tiers and level math match exact boundaries 1/2/4/6/8/11/14', async () => {
  assert.deepEqual(milestones.STUDIO_TITLES, [
    { minLevel: 1, title: 'Signal Listener' },
    { minLevel: 2, title: 'Tape Op' },
    { minLevel: 4, title: 'Patchbay Engineer' },
    { minLevel: 6, title: 'Broadcast Selector' },
    { minLevel: 8, title: 'Console Director' },
    { minLevel: 11, title: 'Mastering Archivist' },
    { minLevel: 14, title: 'Chief Signal Architect' },
  ]);

  const expectedByLevel = [
    [0, 'Signal Listener', 'Tape Op', 2],
    [-3, 'Signal Listener', 'Tape Op', 2],
    [1, 'Signal Listener', 'Tape Op', 2],
    [2, 'Tape Op', 'Patchbay Engineer', 4],
    [3, 'Tape Op', 'Patchbay Engineer', 4],
    [4, 'Patchbay Engineer', 'Broadcast Selector', 6],
    [5, 'Patchbay Engineer', 'Broadcast Selector', 6],
    [6, 'Broadcast Selector', 'Console Director', 8],
    [7, 'Broadcast Selector', 'Console Director', 8],
    [8, 'Console Director', 'Mastering Archivist', 11],
    [10, 'Console Director', 'Mastering Archivist', 11],
    [11, 'Mastering Archivist', 'Chief Signal Architect', 14],
    [13, 'Mastering Archivist', 'Chief Signal Architect', 14],
    [14, 'Chief Signal Architect', null, null],
    [15, 'Chief Signal Architect', null, null],
    [18, 'Chief Signal Architect', null, null],
  ];

  for (const [lvl, expectedTitle, expectedNext, expectedNextLvl] of expectedByLevel) {
    assert.deepEqual(
      milestones.getStudioTitleInfo(lvl),
      {
        studio_title: expectedTitle,
        next_studio_title: expectedNext,
        next_studio_title_level: expectedNextLvl,
      },
      `boundary level ${lvl} tier mismatch`
    );
  }

  // Verify getMilestones DTO at exact XP boundary (1350 XP -> level 14, 50/100 XP, Chief Signal Architect)
  const fakeAwards = [
    {
      key: 'first_steps', sequence: '1', family: 'first_steps', display_name: 'First steps',
      goal_snapshot: 1, progress_snapshot: 1, reward_snapshot: 'Signal Tuner badge', xp_snapshot: 1350,
      unlocked_at: '2027-01-01T00:00:00.000000Z',
    },
  ];
  const conn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute: async (sql) => {
      const q = normalizeSql(sql);
      if (q.startsWith('INSERT IGNORE INTO User_Milestone_State')) return [{ affectedRows: 1 }, []];
      if (q.startsWith('SELECT CAST(next_sequence AS CHAR)')) return [[{ next_sequence: '2' }], []];
      if (q.startsWith('WITH viewer AS')) return [[{}], []];
      if (q.startsWith('SELECT milestone_key AS `key`')) return [fakeAwards, []];
      return [[], []];
    },
  };
  db.setPool({ execute: conn.execute, getConnection: async () => conn });
  try {
    const dto = await milestones.getMilestones(USER_A, 50);
    assert.deepEqual(dto.level, {
      number: 14,
      xp: 50,
      total_xp: 1350,
      next_level_xp: 50,
      level_xp_span: 100,
      level_start_xp: 1300,
      next_level_total_xp: 1400,
      progress_percent: 50,
      title: 'Chief Signal Architect',
      studio_title: 'Chief Signal Architect',
      next_studio_title: null,
      next_studio_title_level: null,
    });
    assert.equal(dto.summary.studio_title, 'Chief Signal Architect');
    assert.equal(dto.summary.total_xp, 1350);
  } finally {
    db.setPool(null);
  }
});
