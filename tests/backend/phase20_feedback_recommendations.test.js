const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const { clampLimit, getRecommendations } = require('../../src/backend/services/recommendationService');

const UUID = '11111111-2222-4333-8444-555555555555';
const SPOTIFY_ID = 'AbCdEfGhIjKlMnOpQrStUv';

function makePool(handler) {
  return {
    execute: async (sql, params = []) => [
      await handler(String(sql).replace(/\s+/g, ' ').trim(), params),
      [],
    ],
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

function makeFeedbackPool({ tracks = [], sources = [], history = [], existing = [], duplicateInsert = false } = {}) {
  const inserted = [];
  const sqlLog = [];
  let nextId = 100;
  const execute = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    sqlLog.push(q);
    if (q.startsWith('SELECT mt.master_track_id, mt.status, mt.is_demo')) {
      return [tracks.filter((t) => t.master_track_id === Number(params[0])), []];
    }
    if (q.startsWith('SELECT external_track_id FROM Platform_Sources')) {
      return [sources.filter((s) => s.master_track_id === Number(params[0]) && s.platform === params[1]), []];
    }
    if (q.startsWith('SELECT 1 FROM Listening_History')) {
      return [history.filter((h) => h.user_id === Number(params[0]) && h.occurrence_id === params[1]), []];
    }
    if (q.startsWith('SELECT feedback_id, occurrence_id')) {
      return [existing.filter((f) => f.user_id === Number(params[0]) && f.occurrence_id === params[1]), []];
    }
    if (q.startsWith('INSERT INTO Playback_Feedback')) {
      if (duplicateInsert) {
        const err = new Error('Duplicate entry');
        err.code = 'ER_DUP_ENTRY';
        throw err;
      }
      const row = {
        feedback_id: nextId++,
        user_id: params[0],
        occurrence_id: params[1],
        outcome: params[2],
        source_used: params[3],
        master_track_id: params[4],
        external_id: params[5],
      };
      inserted.push(row);
      existing.push(row);
      return [{ insertId: row.feedback_id }, []];
    }
    return [[], []];
  };
  return { pool: { execute }, inserted, sqlLog, existing };
}

function validFeedback(overrides = {}) {
  return {
    occurrence_id: UUID,
    outcome: 'completed',
    source_used: 'Spotify',
    master_track_id: 10,
    external_id: SPOTIFY_ID,
    measured_seconds: 180,
    duration_seconds: 200,
    ...overrides,
  };
}

function candidateRow({ id, title, artist, artistId, genreId = 1, genreName = 'Pop', plays = 100, platforms = 'Spotify' }) {
  return {
    master_track_id: id,
    title,
    duration_seconds: 200,
    isrc_code: null,
    total_plays: plays,
    genre_id: genreId,
    genre_name: genreName,
    album_title: 'Mock Album',
    cover_art_url: 'https://cdn.example.test/cover.jpg',
    artwork_url: 'https://cdn.example.test/art.jpg',
    primary_artist_name: artist,
    artists: artist,
    artist_ids: String(artistId),
    available_platforms: platforms,
    available_sources: platforms.split(',').length,
  };
}

function makeRecommendationPool({ signals = {}, candidates = [], meta = [], failSignals = false } = {}) {
  const sqlLog = [];
  const execute = async (sql) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    sqlLog.push(q);
    if (failSignals && (
      q.includes('FROM Listening_History lh')
      || q.includes('FROM Playback_Feedback pf')
      || q.includes('FROM User_Liked_Tracks')
    )) {
      throw new Error('synthetic partial DB failure');
    }
    if (q.includes('FROM Listening_History lh')) return [signals.historyRows || [], []];
    if (q.includes('FROM Playback_Feedback pf')) return [signals.feedbackRows || [], []];
    if (q.includes('FROM User_Liked_Tracks')) return [signals.likedRows || [], []];
    if (q.includes('FROM User_Saved_Tracks')) return [signals.savedRows || [], []];
    if (q.includes('FROM Playlists p')) return [signals.playlistRows || [], []];
    if (q.includes('FROM User_Artist_Interests')) return [signals.artistInterestRows || [], []];
    if (q.includes('AS artist_pairs')) return [meta, []];
    if (q.includes('SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.total_plays')) {
      return [candidates, []];
    }
    return [[], []];
  };
  return { pool: { execute }, sqlLog };
}

function artistOf(item) {
  return item.track.artists;
}

test('Phase 20: feedback endpoint requires auth and validates occurrence, outcome, source, and numeric bounds', async () => {
  const { pool } = makeFeedbackPool({
    tracks: [{ master_track_id: 10, status: 'Active', is_demo: 0, local_upload_owner_id: null }],
    sources: [{ master_track_id: 10, platform: 'Spotify', external_track_id: SPOTIFY_ID }],
  });
  setMockPoolWithActiveUsers(db, pool);
  const token = signToken({ user_id: 7, auth_version: 0 });
  const badCases = [
    validFeedback({ occurrence_id: 'not-a-uuid' }),
    validFeedback({ outcome: 'liked' }),
    validFeedback({ source_used: 'Unknown' }),
    validFeedback({ measured_seconds: null }),
    validFeedback({ measured_seconds: -1 }),
    validFeedback({ duration_seconds: 90000 }),
    validFeedback({ master_track_id: 'abc' }),
    validFeedback({ source_used: 'Local_Upload', master_track_id: null }),
  ];

  try {
    await withServer(async (baseUrl) => {
      const unauth = await fetch(`${baseUrl}/api/history/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.1' },
        body: JSON.stringify(validFeedback()),
      });
      assert.equal(unauth.status, 401);

      for (let i = 0; i < badCases.length; i += 1) {
        const res = await fetch(`${baseUrl}/api/history/feedback`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
            'X-Forwarded-For': `198.51.100.${10 + i}`,
          },
          body: JSON.stringify(badCases[i]),
        });
        assert.equal(res.status, 400, `case ${i} must be rejected`);
      }
    });
  } finally {
    db.setPool(null);
  }
});

test('Phase 20: feedback insert is idempotent, conflict-safe, duplicate-race-safe, and private-upload scoped', async () => {
  const fixture = makeFeedbackPool({
    tracks: [
      { master_track_id: 10, status: 'Active', is_demo: 0, local_upload_owner_id: null },
      { master_track_id: 50, status: 'Active', is_demo: 0, local_upload_owner_id: 7 },
    ],
    sources: [
      { master_track_id: 10, platform: 'Spotify', external_track_id: SPOTIFY_ID },
      { master_track_id: 10, platform: 'Local_Upload', external_track_id: null },
    ],
  });
  setMockPoolWithActiveUsers(db, fixture.pool);
  const tokenOwner = signToken({ user_id: 7, auth_version: 0 });
  const tokenOther = signToken({ user_id: 8, auth_version: 0 });

  try {
    await withServer(async (baseUrl) => {
      const post = (body, authToken, ip) => fetch(`${baseUrl}/api/history/feedback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${authToken}`,
          'X-Forwarded-For': ip,
        },
        body: JSON.stringify(body),
      });

      const created = await post(validFeedback(), tokenOwner, '198.51.101.1');
      assert.equal(created.status, 201);
      assert.equal((await created.json()).deduplicated, false);
      assert.equal(fixture.inserted.length, 1);

      const replay = await post(validFeedback(), tokenOwner, '198.51.101.2');
      assert.equal(replay.status, 200);
      assert.equal((await replay.json()).deduplicated, true);
      assert.equal(fixture.inserted.length, 1);

      const conflict = await post(validFeedback({ outcome: 'skipped' }), tokenOwner, '198.51.101.3');
      assert.equal(conflict.status, 409);
      assert.equal((await conflict.json()).code, 'FEEDBACK_CONFLICT');

      const hiddenPrivate = await post(
        validFeedback({ occurrence_id: '22222222-2222-4333-8444-555555555555', source_used: 'Local_Upload', master_track_id: 50, external_id: null }),
        tokenOther,
        '198.51.101.4'
      );
      assert.equal(hiddenPrivate.status, 404);

      const ownPrivate = await post(
        validFeedback({ occurrence_id: '22222222-2222-4333-8444-555555555555', source_used: 'Local_Upload', master_track_id: 50, external_id: null }),
        tokenOwner,
        '198.51.101.5'
      );
      assert.equal(ownPrivate.status, 201);

      const mismatch = await post(
        validFeedback({ occurrence_id: '33333333-2222-4333-8444-555555555555', external_id: 'ZZZZZZZZZZZZZZZZZZZZZZ' }),
        tokenOwner,
        '198.51.101.6'
      );
      assert.equal(mismatch.status, 404);

      const liveWithHistory = makeFeedbackPool({
        history: [{ user_id: 7, occurrence_id: '44444444-2222-4333-8444-555555555555', source_used: 'Spotify', external_id: SPOTIFY_ID }],
      });
      setMockPoolWithActiveUsers(db, liveWithHistory.pool);
      const liveRes = await post(
        validFeedback({ occurrence_id: '44444444-2222-4333-8444-555555555555', master_track_id: null }),
        tokenOwner,
        '198.51.101.7'
      );
      assert.equal(liveRes.status, 201);
      assert.equal(liveWithHistory.inserted.length, 1);

      const liveUnverified = await post(
        validFeedback({ occurrence_id: '55555555-2222-4333-8444-555555555555', master_track_id: null }),
        tokenOwner,
        '198.51.101.8'
      );
      assert.equal(liveUnverified.status, 404);
    });
  } finally {
    db.setPool(null);
  }
});

test('Phase 20: feedback deduplication also handles concurrent ER_DUP_ENTRY and per-IP rate limiting', async () => {
  const duplicate = makeFeedbackPool({
    tracks: [{ master_track_id: 10, status: 'Active', is_demo: 0, local_upload_owner_id: null }],
    sources: [{ master_track_id: 10, platform: 'Spotify', external_track_id: SPOTIFY_ID }],
    existing: [{
      feedback_id: 77,
      user_id: 7,
      occurrence_id: UUID,
      outcome: 'completed',
      source_used: 'Spotify',
      master_track_id: 10,
      external_id: SPOTIFY_ID,
    }],
    duplicateInsert: true,
  });
  setMockPoolWithActiveUsers(db, duplicate.pool);
  const token = signToken({ user_id: 7, auth_version: 0 });

  try {
    await withEnv({ RATE_LIMIT_MAX: '2' }, () => withServer(async (baseUrl) => {
      const post = (body, ip) => fetch(`${baseUrl}/api/history/feedback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
          'X-Forwarded-For': ip,
        },
        body: JSON.stringify(body),
      });

      const replay = await post(validFeedback(), '198.51.102.9');
      assert.equal(replay.status, 200);
      assert.equal((await replay.json()).deduplicated, true);

      const conflict = await post(validFeedback({ outcome: 'skipped' }), '198.51.102.9');
      assert.equal(conflict.status, 409);

      const limited = await post(validFeedback(), '198.51.102.9');
      assert.equal(limited.status, 429);
    }));
  } finally {
    db.setPool(null);
  }
});

test('Phase 20: cold-start recommendations are diverse, playable, and exclude private uploads', async () => {
  assert.equal(clampLimit(0), 12);
  assert.equal(clampLimit(999), 24);
  assert.equal(clampLimit('3.9'), 3);

  const candidates = [
    candidateRow({ id: 1, title: 'Hit A1', artist: 'Alpha', artistId: 11, plays: 900 }),
    candidateRow({ id: 2, title: 'Hit A2', artist: 'Alpha', artistId: 11, plays: 800 }),
    candidateRow({ id: 3, title: 'Hit A3', artist: 'Alpha', artistId: 11, plays: 700 }),
    candidateRow({ id: 4, title: 'Hit B1', artist: 'Beta', artistId: 22, plays: 600 }),
    candidateRow({ id: 5, title: 'Hit C1', artist: 'Gamma', artistId: 33, plays: 500 }),
  ];
  const { pool, sqlLog } = makeRecommendationPool({ candidates });
  db.setPool(pool);
  try {
    const result = await getRecommendations({ limit: 10 });
    assert.equal(result.mode, 'cold_start');
    assert.equal(result.shelves.length, 1);
    assert.equal(result.shelves[0].id, 'popular_catalog');
    assert.equal(result.autoQueue.length, 4, 'max two tracks per artist must be enforced');
    const alphaCount = result.autoQueue.filter((e) => artistOf(e) === 'Alpha').length;
    assert.ok(alphaCount <= 2);
    assert.deepEqual(result.autoQueue[0].reasons, [{ kind: 'catalog_popular', label: 'Popular in OmniStream catalog' }]);
    const privacySql = sqlLog.find((q) => q.includes('FROM Master_Tracks mt'));
    assert.match(privacySql, /mt\.status = 'Active'/);
    assert.match(privacySql, /mt\.is_demo = FALSE/);
    assert.match(privacySql, /Local_Uploads/);
  } finally {
    db.setPool(null);
  }
});

test('Phase 20: personalized recommendations use completions and skips and space adjacent artists in autoQueue', async () => {
  const now = new Date().toISOString();
  const candidates = [
    candidateRow({ id: 10, title: 'Favorite Artist Song', artist: 'Sun', artistId: 1, plays: 100 }),
    candidateRow({ id: 11, title: 'Skipped Song', artist: 'Rain', artistId: 2, plays: 1000 }),
    candidateRow({ id: 12, title: 'Completed Artist Song', artist: 'Sun', artistId: 1, plays: 50 }),
    candidateRow({ id: 13, title: 'Other Song', artist: 'Moon', artistId: 3, plays: 40 }),
    candidateRow({ id: 14, title: 'Followed Song', artist: 'Star', artistId: 4, plays: 30 }),
  ];
  const { pool } = makeRecommendationPool({
    signals: {
      likedRows: [{ master_track_id: 10, liked_at: now }],
      feedbackRows: [
        { master_track_id: 12, outcome: 'completed', source_used: 'Spotify', measured_seconds: 200, duration_seconds: 200, created_at: now },
        { master_track_id: 11, outcome: 'skipped', source_used: 'Spotify', measured_seconds: 6, duration_seconds: 200, created_at: now },
      ],
      artistInterestRows: [{ artist_id: 4, name: 'Star' }],
    },
    meta: [
      { master_track_id: 10, genre_id: 1, genre_name: 'Pop', artist_pairs: '1::Sun' },
      { master_track_id: 11, genre_id: 2, genre_name: 'Rock', artist_pairs: '2::Rain' },
      { master_track_id: 12, genre_id: 1, genre_name: 'Pop', artist_pairs: '1::Sun' },
    ],
    candidates,
  });
  db.setPool(pool);
  try {
    const result = await getRecommendations({ userId: 7, limit: 6 });
    assert.equal(result.mode, 'personalized');
    assert.ok(result.shelves.map((s) => s.id).includes('for_you'));
    assert.ok(result.shelves.map((s) => s.id).includes('artist_picks'));
    const autoQueueArtists = result.autoQueue.map(artistOf);
    assert.ok(result.autoQueue[0].is_discovery, 'unheard tracks lead the automatic queue');
    const firstFamiliar = result.autoQueue.findIndex((entry) => !entry.is_discovery);
    assert.ok(firstFamiliar < 0 || result.autoQueue.slice(firstFamiliar).every((entry) => !entry.is_discovery));
    assert.equal(result.autoQueue.some((e) => e.track.master_track_id === 11), false, 'heavily skipped track must be excluded when alternatives exist');
    for (let i = 1; i < autoQueueArtists.length; i += 1) {
      assert.notEqual(autoQueueArtists[i], autoQueueArtists[i - 1], 'adjacent auto-queue artists must be spaced');
    }
    const allReasons = result.autoQueue.flatMap((e) => e.reasons.map((r) => r.kind));
    assert.ok(allReasons.includes('followed_artist') || allReasons.includes('completed_recently') || allReasons.includes('liked_library'));
  } finally {
    db.setPool(null);
  }
});

test('recommendation shelves keep unheard discovery separate from artist picks and explicit library items', async () => {
  const { pool } = makeRecommendationPool({
    signals: { likedRows: [{ master_track_id: 1, liked_at: new Date().toISOString() }] },
    meta: [{
      master_track_id: 1,
      genre_id: 1,
      genre_name: 'Pop',
      artist_pairs: '1::Sun',
    }],
    candidates: [
      candidateRow({ id: 1, title: 'Liked Seed', artist: 'Sun', artistId: 1, plays: 90 }),
      candidateRow({ id: 2, title: 'Unheard from Sun', artist: 'Sun', artistId: 1, plays: 80 }),
      candidateRow({ id: 3, title: 'Unheard from Moon', artist: 'Moon', artistId: 2, plays: 70 }),
    ],
  });
  db.setPool(pool);
  try {
    const result = await withEnv({
      SPOTIFY_CLIENT_ID: '',
      SPOTIFY_CLIENT_SECRET: '',
      SPOTIFY_REDIRECT_URI: '',
      YOUTUBE_API_KEY: '',
    }, () => getRecommendations({ userId: 7, limit: 6 }));
    const byId = Object.fromEntries(result.shelves.map((shelf) => [
      shelf.id,
      shelf.items.map((entry) => entry.track.master_track_id),
    ]));
    assert.deepEqual(byId.for_you, [3], 'discovery favors unheard tracks outside known artists');
    assert.deepEqual(byId.artist_picks, [2], 'artist picks include unheard tracks from known artists');
    assert.deepEqual(byId.from_library_and_blends, [1], 'played/liked library members stay in their own shelf');
    const flattened = Object.values(byId).flat();
    assert.equal(new Set(flattened).size, flattened.length, 'the same track never appears in multiple shelves');
  } finally {
    db.setPool(null);
  }
});

test('autoQueue falls back to safe catalog candidates when personalized shelves have no eligible items', async () => {
  const now = new Date().toISOString();
  const { pool } = makeRecommendationPool({
    signals: {
      historyRows: [{
        master_track_id: 10,
        source_used: 'Spotify',
        external_id: SPOTIFY_ID,
        duration_listened_seconds: 200,
        played_at: now,
      }],
    },
    meta: [{
      master_track_id: 10,
      genre_id: 1,
      genre_name: 'Pop',
      artist_pairs: '10::Known',
    }],
    candidates: [
      candidateRow({ id: 10, title: 'Already Heard', artist: 'Known', artistId: 10, plays: 90 }),
    ],
  });
  db.setPool(pool);
  try {
    const result = await withEnv({
      SPOTIFY_CLIENT_ID: '',
      SPOTIFY_CLIENT_SECRET: '',
      SPOTIFY_REDIRECT_URI: '',
      YOUTUBE_API_KEY: '',
    }, () => getRecommendations({ userId: 7, limit: 6 }));
    assert.ok(result.shelves.every((shelf) => shelf.items.length === 0));
    assert.deepEqual(result.autoQueue.map((entry) => entry.track.master_track_id), [10]);
  } finally {
    db.setPool(null);
  }
});

test('Phase 20: partial signal DB failure silently falls back to cold_start and HTTP sets private no-store', async () => {
  const { pool } = makeRecommendationPool({
    failSignals: true,
    candidates: [candidateRow({ id: 1, title: 'Popular', artist: 'Alpha', artistId: 11, plays: 500 })],
  });
  setMockPoolWithActiveUsers(db, pool);
  const token = signToken({ user_id: 7, auth_version: 0 });
  try {
    const direct = await getRecommendations({ userId: 7 });
    assert.equal(direct.mode, 'cold_start', 'partial signal failure currently degrades silently');

    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/recommendations`, {
        headers: { Authorization: `Bearer ${token}`, 'X-Forwarded-For': '198.51.103.1' },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'private, no-store');
      assert.equal((await res.json()).mode, 'cold_start');
    });
  } finally {
    db.setPool(null);
  }
});

test('Phase 20: dedicated feedback rate limit caps at 60 even when RATE_LIMIT_MAX is raised', async () => {
  const historySource = fs.readFileSync(path.join(__dirname, '../../src/backend/routes/history.js'), 'utf8');
  const start = historySource.indexOf('function createFeedbackRateLimiter');
  const end = historySource.indexOf('const feedbackRateLimiter =', start);
  assert.ok(start >= 0 && end > start);
  const createFeedbackRateLimiter = new Function('process', `${historySource.slice(start, end)}\nreturn createFeedbackRateLimiter;`)(process);

  const runRequests = (middleware, count, ip) => {
    const headers = {};
    let nextCount = 0;
    let blocked = null;
    for (let i = 0; i < count; i += 1) {
      const req = { ip, socket: { remoteAddress: ip } };
      const res = {
        setHeader: (key, value) => { headers[key] = value; },
        status(code) { this.statusCode = code; return this; },
        json(body) { blocked = { status: this.statusCode, body }; return this; },
      };
      middleware(req, res, () => { nextCount += 1; });
    }
    return { nextCount, blocked, headers };
  };

  await withEnv({ RATE_LIMIT_MAX: '5000' }, () => {
    const middleware = createFeedbackRateLimiter({ windowMs: 60_000, max: 60 });
    const { nextCount, blocked, headers } = runRequests(middleware, 61, '198.51.100.77');
    assert.equal(nextCount, 60, 'dedicated 60/min feedback cap must not be raised by RATE_LIMIT_MAX');
    assert.equal(headers['X-RateLimit-Limit'], '60');
    assert.equal(blocked?.status, 429);
    assert.ok(Number(blocked.body.retry_after_seconds) >= 1);
  });

  await withEnv({ RATE_LIMIT_MAX: '5' }, () => {
    const middleware = createFeedbackRateLimiter({ windowMs: 60_000, max: 60 });
    const { nextCount, blocked, headers } = runRequests(middleware, 6, '198.51.100.78');
    assert.equal(nextCount, 5, 'RATE_LIMIT_MAX may still lower the feedback cap');
    assert.equal(headers['X-RateLimit-Limit'], '5');
    assert.equal(blocked?.status, 429);
  });
});
