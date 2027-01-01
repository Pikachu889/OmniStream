const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.AUTH_SECRET = process.env.AUTH_SECRET || 'phase27-tests-only-secret';

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const { ADAPTERS } = require('../../src/backend/providers');
const { ProviderError } = require('../../src/backend/providers/baseAdapter');
const {
  validateHomeRefreshRequest,
  validateSuggestionsRequest,
  VALID_ORIGINS,
  VALID_RELATIONS,
} = require('../../src/backend/services/suggestionHelpers');
const {
  resetSimilarityDiscoveryState,
  getYoutubeDailyCap,
  discoverSimilarForArtist,
  discoverSimilarForTrack,
} = require('../../src/backend/services/similarityDiscovery');
const {
  getRecommendations,
  refreshHomeRecommendations,
  getContextualSuggestions,
} = require('../../src/backend/services/recommendationService');
const { verifyContextGrant } = require('../../src/backend/services/milestoneEvidenceService');

const USER_A = 7;
const USER_B = 8;

function normalizeSql(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function authHeader(userId = USER_A) {
  return {
    Authorization: `Bearer ${signToken({ user_id: userId, role: 'Listener', auth_version: 0 })}`,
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

function withMockedAdapters(overrides, fn) {
  const saved = [];
  for (const [provider, methods] of Object.entries(overrides)) {
    const adapter = ADAPTERS[provider];
    for (const [method, impl] of Object.entries(methods)) {
      saved.push([adapter, method, adapter[method]]);
      adapter[method] = impl;
    }
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [adapter, method, orig] of saved) {
      adapter[method] = orig;
    }
  });
}

function candidateRow({
  id,
  title,
  artist,
  artistId,
  genreId = 1,
  genreName = 'Synthwave',
  plays = 100,
  duration = 210,
  isrc = null,
  platforms = 'Spotify',
  sourcePairs = null,
}) {
  const firstPlatform = platforms.split(',')[0].trim();
  const pair = sourcePairs !== null
    ? sourcePairs
    : `${firstPlatform}::ext_${id}`;
  return {
    master_track_id: id,
    title,
    duration_seconds: duration,
    isrc_code: isrc,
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
    platform_source_pairs: pair,
  };
}

function liveItem({
  provider = 'Spotify',
  external_id,
  title,
  artists,
  duration_ms = 215_000,
  isrc = null,
  genre_name = null,
  playable = true,
}) {
  return {
    provider,
    external_id,
    title,
    artists: Array.isArray(artists) ? artists : [artists],
    duration_ms,
    isrc,
    genre_name,
    artwork_url: 'https://cdn.example.test/live.jpg',
    canonical_url: `https://example.test/${provider.toLowerCase()}/${external_id}`,
    embed_url: `https://embed.example.test/${external_id}`,
    playable,
  };
}

function makePool({
  signals = {},
  meta = [],
  candidates = [],
  olderHistory = [],
  olderListens = [],
  seedRows = [],
  localUploads = [],
  excludeEnrichRows = [],
  coOccurrencePlaylist = [],
  coOccurrenceLiked = [],
  failFatalDb = false,
} = {}) {
  const sqlLog = [];
  const execute = async (sql, params = []) => {
    const q = normalizeSql(sql);
    sqlLog.push({ q, params });

    if (failFatalDb && q.includes('SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.total_plays')) {
      throw new Error('ECONNREFUSED: primary database unreachable');
    }
    if (q.startsWith('SELECT owner_id FROM Local_Uploads WHERE master_track_id = ?')) {
      return [localUploads.filter((r) => Number(r.master_track_id) === Number(params[0])), []];
    }
    if (q.includes('mt.status, mt.is_demo, mt.genre_id, g.genre_name') && q.includes('WHERE mt.master_track_id = ?')) {
      return [seedRows.filter((r) => Number(r.master_track_id) === Number(params[0])), []];
    }
    if (q.includes('FROM Listening_History lh_old')) return [olderHistory, []];
    if (q.includes('FROM User_Listens ul_old')) return [olderListens, []];
    if (q.includes('FROM User_Liked_Tracks ult_old')) return [[], []];
    if (q.includes('FROM User_Saved_Tracks ust_old')) return [[], []];
    if (q.includes('FROM Playlist_Tracks pt1 INNER JOIN Playlists p')) return [coOccurrencePlaylist, []];
    if (q.includes('FROM User_Liked_Tracks ult1 INNER JOIN User_Liked_Tracks ult2')) return [coOccurrenceLiked, []];
    if (q.includes('WHERE mt.master_track_id IN') && q.includes('AS platform_source_pairs') && !q.includes('total_plays') && !q.includes('AS artist_pairs')) {
      return [excludeEnrichRows.filter((r) => params.map(Number).includes(Number(r.master_track_id))), []];
    }
    if (q.includes('FROM Listening_History lh')) return [signals.historyRows || [], []];
    if (q.includes('FROM User_Listens l')) return [signals.canonicalListenRows || [], []];
    if (q.includes('FROM Playback_Feedback pf')) return [signals.feedbackRows || [], []];
    if (q.includes('FROM User_Liked_Tracks')) return [signals.likedRows || [], []];
    if (q.includes('FROM User_Saved_Tracks')) return [signals.savedRows || [], []];
    if (q.includes('FROM Playlists p') && q.includes('Playlist_Tracks pt')) return [signals.playlistRows || [], []];
    if (q.includes('FROM User_Artist_Interests')) return [signals.artistInterestRows || [], []];
    if (q.includes('AS artist_pairs') && q.includes('WHERE mt.master_track_id IN')) return [meta, []];
    if (q.includes('SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.total_plays')) {
      return [candidates, []];
    }
    return [[], []];
  };
  return { pool: { execute }, sqlLog };
}

function unconfiguredAdapters() {
  return {
    Spotify: { isConfigured: () => false },
    SoundCloud: { isConfigured: () => false },
    YouTube: { isSearchConfigured: () => false },
  };
}

// ---------------------------------------------------------------------------
// 1. Validation & Preserved GET /api/recommendations Contract
// ---------------------------------------------------------------------------

test('Phase 27: request validators enforce POST /refresh and additive POST /suggestions fields', () => {
  const okRefresh = validateHomeRefreshRequest({
    limit: 50,
    rotation: 3,
    page: 7,
    exclude: [{ master_track_id: 10, provider: 'Spotify', external_id: 'sp_1' }],
  });
  assert.equal(okRefresh.limit, 24);
  assert.equal(okRefresh.rotation, 3);
  assert.equal(okRefresh.page, 7);
  assert.equal(okRefresh.exclude.length, 1);

  const defaultRefresh = validateHomeRefreshRequest({});
  assert.deepEqual(defaultRefresh, { limit: 12, rotation: 0, page: 0, exclude: [] });

  const badRefreshBodies = [
    null,
    [],
    { limit: 0 },
    { limit: true },
    { rotation: -1 },
    { rotation: 10000 },
    { page: -1 },
    { page: 51 },
    { page: 1.5 },
    { page: '0' }, // wait: Number('0') is integer 0, let's check non-numeric/boolean/null
    { page: null },
    { page: false },
    { exclude: 'bad' },
    { exclude: Array.from({ length: 101 }, (_, i) => ({ master_track_id: i + 1 })) },
  ].filter((b) => b?.page !== '0');

  for (let i = 0; i < badRefreshBodies.length; i += 1) {
    assert.throws(
      () => validateHomeRefreshRequest(badRefreshBodies[i]),
      (err) => err.statusCode === 400,
      `bad refresh body #${i} must reject with 400`
    );
  }

  // Suggestions additive forceRefresh + page validation
  const okSuggest = validateSuggestionsRequest({
    surface: 'artist',
    forceRefresh: true,
    page: 2,
    seed: { artist_name: 'M83' },
  });
  assert.equal(okSuggest.forceRefresh, true);
  assert.equal(okSuggest.page, 2);

  const badSuggestBodies = [
    { surface: 'home', forceRefresh: 'true' },
    { surface: 'home', forceRefresh: 1 },
    { surface: 'home', forceRefresh: null },
    { surface: 'home', page: -1 },
    { surface: 'home', page: 51 },
    { surface: 'home', page: 2.2 },
    { surface: 'home', page: true },
    { surface: 'home', page: null },
  ];
  for (let i = 0; i < badSuggestBodies.length; i += 1) {
    assert.throws(
      () => validateSuggestionsRequest(badSuggestBodies[i]),
      (err) => err.statusCode === 400,
      `bad suggestions body #${i} must reject with 400`
    );
  }
});

test('Phase 27: GET /api/recommendations preserves exact shape and attaches XP context_grant post-cache without mutation or anonymous leak', async () => {
  resetSimilarityDiscoveryState();
  const candidates = [
    candidateRow({ id: 1, title: 'Sunset Drive', artist: 'FM-84', artistId: 1, plays: 500 }),
    candidateRow({ id: 2, title: 'Nightcall', artist: 'Kavinsky', artistId: 2, plays: 450 }),
  ];
  const { pool } = makePool({ candidates });
  setMockPoolWithActiveUsers(db, pool);

  try {
    await withMockedAdapters(unconfiguredAdapters(), () =>
      withEnv({ RATE_LIMIT_MAX: '0' }, () => withServer(async (baseUrl) => {
        const resAuth = await fetch(`${baseUrl}/api/recommendations`, {
          headers: { ...authHeader(USER_A), 'X-Forwarded-For': '198.51.27.1' },
        });
        assert.equal(resAuth.status, 200);
        assert.equal(resAuth.headers.get('cache-control'), 'private, no-store');
        assert.match(resAuth.headers.get('vary') || '', /Authorization/i);
        const bodyAuth = await resAuth.json();
        assert.deepEqual(Object.keys(bodyAuth).sort(), ['autoQueue', 'mode', 'shelves', 'source_status']);
        assert.equal(typeof bodyAuth.shelves[0].items[0].context_grant, 'string');
        assert.ok(
          verifyContextGrant(bodyAuth.shelves[0].items[0].context_grant, {
            userId: USER_A,
            masterTrackId: bodyAuth.shelves[0].items[0].track.master_track_id,
          })
        );

        // Second call for USER_B gets USER_B's own grant, not USER_A's
        const resUserB = await fetch(`${baseUrl}/api/recommendations`, {
          headers: { ...authHeader(USER_B), 'X-Forwarded-For': '198.51.27.2' },
        });
        const bodyUserB = await resUserB.json();
        assert.ok(
          verifyContextGrant(bodyUserB.shelves[0].items[0].context_grant, {
            userId: USER_B,
            masterTrackId: bodyUserB.shelves[0].items[0].track.master_track_id,
          })
        );
        assert.notEqual(
          bodyUserB.shelves[0].items[0].context_grant,
          bodyAuth.shelves[0].items[0].context_grant
        );

        // Anonymous call gets NO context_grant
        const resAnon = await fetch(`${baseUrl}/api/recommendations`, {
          headers: { 'X-Forwarded-For': '198.51.27.3' },
        });
        const bodyAnon = await resAnon.json();
        assert.ok(bodyAnon.shelves[0].items.every((i) => i.context_grant === undefined));
        assert.ok(bodyAnon.autoQueue.every((i) => i.context_grant === undefined));

        // Direct service call confirms cached objects were never mutated with context_grant
        const cachedDirect = await getRecommendations({ userId: USER_A });
        assert.ok(cachedDirect.shelves[0].items.every((i) => i.context_grant === undefined));
      }))
    );
  } finally {
    db.setPool(null);
  }
});

// ---------------------------------------------------------------------------
// 2. POST /api/recommendations/refresh (Home Explicit Refresh)
// ---------------------------------------------------------------------------

test('Phase 27: POST /api/recommendations/refresh enforces headers, 400 validation, dedicated 30/min rate limit, and post-cache context_grant', async () => {
  resetSimilarityDiscoveryState();
  const candidates = [
    candidateRow({ id: 10, title: 'Neon Pulse', artist: 'Timecop1983', artistId: 10, plays: 300 }),
    candidateRow({ id: 11, title: 'Ocean Drive', artist: 'Duke Dumont', artistId: 11, plays: 280 }),
  ];
  const { pool } = makePool({ candidates });
  setMockPoolWithActiveUsers(db, pool);

  try {
    await withMockedAdapters(unconfiguredAdapters(), async () => {
      await withEnv({ RATE_LIMIT_MAX: '0' }, () => withServer(async (baseUrl) => {
        // 400 validation preserves private no-store + Vary: Authorization
        const badRes = await fetch(`${baseUrl}/api/recommendations/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.27.10' },
          body: JSON.stringify({ page: 99 }),
        });
        assert.equal(badRes.status, 400);
        assert.equal(badRes.headers.get('cache-control'), 'private, no-store');
        assert.match(badRes.headers.get('vary') || '', /Authorization/i);

        // Authenticated refresh returns full contract + verified context_grant
        const authRes = await fetch(`${baseUrl}/api/recommendations/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeader(USER_A), 'X-Forwarded-For': '198.51.27.11' },
          body: JSON.stringify({ limit: 6, rotation: 0, page: 0 }),
        });
        assert.equal(authRes.status, 200);
        assert.equal(authRes.headers.get('cache-control'), 'private, no-store');
        assert.match(authRes.headers.get('vary') || '', /Authorization/i);
        const body = await authRes.json();
        assert.equal(body.refresh.requested, true);
        assert.equal(body.refresh.status, 'updated');
        assert.equal(typeof body.generated_at, 'string');
        assert.ok(body.shelves[0].items.length > 0);
        for (const item of [...body.shelves[0].items, ...body.autoQueue]) {
          assert.ok(VALID_ORIGINS.has(item.origin), `unexpected origin ${item.origin}`);
          assert.ok(VALID_RELATIONS.has(item.relation), `unexpected relation ${item.relation}`);
          assert.equal(typeof item.is_familiar_fallback, 'boolean');
          assert.equal(typeof item.context_grant, 'string');
          assert.ok(
            verifyContextGrant(item.context_grant, {
              userId: USER_A,
              masterTrackId: item.track.master_track_id,
            })
          );
        }

        // Anonymous refresh has NO context_grant
        const anonRes = await fetch(`${baseUrl}/api/recommendations/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.27.12' },
          body: JSON.stringify({ limit: 6 }),
        });
        assert.equal(anonRes.status, 200);
        const anonBody = await anonRes.json();
        assert.ok(anonBody.shelves[0].items.every((i) => i.context_grant === undefined));
        assert.ok(anonBody.autoQueue.every((i) => i.context_grant === undefined));
      }));

      // Dedicated 30/min rate limiter cannot be raised by RATE_LIMIT_MAX=5000
      await withEnv({ RATE_LIMIT_MAX: '5000' }, () => withServer(async (baseUrl) => {
        const post = () => fetch(`${baseUrl}/api/recommendations/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.27.50' },
          body: JSON.stringify({ limit: 4 }),
        });
        for (let i = 0; i < 30; i += 1) {
          const r = await post();
          assert.equal(r.status, 200, `refresh request ${i + 1} must succeed`);
        }
        const limited = await post();
        assert.equal(limited.status, 429);
        assert.equal(limited.headers.get('x-ratelimit-limit'), '30');
        assert.ok(Number(limited.headers.get('retry-after')) >= 1);
        assert.equal(limited.headers.get('cache-control'), 'private, no-store');
        assert.match(limited.headers.get('vary') || '', /Authorization/i);
      }));

      // Lowered RATE_LIMIT_MAX=2 still lowers refresh cap
      await withEnv({ RATE_LIMIT_MAX: '2' }, () => withServer(async (baseUrl) => {
        const post = () => fetch(`${baseUrl}/api/recommendations/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.27.51' },
          body: JSON.stringify({ limit: 4 }),
        });
        assert.equal((await post()).status, 200);
        assert.equal((await post()).status, 200);
        assert.equal((await post()).status, 429);
      }));
    });
  } finally {
    db.setPool(null);
  }
});

test('Phase 27: Home refresh skips caches, advances provider pages, enforces per-viewer ring (not shared for anon), and excludes older history (>90d) aliases', async () => {
  resetSimilarityDiscoveryState();
  const now = new Date().toISOString();
  const candidates = [
    candidateRow({ id: 1, title: 'Liked Anchor', artist: 'M83', artistId: 1, genreId: 1, genreName: 'Synthwave', plays: 900 }),
    candidateRow({ id: 2, title: 'Local Gem 1', artist: 'Chromatics', artistId: 2, genreId: 1, genreName: 'Synthwave', plays: 400, sourcePairs: 'Spotify::sp_local_2' }),
    candidateRow({ id: 3, title: 'Local Gem 2', artist: 'Gunship', artistId: 3, genreId: 1, genreName: 'Synthwave', plays: 350, sourcePairs: 'Spotify::sp_local_3' }),
  ];

  const { pool } = makePool({
    signals: { likedRows: [{ master_track_id: 1, liked_at: now }] },
    meta: [{ master_track_id: 1, title: 'Liked Anchor', duration_seconds: 210, genre_id: 1, genre_name: 'Synthwave', artist_pairs: '1::M83' }],
    candidates,
    olderHistory: [
      {
        master_track_id: 900,
        provider: 'Spotify',
        external_id: 'sp_heard_long_ago',
        title: 'Ancient Synth Anthem',
        duration_seconds: 220,
        isrc_code: 'USOLD9900900',
        artists: 'Old Hero',
        platform_source_pairs: 'Spotify::sp_heard_long_ago',
      },
    ],
    excludeEnrichRows: [
      {
        master_track_id: 2,
        title: 'Local Gem 1',
        duration_seconds: 210,
        isrc_code: null,
        artists: 'Chromatics',
        platform_source_pairs: 'Spotify::sp_local_2',
      },
    ],
  });
  db.setPool(pool);

  const spCalls = [];
  const scCalls = [];
  await withMockedAdapters({
    Spotify: {
      isConfigured: () => true,
      searchTracksPage: async (q, lim, opts) => {
        spCalls.push({ q, lim, offset: opts?.offset || 0 });
        if ((opts?.offset || 0) === 0) {
          return {
            items: [
              // Cross-provider alias of track heard >90d ago MUST be excluded from novel shelves
              liveItem({ provider: 'Spotify', external_id: 'sp_alias_old', title: 'Ancient Synth Anthem (Remastered)', artists: ['Old Hero'], duration_ms: 222_000 }),
              liveItem({ provider: 'Spotify', external_id: 'sp_p0_1', title: 'Midnight Highway', artists: ['Timecop1983'] }),
              liveItem({ provider: 'Spotify', external_id: 'sp_p0_2', title: 'Starlight Run', artists: ['The Midnight'] }),
            ],
            nextCursor: '10',
          };
        }
        return {
          items: [
            liveItem({ provider: 'Spotify', external_id: 'sp_p1_1', title: 'Electric Dreams', artists: ['Lazerhawk'] }),
            liveItem({ provider: 'Spotify', external_id: 'sp_p1_2', title: 'Turbo Sunset', artists: ['Carpenter Brut'] }),
          ],
          nextCursor: '20',
        };
      },
    },
    SoundCloud: {
      isConfigured: () => true,
      searchTracksPage: async (q, lim, opts) => {
        scCalls.push({ q, lim, opts });
        assert.equal(opts?.officialOnly, true, 'SoundCloud discovery MUST strictly pass officialOnly: true');
        return { items: [], nextCursor: null };
      },
    },
    YouTube: { isSearchConfigured: () => false },
  }, async () => {
    try {
      // Refresh page 0 for authenticated USER_A (explicitly excluding master_track_id: 2)
      const r0 = await refreshHomeRecommendations({
        userId: USER_A,
        body: { limit: 6, page: 0, exclude: [{ master_track_id: 2 }] },
      });
      assert.equal(r0.refresh.status, 'updated');
      assert.equal(r0.refresh.page, 0);
      assert.equal(r0.refresh.next_page, 1);
      assert.equal(spCalls.length, 1);
      assert.equal(spCalls[0].offset, 0);
      assert.equal(scCalls.length, 1);

      const forYou0 = r0.shelves.find((s) => s.id === 'for_you').items;
      const titles0 = forYou0.map((i) => i.track.title);
      assert.equal(titles0.includes('Local Gem 1'), false, 'client exclude must be excluded before limit');
      assert.equal(titles0.includes('Ancient Synth Anthem (Remastered)'), false, 'alias of track heard >90d ago must be excluded from novel shelf');
      assert.ok(titles0.includes('Midnight Highway'));
      assert.ok(titles0.includes('Starlight Run'));

      // Refresh page 1 for USER_A WITHOUT passing exclude — per-viewer recent served batch ring excludes page 0 items!
      const r1 = await refreshHomeRecommendations({
        userId: USER_A,
        body: { limit: 6, page: 1 },
      });
      assert.equal(r1.refresh.status, 'updated');
      assert.equal(r1.refresh.page, 1);
      assert.equal(spCalls.length, 2);
      assert.equal(spCalls[1].offset, 10, 'page 1 must fetch next provider offset');

      const forYou1 = r1.shelves.find((s) => s.id === 'for_you').items;
      const titles1 = forYou1.map((i) => i.track.title);
      assert.equal(titles1.includes('Midnight Highway'), false, 'per-viewer ring must exclude previously served page 0 track');
      assert.equal(titles1.includes('Starlight Run'), false, 'per-viewer ring must exclude previously served page 0 track');
      assert.ok(titles1.includes('Electric Dreams'));
      assert.ok(titles1.includes('Turbo Sunset'));

      // Anonymous visitors must NEVER share a global served ring
      const anon1 = await refreshHomeRecommendations({ userId: null, body: { limit: 4, page: 0 } });
      const anon2 = await refreshHomeRecommendations({ userId: null, body: { limit: 4, page: 0 } });
      assert.deepEqual(
        anon2.shelves[0].items.map((i) => i.track.title),
        anon1.shelves[0].items.map((i) => i.track.title),
        'anonymous refresh must not share or write a global anonymous served ring'
      );

      // Anonymous exclusion relies solely on client exclude
      const firstTitle = anon1.shelves[0].items[0].track.title;
      const firstTrack = anon1.shelves[0].items[0].track;
      const anonExcluded = await refreshHomeRecommendations({
        userId: null,
        body: {
          limit: 4,
          page: 0,
          exclude: [
            firstTrack.master_track_id
              ? { master_track_id: firstTrack.master_track_id }
              : { provider: firstTrack.provider, external_id: firstTrack.external_id },
          ],
        },
      });
      assert.equal(
        anonExcluded.shelves[0].items.some((i) => i.track.title === firstTitle),
        false,
        'anonymous exclude must filter out excluded track'
      );
    } finally {
      db.setPool(null);
    }
  });
});

test('Phase 27: fatal DB failure propagates HTTP 500 on both POST /refresh and POST /suggestions (never disguised as exhausted)', async () => {
  resetSimilarityDiscoveryState();
  const { pool } = makePool({ failFatalDb: true });
  setMockPoolWithActiveUsers(db, pool);

  try {
    await withMockedAdapters(unconfiguredAdapters(), () =>
      withEnv({ RATE_LIMIT_MAX: '0' }, () => withServer(async (baseUrl) => {
        const resRefresh = await fetch(`${baseUrl}/api/recommendations/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.27.90' },
          body: JSON.stringify({ limit: 6 }),
        });
        assert.equal(resRefresh.status, 500);

        const resSuggest = await fetch(`${baseUrl}/api/recommendations/suggestions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.27.91' },
          body: JSON.stringify({ surface: 'home', forceRefresh: true }),
        });
        assert.equal(resSuggest.status, 500);
      }))
    );
  } finally {
    db.setPool(null);
  }
});

// ---------------------------------------------------------------------------
// 3. POST /suggestions forceRefresh: updated vs exhausted vs truthful error
// ---------------------------------------------------------------------------

test('Phase 27: POST /suggestions forceRefresh skips context cache, separates updated vs exhausted vs truthful provider error (429/quota)', async () => {
  resetSimilarityDiscoveryState();
  const now = new Date().toISOString();
  const candidates = [
    candidateRow({ id: 10, title: 'Already Heard', artist: 'M83', artistId: 1, genreId: 1, genreName: 'Synthwave', plays: 900 }),
  ];
  const { pool } = makePool({
    signals: { likedRows: [{ master_track_id: 10, liked_at: now }] },
    meta: [{ master_track_id: 10, title: 'Already Heard', duration_seconds: 210, genre_id: 1, genre_name: 'Synthwave', artist_pairs: '1::M83' }],
    candidates,
  });
  db.setPool(pool);

  let mode = 'page0';
  let spCalls = 0;

  await withMockedAdapters({
    Spotify: {
      isConfigured: () => true,
      searchTracksPage: async () => {
        spCalls += 1;
        if (mode === 'page0') {
          return {
            items: [
              liveItem({ provider: 'Spotify', external_id: 'sp_new_1', title: 'Neon Horizon', artists: ['Kavinsky'] }),
              liveItem({ provider: 'Spotify', external_id: 'sp_new_2', title: 'Cyber Dawn', artists: ['FM-84'] }),
            ],
            nextCursor: '10',
          };
        }
        if (mode === 'empty') {
          return { items: [], nextCursor: null };
        }
        throw new ProviderError(429, 'Spotify', 'RATE_LIMITED', 'Rate limited', 42);
      },
    },
    SoundCloud: { isConfigured: () => false },
    YouTube: { isSearchConfigured: () => false },
  }, async () => {
    try {
      // 1. forceRefresh page 0 -> updated
      const res0 = await getContextualSuggestions({
        userId: USER_A,
        body: {
          surface: 'artist',
          seed: { artist_name: 'M83', genre_name: 'Synthwave' },
          forceRefresh: true,
          page: 0,
          limit: 6,
        },
      });
      assert.equal(res0.refresh.requested, true);
      assert.equal(res0.refresh.status, 'updated');
      assert.equal(res0.refresh.new_count, 2);
      assert.equal(res0.refresh.next_page, 1);
      assert.equal(res0.result_mix.similar_artist_count, 2);
      assert.equal(res0.result_mix.external_count, 2);
      assert.equal(res0.result_mix.unseen_count, 2);
      assert.equal(spCalls, 1);

      // 2. forceRefresh page 1 returns genuinely empty -> exhausted (NOT error)
      mode = 'empty';
      const res1 = await getContextualSuggestions({
        userId: USER_A,
        body: {
          surface: 'artist',
          seed: { artist_name: 'M83', genre_name: 'Synthwave' },
          forceRefresh: true,
          page: 1,
          limit: 6,
        },
      });
      assert.equal(res1.refresh.status, 'exhausted');
      assert.equal(res1.refresh.new_count, 0);
      assert.equal(res1.refresh.next_page, null);
      assert.equal(res1.items.length, 0);
      assert.equal(spCalls, 2);

      // 3. forceRefresh on fresh seed hits 429 RATE_LIMITED -> truthful status === 'error' (NEVER 'exhausted'!)
      resetSimilarityDiscoveryState();
      mode = 'rate_limit';
      const resErr = await getContextualSuggestions({
        userId: USER_A,
        body: {
          surface: 'artist',
          seed: { artist_name: 'Com Truise', genre_name: 'Synthwave' },
          forceRefresh: true,
          page: 0,
          limit: 6,
        },
      });
      assert.equal(resErr.refresh.status, 'error', '429 failure MUST NOT be disguised as exhausted');
      assert.equal(resErr.refresh.new_count, 0);
      assert.equal(resErr.refresh.retry_after_seconds, 42);
      assert.equal(resErr.refresh.providers.Spotify.status, 'rate_limited');
      assert.equal(resErr.refresh.providers.Spotify.retry_after_seconds, 42);
    } finally {
      db.setPool(null);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. External Artist Similarity vs Same-Artist Separation & Official-Only SC
// ---------------------------------------------------------------------------

test('Phase 27: artist similarity separates similar_artist from same_artist, never requires restricted Spotify endpoints, and calls SoundCloud officialOnly', async () => {
  resetSimilarityDiscoveryState();
  const scOptionsSeen = [];

  await withMockedAdapters({
    Spotify: {
      isConfigured: () => true,
      searchTracksPage: async (query, limit, opts) => {
        assert.match(query, /genre:"Synthwave"/);
        return {
          items: [
            liveItem({ provider: 'Spotify', external_id: 'sp_same_1', title: 'Wait', artists: ['M83'] }),
            liveItem({ provider: 'Spotify', external_id: 'sp_sim_1', title: 'Nightcall', artists: ['Kavinsky'] }),
          ],
          nextCursor: '10',
        };
      },
    },
    SoundCloud: {
      isConfigured: () => true,
      searchTracksPage: async (query, limit, opts) => {
        scOptionsSeen.push(opts);
        return {
          items: [
            liveItem({ provider: 'SoundCloud', external_id: 'sc_sim_1', title: 'Running in the Night', artists: ['FM-84'] }),
          ],
          nextCursor: null,
        };
      },
    },
    YouTube: {
      isSearchConfigured: () => true,
      searchTracksPage: async () => ({
        items: [
          liveItem({ provider: 'YouTube', external_id: 'yt_sim_1', title: 'Days of Thunder', artists: ['The Midnight'] }),
        ],
        nextCursor: 'TOKEN_PAGE_2',
      }),
    },
  }, async () => {
    const result = await discoverSimilarForArtist(
      { artist_name: 'M83', genre_name: 'Synthwave' },
      { page: 0, limit: 10, userId: USER_A }
    );

    assert.equal(scOptionsSeen.length, 1);
    assert.equal(scOptionsSeen[0].officialOnly, true, 'SoundCloud MUST strictly use officialOnly: true');

    const sameArtistItems = result.items.filter((i) => i.relation === 'same_artist');
    const similarArtistItems = result.items.filter((i) => i.relation === 'similar_artist');

    assert.equal(sameArtistItems.length, 1);
    assert.equal(sameArtistItems[0].track.title, 'Wait');
    assert.equal(sameArtistItems[0].origin, 'external_artist_catalog');
    assert.match(sameArtistItems[0].reasons[0].label, /More from M83/i);

    assert.equal(similarArtistItems.length, 3);
    for (const sim of similarArtistItems) {
      assert.equal(sim.origin, 'external_similar');
      assert.notEqual(sim.track.primary_artist_name, 'M83', 'same artist must NEVER be labeled similar_artist');
      assert.match(sim.reasons[0].label, /Similar/i);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. External Track Similarity Filtering & Honest Reasons (No Fake Acoustic Claims)
// ---------------------------------------------------------------------------

test('Phase 27: track similarity filters aliases, covers, karaoke, tributes, slowed/sped-up, junk clips, and anomalous durations without fake acoustic claims', async () => {
  resetSimilarityDiscoveryState();
  const seenQueries = [];

  await withMockedAdapters({
    Spotify: {
      isConfigured: () => true,
      searchTracksPage: async (query) => {
        seenQueries.push(query);
        return {
          items: [
            // Exact seed alias (remaster) -> MUST drop
            liveItem({ provider: 'Spotify', external_id: 'sp_remaster', title: 'Midnight City (2011 Remaster)', artists: ['M83'], duration_ms: 244_000 }),
            // Unlabeled cover with identical title -> MUST drop
            liveItem({ provider: 'Spotify', external_id: 'sp_cover_plain', title: 'Midnight City', artists: ['Piano Tribute Players'], duration_ms: 240_000 }),
            // Karaoke -> MUST drop
            liveItem({ provider: 'Spotify', external_id: 'sp_karaoke', title: 'Sunset Glow (Karaoke Version)', artists: ['Star Makers'], duration_ms: 210_000 }),
            // Sped up / Nightcore -> MUST drop
            liveItem({ provider: 'Spotify', external_id: 'sp_sped', title: 'Neon Lights (Sped Up)', artists: ['Nightcore Crew'], duration_ms: 170_000 }),
            // Slowed + reverb -> MUST drop
            liveItem({ provider: 'Spotify', external_id: 'sp_slowed', title: 'Drift Away (Slowed + Reverb)', artists: ['Vapor Lab'], duration_ms: 260_000 }),
            // Anomalous short clip (<45s) -> MUST drop
            liveItem({ provider: 'Spotify', external_id: 'sp_short', title: 'Synth Intro Clip', artists: ['Kavinsky'], duration_ms: 22_000 }),
            // Anomalous long mix (>15min) -> MUST drop
            liveItem({ provider: 'Spotify', external_id: 'sp_long', title: 'Full 1 Hour Synth Mix', artists: ['MixMaster'], duration_ms: 3600_000 }),
            // Valid unseen similar track -> MUST keep
            liveItem({ provider: 'Spotify', external_id: 'sp_valid_1', title: 'Pacific Coast Highway', artists: ['Kavinsky'], duration_ms: 256_000 }),
          ],
          nextCursor: null,
        };
      },
    },
    SoundCloud: { isConfigured: () => false },
    YouTube: {
      isSearchConfigured: () => true,
      searchTracksPage: async (query) => {
        seenQueries.push(query);
        return {
          items: [
            // Junk non-music clip -> MUST drop
            liveItem({ provider: 'YouTube', external_id: 'yt_react', title: 'Vocal Coach Reaction to Midnight City', artists: ['React Channel'], duration_ms: 480_000 }),
            liveItem({ provider: 'YouTube', external_id: 'yt_lyric', title: 'Neon Dreams (Lyric Video)', artists: ['Fan Edits'], duration_ms: 210_000 }),
            // Valid unseen similar track -> MUST keep
            liveItem({ provider: 'YouTube', external_id: 'yt_valid_1', title: 'Sunset', artists: ['The Midnight'], duration_ms: 277_000 }),
          ],
          nextCursor: null,
        };
      },
    },
  }, async () => {
    const res = await discoverSimilarForTrack(
      {
        provider: 'Spotify',
        external_id: 'sp_seed_mc',
        title: 'Midnight City',
        artists: ['M83'],
        genre_name: 'Synthwave',
        duration_ms: 243_000,
      },
      { page: 0, limit: 10, userId: USER_A }
    );

    // Must expand via genre/metadata, NOT blindly echo exact seed title
    for (const q of seenQueries) {
      assert.equal(q.toLowerCase().includes('midnight city'), false, `query "${q}" must not blindly echo exact seed title`);
    }

    assert.deepEqual(
      res.items.map((i) => i.track.title).sort(),
      ['Pacific Coast Highway', 'Sunset']
    );
    for (const item of res.items) {
      assert.equal(item.origin, 'external_similar');
      assert.equal(item.relation, 'similar_track');
      // NEVER claim unsupported acoustic/BPM/key/energy similarity
      for (const reason of item.reasons) {
        assert.doesNotMatch(reason.label, /\b(?:bpm|tempo|key|energy|acousticness|valence|danceability)\b/i);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Private Upload Seed Fail-Closed Guard
// ---------------------------------------------------------------------------

test('Phase 27: private upload seed (Local_Upload or DB Local_Uploads row, even viewer own upload) makes ZERO external calls and leaks ZERO private text', async () => {
  resetSimilarityDiscoveryState();
  const externalCalls = [];
  const { pool } = makePool({
    localUploads: [{ master_track_id: 77, owner_id: USER_A }],
    seedRows: [
      {
        master_track_id: 77,
        title: 'TOP_SECRET_UNRELEASED_DEMO',
        duration_seconds: 195,
        isrc_code: null,
        status: 'Active',
        is_demo: 0,
        genre_id: 1,
        genre_name: 'Synthwave',
        local_upload_owner_id: USER_A,
        artist_pairs: '77::PRIVATE_ARTIST_NAME',
        platform_source_pairs: '',
      },
    ],
    candidates: [],
  });
  db.setPool(pool);

  await withMockedAdapters({
    Spotify: {
      isConfigured: () => true,
      searchTracksPage: async (q) => { externalCalls.push(['Spotify', q]); return { items: [] }; },
    },
    SoundCloud: {
      isConfigured: () => true,
      searchTracksPage: async (q) => { externalCalls.push(['SoundCloud', q]); return { items: [] }; },
    },
    YouTube: {
      isSearchConfigured: () => true,
      searchTracksPage: async (q) => { externalCalls.push(['YouTube', q]); return { items: [] }; },
    },
  }, async () => {
    try {
      // Case A: Explicit Local_Upload provider seed
      const directLocal = await discoverSimilarForTrack({
        provider: 'Local_Upload',
        external_id: 'upload-1',
        title: 'TOP_SECRET_UNRELEASED_DEMO',
        artists: ['PRIVATE_ARTIST_NAME'],
        genre_name: 'Synthwave',
      });
      assert.equal(externalCalls.length, 0);
      assert.equal(directLocal.providers.Spotify.status, 'skipped_private_seed');
      assert.equal(directLocal.providers.SoundCloud.status, 'skipped_private_seed');
      assert.equal(directLocal.providers.YouTube.status, 'skipped_private_seed');

      // Case B: DB Local_Uploads row owned by USER_A themselves via POST /suggestions forceRefresh
      const ownUploadSuggest = await getContextualSuggestions({
        userId: USER_A,
        body: {
          surface: 'track',
          seed: { master_track_id: 77 },
          forceRefresh: true,
        },
      });
      assert.equal(externalCalls.length, 0, 'even owner own private upload must NEVER trigger external calls');
      assert.equal(ownUploadSuggest.refresh.providers.Spotify.status, 'skipped_private_seed');
      assert.equal(ownUploadSuggest.refresh.providers.SoundCloud.status, 'skipped_private_seed');
      assert.equal(ownUploadSuggest.refresh.providers.YouTube.status, 'skipped_private_seed');

      // Case C: Direct discoverSimilarForTrack with master_track_id present in Local_Uploads
      const directDbCheck = await discoverSimilarForTrack({
        master_track_id: 77,
        title: 'TOP_SECRET_UNRELEASED_DEMO',
        artists: ['PRIVATE_ARTIST_NAME'],
      });
      assert.equal(externalCalls.length, 0);
      assert.equal(directDbCheck.providers.Spotify.status, 'skipped_private_seed');
    } finally {
      db.setPool(null);
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Singleflight, Quotas, Cooldowns, Stale Pool, & Zero Search Fanout
// ---------------------------------------------------------------------------

test('Phase 27: singleflight coalesces concurrent identical public discovery calls and consumes only one budget slot', async () => {
  resetSimilarityDiscoveryState();
  let ytCalls = 0;
  let releaseFetch = null;

  await withEnv({ YOUTUBE_DISCOVERY_DAILY_CAP: '1', YOUTUBE_DISCOVERY_USER_CAP: '10', YOUTUBE_DISCOVERY_SEED_CAP: '10' }, () =>
    withMockedAdapters({
      Spotify: { isConfigured: () => false },
      SoundCloud: { isConfigured: () => false },
      YouTube: {
        isSearchConfigured: () => true,
        searchTracksPage: async () => {
          ytCalls += 1;
          await new Promise((resolve) => { releaseFetch = resolve; });
          return {
            items: [liveItem({ provider: 'YouTube', external_id: 'yt_sf_1', title: 'Singleflight Track', artists: ['Kavinsky'] })],
            nextCursor: null,
          };
        },
      },
    }, async () => {
      const p1 = discoverSimilarForArtist({ artist_name: 'M83', genre_name: 'Synthwave' }, { page: 0, userId: USER_A });
      const p2 = discoverSimilarForArtist({ artist_name: 'M83', genre_name: 'Synthwave' }, { page: 0, userId: USER_B });

      // Wait a microtask for flight to register
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(ytCalls, 1, 'concurrent identical queries must coalesce into 1 upstream call');
      releaseFetch();

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.items.length, 1);
      assert.equal(r2.items.length, 1);
      assert.equal(r1.providers.YouTube.status, 'ok');

      // Daily cap of 1 is now exhausted for a different uncached seed!
      const r3 = await discoverSimilarForArtist({ artist_name: 'Daft Punk', genre_name: 'French House' }, { page: 0, userId: USER_A });
      assert.equal(ytCalls, 1, 'daily cap must prevent additional YouTube search.list calls');
      assert.equal(r3.providers.YouTube.status, 'skipped_budget');
    })
  );

  // Verify daily cap clamping <= 100
  await withEnv({ YOUTUBE_DISCOVERY_DAILY_CAP: '999' }, () => {
    assert.equal(getYoutubeDailyCap(), 100, 'YOUTUBE_DISCOVERY_DAILY_CAP must clamp at <= 100');
  });
});

test('Phase 27: 403 quota cooldown serves scoped stale public pool without leaking unrelated seeds, and search surface has ZERO live fanout', async () => {
  resetSimilarityDiscoveryState();
  const origDateNow = Date.now;
  let fakeNow = Date.parse('2027-01-02T10:00:00.000Z');
  Date.now = () => fakeNow;

  let ytCalls = 0;
  let ytFailQuota = false;

  try {
    await withMockedAdapters({
      Spotify: { isConfigured: () => false },
      SoundCloud: { isConfigured: () => false },
      YouTube: {
        isSearchConfigured: () => true,
        searchTracksPage: async () => {
          ytCalls += 1;
          if (ytFailQuota) {
            throw new ProviderError(403, 'YouTube', 'QUOTA_EXCEEDED', 'YouTube daily quota exceeded', 900);
          }
          return {
            items: [
              liveItem({ provider: 'YouTube', external_id: 'yt_stale_1', title: 'Stale Synth Classic', artists: ['Kavinsky'] }),
            ],
            nextCursor: null,
          };
        },
      },
    }, async () => {
      // Populate fresh cache for M83 / Synthwave
      const initial = await discoverSimilarForArtist(
        { artist_name: 'M83', genre_name: 'Synthwave' },
        { page: 0, userId: USER_A }
      );
      assert.equal(initial.providers.YouTube.status, 'ok');
      assert.equal(initial.items.length, 1);
      assert.equal(ytCalls, 1);

      // Advance past 5m fresh cache TTL, still within 30m stale pool TTL, and trigger 403 QUOTA_EXCEEDED
      fakeNow += 6 * 60 * 1000;
      ytFailQuota = true;

      const onQuotaErr = await discoverSimilarForArtist(
        { artist_name: 'M83', genre_name: 'Synthwave' },
        { page: 0, userId: USER_A }
      );
      assert.equal(ytCalls, 2);
      assert.equal(onQuotaErr.providers.YouTube.status, 'stale_cache', 'quota failure should fall back to scoped stale public pool');
      assert.equal(onQuotaErr.providers.YouTube.retry_after_seconds, 900);
      assert.equal(onQuotaErr.items[0].track.title, 'Stale Synth Classic');

      // During cooldown, an UNRELATED seed must NOT receive M83's stale tracks and must NOT call YouTube!
      const unrelated = await discoverSimilarForArtist(
        { artist_name: 'Miles Davis', genre_name: 'Jazz' },
        { page: 0, userId: USER_A }
      );
      assert.equal(ytCalls, 2, 'active cooldown must block upstream YouTube calls');
      assert.equal(unrelated.items.length, 0, 'stale pool must be strictly scoped per seed (no cross-seed leak)');
      assert.equal(unrelated.providers.YouTube.status, 'quota_exceeded');
      assert.ok(unrelated.providers.YouTube.retry_after_seconds > 0);
    });

    // ZERO live fanout on surface: 'search' even when forceRefresh === true
    resetSimilarityDiscoveryState();
    let searchFanout = 0;
    const { pool } = makePool({
      candidates: [
        candidateRow({ id: 55, title: 'Starlight Echo', artist: 'Gunship', artistId: 55, plays: 200 }),
      ],
    });
    db.setPool(pool);

    await withMockedAdapters({
      Spotify: {
        isConfigured: () => true,
        searchTracksPage: async () => { searchFanout += 1; return { items: [] }; },
      },
      SoundCloud: {
        isConfigured: () => true,
        searchTracksPage: async () => { searchFanout += 1; return { items: [] }; },
      },
      YouTube: {
        isSearchConfigured: () => true,
        searchTracksPage: async () => { searchFanout += 1; return { items: [] }; },
      },
    }, async () => {
      const searchRes = await getContextualSuggestions({
        userId: USER_A,
        body: { surface: 'search', query: 'Starlight', forceRefresh: true, limit: 6 },
      });
      assert.equal(searchFanout, 0, 'surface: search MUST NEVER trigger live external fanout');
      assert.equal(searchRes.refresh.providers.Spotify.status, 'skipped_not_needed');
      assert.equal(searchRes.refresh.providers.SoundCloud.status, 'skipped_not_needed');
      assert.equal(searchRes.refresh.providers.YouTube.status, 'skipped_not_needed');
    });
  } finally {
    Date.now = origDateNow;
    db.setPool(null);
  }
});

// ---------------------------------------------------------------------------
// 8. Familiar Fallback Explicit Tagging on Queue & Home Refresh
// ---------------------------------------------------------------------------

test('Phase 27: familiar fallback items are explicitly tagged with origin/relation/is_familiar_fallback and refresh.fallback_used', async () => {
  resetSimilarityDiscoveryState();
  const now = new Date().toISOString();
  const candidates = [
    candidateRow({ id: 30, title: 'Known Favorite', artist: 'Daft Punk', artistId: 30, genreId: 1, genreName: 'Electronic', plays: 500 }),
  ];
  const { pool } = makePool({
    signals: { likedRows: [{ master_track_id: 30, liked_at: now }] },
    meta: [{ master_track_id: 30, title: 'Known Favorite', duration_seconds: 210, genre_id: 1, genre_name: 'Electronic', artist_pairs: '30::Daft Punk' }],
    candidates,
  });
  db.setPool(pool);

  try {
    await withMockedAdapters(unconfiguredAdapters(), async () => {
      // Queue surface with only 1 known track -> falls back explicitly to familiar_fallback
      const queueRes = await getContextualSuggestions({
        userId: USER_A,
        body: { surface: 'queue', limit: 4 },
      });
      assert.equal(queueRes.items.length, 1);
      assert.equal(queueRes.items[0].is_discovery, false);
      assert.equal(queueRes.items[0].is_familiar_fallback, true);
      assert.equal(queueRes.items[0].origin, 'familiar_fallback');
      assert.equal(queueRes.items[0].relation, 'familiar_fallback');
      assert.equal(queueRes.items[0].reasons[0].kind, 'familiar_fallback');
      assert.equal(queueRes.refresh.fallback_used, true);
      assert.equal(typeof queueRes.refresh.fallback_label, 'string');
      assert.equal(queueRes.result_mix.familiar_fallback_count, 1);
      assert.equal(queueRes.result_mix.unseen_count, 0);

      // Home refresh with only 1 known track (not excluded) -> novel shelves empty, autoQueue uses explicit familiar_fallback
      const refreshRes = await refreshHomeRecommendations({
        userId: USER_A,
        body: { limit: 4, page: 0 },
      });
      assert.equal(refreshRes.shelves.find((s) => s.id === 'for_you').items.length, 0);
      assert.equal(refreshRes.shelves.find((s) => s.id === 'artist_picks').items.length, 0);
      assert.equal(refreshRes.autoQueue.length, 1);
      assert.equal(refreshRes.autoQueue[0].is_familiar_fallback, true);
      assert.equal(refreshRes.autoQueue[0].origin, 'familiar_fallback');
      assert.equal(refreshRes.autoQueue[0].relation, 'familiar_fallback');
      assert.equal(refreshRes.refresh.fallback_used, true);
      assert.equal(refreshRes.refresh.status, 'exhausted');
    });
  } finally {
    db.setPool(null);
  }
});

test('Phase 27: partial provider failure sets status=updated with partial=true and retry_after_seconds, and per-user/per-seed caps enforce skipped_budget', async () => {
  resetSimilarityDiscoveryState();
  const { pool } = makePool({ candidates: [] });
  db.setPool(pool);

  try {
    await withEnv({
      YOUTUBE_DISCOVERY_DAILY_CAP: '50',
      SPOTIFY_DISCOVERY_USER_CAP: '1',
      SPOTIFY_DISCOVERY_SEED_CAP: '5',
    }, () => withMockedAdapters({
      Spotify: {
        isConfigured: () => true,
        searchTracksPage: async () => ({
          items: [
            liveItem({ provider: 'Spotify', external_id: 'sp_partial_1', title: 'Solaris', artists: ['Timecop1983'] }),
          ],
          nextCursor: '10',
        }),
      },
      SoundCloud: { isConfigured: () => false },
      YouTube: {
        isSearchConfigured: () => true,
        searchTracksPage: async () => {
          throw new ProviderError(429, 'YouTube', 'RATE_LIMITED', 'Too many requests', 75);
        },
      },
    }, async () => {
      const partialRes = await getContextualSuggestions({
        userId: USER_A,
        body: {
          surface: 'artist',
          seed: { artist_name: 'M83', genre_name: 'Synthwave' },
          forceRefresh: true,
          page: 0,
          limit: 6,
        },
      });
      assert.equal(partialRes.refresh.status, 'updated');
      assert.equal(partialRes.refresh.partial, true);
      assert.equal(partialRes.refresh.retry_after_seconds, 75);
      assert.equal(partialRes.refresh.providers.Spotify.status, 'ok');
      assert.equal(partialRes.refresh.providers.YouTube.status, 'rate_limited');
      assert.equal(partialRes.refresh.providers.YouTube.retry_after_seconds, 75);

      // Second distinct seed for USER_A hits SPOTIFY_DISCOVERY_USER_CAP=1 -> skipped_budget
      const userCapRes = await discoverSimilarForArtist(
        { artist_name: 'Daft Punk', genre_name: 'Electronic' },
        { page: 0, userId: USER_A }
      );
      assert.equal(userCapRes.providers.Spotify.status, 'skipped_budget');
    }));
  } finally {
    db.setPool(null);
  }
});
