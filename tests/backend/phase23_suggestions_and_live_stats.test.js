const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const childProcess = require('node:child_process');

process.env.AUTH_SECRET = process.env.AUTH_SECRET || 'phase23-tests-only-secret';

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const { ADAPTERS } = require('../../src/backend/providers');
const { ProviderError } = require('../../src/backend/providers/baseAdapter');
const youtubeAdapter = require('../../src/backend/providers/youtubeAdapter');
const soundcloudAdapter = require('../../src/backend/providers/soundcloudAdapter');
const spotifyPlayCountAdapter = require('../../src/backend/providers/spotifyPlayCountAdapter');
const {
  getRecommendations,
  getContextualSuggestions,
} = require('../../src/backend/services/recommendationService');
const {
  areTracksAliases,
  validateSuggestionsRequest,
  buildContextKey,
} = require('../../src/backend/services/suggestionHelpers');
const {
  YOUTUBE_CACHE_TTL_MS,
  SOUNDCLOUD_CACHE_TTL_MS,
  SPOTIFY_CACHE_TTL_MS,
  getTrackPlayCounts,
  resetPlayStatsCache,
} = require('../../src/backend/services/playStatsService');
const { verifyContextGrant } = require('../../src/backend/services/milestoneEvidenceService');

const USER_A = 7;
const USER_B = 8;
const SP_ID_1 = 'AbCdEfGhIjKlMnOpQrStUv';
const SP_ID_2 = 'ZyXwVuTsRqPoNmLkJiHgFe';
const YT_ID_1 = 'dQw4w9WgXcQ';
const YT_ID_2 = '9bZkp7q19f0';
const YT_ID_3 = 'kJQP7kiw5Fk';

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

function candidateRow({
  id,
  title,
  artist,
  artistId,
  genreId = 1,
  genreName = 'Pop',
  plays = 100,
  duration = 200,
  isrc = null,
  platforms = 'Spotify',
  sourcePairs = null,
}) {
  const firstPlatform = platforms.split(',')[0].trim();
  const defaultPair = sourcePairs !== null
    ? sourcePairs
    : `${firstPlatform}::${firstPlatform === 'YouTube' ? `yt_${String(id).padStart(8, '0')}` : `ext_${id}`}`;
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
    platform_source_pairs: defaultPair,
  };
}

function makeSuggestionsPool({
  signals = {},
  meta = [],
  candidates = [],
  playlists = [],
  collaborators = [],
  playlistTracks = [],
  seedRows = [],
  coOccurrencePlaylist = [],
  coOccurrenceLiked = [],
  excludeEnrichRows = [],
} = {}) {
  const sqlLog = [];
  const execute = async (sql, params = []) => {
    const q = normalizeSql(sql);
    sqlLog.push({ q, params });

    if (q.startsWith('SELECT playlist_id, owner_id, title, playlist_type, is_public FROM Playlists')) {
      return [playlists.filter((p) => Number(p.playlist_id) === Number(params[0])), []];
    }
    if (q.startsWith('SELECT permission_level FROM Playlist_Collaborators')) {
      return [
        collaborators.filter(
          (c) => Number(c.playlist_id) === Number(params[0]) && Number(c.user_id) === Number(params[1])
        ),
        [],
      ];
    }
    if (q.includes('FROM Playlist_Tracks pt LEFT JOIN Master_Tracks mt')) {
      return [playlistTracks.filter((pt) => Number(pt.playlist_id) === Number(params[0])), []];
    }
    if (q.includes('mt.status, mt.is_demo, mt.genre_id, g.genre_name') && q.includes('WHERE mt.master_track_id = ?')) {
      return [seedRows.filter((r) => Number(r.master_track_id) === Number(params[0])), []];
    }
    if (q.includes('FROM Playlist_Tracks pt1 INNER JOIN Playlists p')) {
      return [coOccurrencePlaylist, []];
    }
    if (q.includes('FROM User_Liked_Tracks ult1 INNER JOIN User_Liked_Tracks ult2')) {
      return [coOccurrenceLiked, []];
    }
    if (q.includes('WHERE mt.master_track_id IN') && q.includes('AS platform_source_pairs') && !q.includes('total_plays')) {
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

// ---------------------------------------------------------------------------
// PART 1: Contextual Suggestions API & Helpers
// ---------------------------------------------------------------------------

test('Phase 23: suggestions request validation enforces all surface, limit, rotation, query, exclude, playlist_id, and seed bounds', () => {
  const ok = validateSuggestionsRequest({
    surface: 'home',
    limit: 99,
    rotation: 5,
    query: '  synthwave  ',
    playlist_id: 42,
    exclude: [{ master_track_id: 10, provider: 'Spotify', external_id: SP_ID_1 }],
    seed: { master_track_id: 20, title: 'Midnight', artists: ['M83'], duration_seconds: 240 },
  });
  assert.equal(ok.limit, 24, 'positive finite limit > 24 must clamp to 24');
  assert.equal(ok.rotation, 5);
  assert.equal(ok.query, 'synthwave');
  assert.equal(ok.playlistId, 42);

  const defaultRes = validateSuggestionsRequest({ surface: 'queue' });
  assert.equal(defaultRes.limit, 12);
  assert.equal(defaultRes.rotation, 0);

  const badBodies = [
    null,
    [],
    { surface: 'invalid' },
    { surface: 'home', limit: true },
    { surface: 'home', limit: 0 },
    { surface: 'home', limit: -3 },
    { surface: 'home', limit: Number.NaN },
    { surface: 'home', limit: Number.POSITIVE_INFINITY },
    { surface: 'home', rotation: -1 },
    { surface: 'home', rotation: 1.5 },
    { surface: 'home', rotation: 10000 },
    { surface: 'home', rotation: false },
    { surface: 'home', query: 123 },
    { surface: 'home', query: 'a'.repeat(121) },
    { surface: 'home', playlist_id: 0 },
    { surface: 'home', playlist_id: 'abc' },
    { surface: 'home', exclude: 'not-array' },
    { surface: 'home', exclude: Array.from({ length: 101 }, (_, i) => ({ master_track_id: i + 1 })) },
    { surface: 'home', exclude: [{ provider: 'Tidal', external_id: '123' }] },
    { surface: 'home', seed: ['not-an-object'] },
    { surface: 'home', seed: { master_track_id: -5 } },
    { surface: 'home', seed: { duration_ms: true } },
  ];

  for (let i = 0; i < badBodies.length; i += 1) {
    assert.throws(
      () => validateSuggestionsRequest(badBodies[i]),
      (err) => err.statusCode === 400,
      `bad case #${i} must reject with 400`
    );
  }
});

test('Phase 23: hard alias matching covers mt_id, provider+external_id, ISRC, and title+artist+duration while preserving distinct versions', () => {
  const base = {
    master_track_id: 10,
    provider: 'Spotify',
    external_id: SP_ID_1,
    linked_sources: [{ provider: 'YouTube', external_id: YT_ID_1 }],
    isrc: 'US-AAA-23-00010',
    title: 'Midnight City',
    artists: ['M83'],
    duration_seconds: 243,
  };

  // 1. Same master_track_id
  assert.equal(areTracksAliases(base, { master_track_id: 10, title: 'Different' }), true);

  // 2. Same (provider, external_id) including linked Platform_Sources
  assert.equal(areTracksAliases(base, { provider: 'YouTube', external_id: YT_ID_1, title: 'Other' }), true);
  assert.equal(areTracksAliases(base, { provider: 'Spotify', external_id: `spotify:track:${SP_ID_1}` }), true);

  // 3. Same normalized ISRC
  assert.equal(areTracksAliases(base, { isrc: 'usaaa2300010', title: 'Other' }), true);

  // 4. Compatible normalized title + credited artist + duration within 8s
  assert.equal(areTracksAliases(base, {
    title: 'M83 - Midnight City (2011 Remaster)',
    artists: ['M83VEVO'],
    duration_seconds: 247,
  }), true);

  // Different credited artist with same title must NOT alias
  assert.equal(areTracksAliases(base, {
    title: 'Midnight City',
    artists: ['Completely Different Band'],
    duration_seconds: 243,
  }), false);

  // Duration diff > 8s must NOT alias
  assert.equal(areTracksAliases(base, {
    title: 'Midnight City',
    artists: ['M83'],
    duration_seconds: 260,
  }), false);

  // Distinct versions MUST be strictly preserved
  const distinctVersionTitles = [
    'Midnight City (Live)',
    'Midnight City (Remix)',
    'Midnight City (Acoustic)',
    'Midnight City (Instrumental)',
    'Midnight City (Karaoke)',
    'Midnight City (Cover)',
    'Midnight City (Sped Up)',
    'Midnight City (Slowed + Reverb)',
    'Midnight City (Tribute)',
  ];
  for (const versionTitle of distinctVersionTitles) {
    assert.equal(
      areTracksAliases(base, { title: versionTitle, artists: ['M83'], duration_seconds: 244 }),
      false,
      `distinct version "${versionTitle}" must NOT be treated as an alias`
    );
  }
});

test('Phase 23: POST /api/recommendations/suggestions enforces headers, grants without cache mutation, rate limits, playlist ACL, and seed privacy', async () => {
  const candidates = [
    candidateRow({ id: 1, title: 'Solar Flare', artist: 'Nova', artistId: 1, genreId: 1, genreName: 'Synthwave', plays: 500, platforms: 'Spotify' }),
    candidateRow({ id: 2, title: 'Neon Drift', artist: 'Pulse', artistId: 2, genreId: 1, genreName: 'Synthwave', plays: 450, platforms: 'YouTube' }),
    candidateRow({ id: 3, title: 'Playlist Track', artist: 'Echo', artistId: 3, genreId: 1, genreName: 'Synthwave', plays: 900, platforms: 'Spotify' }),
  ];

  const { pool } = makeSuggestionsPool({
    candidates,
    playlists: [
      { playlist_id: 50, owner_id: USER_A, title: 'Private Mix', playlist_type: 'Manual', is_public: 0 },
      { playlist_id: 51, owner_id: USER_A, title: 'Public Mix', playlist_type: 'Manual', is_public: 1 },
    ],
    collaborators: [{ playlist_id: 50, user_id: 99, permission_level: 'Viewer' }],
    playlistTracks: [
      {
        playlist_id: 50,
        master_track_id: 3,
        title: 'Playlist Track',
        duration_seconds: 200,
        isrc_code: null,
        genre_id: 1,
        genre_name: 'Synthwave',
        local_upload_owner_id: null,
        artist_pairs: '3::Echo',
        platform_source_pairs: 'Spotify::ext_3',
      },
    ],
    seedRows: [
      {
        master_track_id: 88,
        title: 'Secret Private Upload',
        duration_seconds: 180,
        isrc_code: null,
        status: 'Active',
        is_demo: 0,
        genre_id: 1,
        genre_name: 'Synthwave',
        local_upload_owner_id: USER_B,
        artist_pairs: '88::SecretArtist',
        platform_source_pairs: '',
      },
    ],
  });
  setMockPoolWithActiveUsers(db, pool);

  try {
    await withEnv({ RATE_LIMIT_MAX: '0' }, () => withServer(async (baseUrl) => {
      // GET /api/recommendations adds Vary: Authorization + Cache-Control: private, no-store
      const getRes = await fetch(`${baseUrl}/api/recommendations`, {
        headers: { ...authHeader(USER_A), 'X-Forwarded-For': '198.51.200.1' },
      });
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get('cache-control'), 'private, no-store');
      assert.match(getRes.headers.get('vary') || '', /Authorization/i);

      // 400 validation still sets private, no-store and Vary: Authorization
      const badRes = await fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.200.2' },
        body: JSON.stringify({ surface: 'bogus' }),
      });
      assert.equal(badRes.status, 400);
      assert.equal(badRes.headers.get('cache-control'), 'private, no-store');
      assert.match(badRes.headers.get('vary') || '', /Authorization/i);

      // Missing playlist -> 404
      const missingPl = await fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader(USER_A), 'X-Forwarded-For': '198.51.200.3' },
        body: JSON.stringify({ surface: 'playlist', playlist_id: 9999 }),
      });
      assert.equal(missingPl.status, 404);

      // Private playlist unauthorized (anon & non-collaborator) -> 403
      const privAnon = await fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.200.4' },
        body: JSON.stringify({ surface: 'playlist', playlist_id: 50 }),
      });
      assert.equal(privAnon.status, 403);

      const privOther = await fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader(USER_B), 'X-Forwarded-For': '198.51.200.5' },
        body: JSON.stringify({ surface: 'playlist', playlist_id: 50 }),
      });
      assert.equal(privOther.status, 403);

      // Private playlist owner -> 200, and existing playlist track 3 is excluded
      const privOwner = await fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader(USER_A), 'X-Forwarded-For': '198.51.200.6' },
        body: JSON.stringify({ surface: 'playlist', playlist_id: 50 }),
      });
      assert.equal(privOwner.status, 200);
      const ownerBody = await privOwner.json();
      assert.equal(ownerBody.items.some((i) => i.track.master_track_id === 3), false, 'existing playlist tracks must be excluded');
      assert.ok(ownerBody.items.length >= 2);
      assert.equal(typeof ownerBody.context_key, 'string');
      assert.equal(typeof ownerBody.generated_at, 'string');

      // Collaborator -> 200
      const privCollab = await fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader(99), 'X-Forwarded-For': '198.51.200.7' },
        body: JSON.stringify({ surface: 'playlist', playlist_id: 50 }),
      });
      assert.equal(privCollab.status, 200);

      // Public playlist for anonymous -> 200, NO context_grant
      const pubAnon = await fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.200.8' },
        body: JSON.stringify({ surface: 'playlist', playlist_id: 51 }),
      });
      assert.equal(pubAnon.status, 200);
      const pubAnonBody = await pubAnon.json();
      assert.ok(pubAnonBody.items.every((i) => i.context_grant === undefined));

      // Authenticated user gets verified context_grant, and subsequent anon call has NO leaked grant
      const authRes = await fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader(USER_A), 'X-Forwarded-For': '198.51.200.9' },
        body: JSON.stringify({ surface: 'home' }),
      });
      assert.equal(authRes.status, 200);
      const authBody = await authRes.json();
      assert.ok(authBody.items.length > 0);
      const firstItem = authBody.items[0];
      assert.equal(typeof firstItem.context_grant, 'string');
      assert.ok(
        verifyContextGrant(firstItem.context_grant, {
          userId: USER_A,
          masterTrackId: firstItem.track.master_track_id,
        })
      );

      const anonAfterAuth = await fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.200.10' },
        body: JSON.stringify({ surface: 'home' }),
      });
      const anonBody = await anonAfterAuth.json();
      assert.ok(anonBody.items.every((i) => i.context_grant === undefined), 'cached entries must never leak context_grant');

      // Seed pointing to another user's private upload -> fails closed (404), zero metadata leak
      const privSeed = await fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader(USER_A), 'X-Forwarded-For': '198.51.200.11' },
        body: JSON.stringify({ surface: 'track', seed: { master_track_id: 88 } }),
      });
      assert.equal(privSeed.status, 404);
      const privSeedText = await privSeed.text();
      assert.equal(privSeedText.includes('Secret Private Upload'), false);
      assert.equal(privSeedText.includes('SecretArtist'), false);
    }));

    // Dedicated 60/min rate limiter cannot be raised by RATE_LIMIT_MAX=5000 and sets private no-store + Vary on 429
    await withEnv({ RATE_LIMIT_MAX: '5000' }, () => withServer(async (baseUrl) => {
      const post = () => fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.201.44' },
        body: JSON.stringify({ surface: 'home' }),
      });
      for (let i = 0; i < 60; i += 1) {
        const okRes = await post();
        assert.equal(okRes.status, 200, `request ${i + 1} should succeed`);
      }
      const limited = await post();
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('x-ratelimit-limit'), '60');
      assert.equal(limited.headers.get('cache-control'), 'private, no-store');
      assert.match(limited.headers.get('vary') || '', /Authorization/i);
    }));

    // Lowered RATE_LIMIT_MAX is also honored
    await withEnv({ RATE_LIMIT_MAX: '2' }, () => withServer(async (baseUrl) => {
      const post = () => fetch(`${baseUrl}/api/recommendations/suggestions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.201.45' },
        body: JSON.stringify({ surface: 'home' }),
      });
      assert.equal((await post()).status, 200);
      assert.equal((await post()).status, 200);
      assert.equal((await post()).status, 429);
    }));
  } finally {
    db.setPool(null);
  }
});

test('Phase 23: contextual suggestions use co-occurrence, novelty, skip penalty, exposure penalty, diversity, rotation, and ZERO fresh provider fanout', async () => {
  const now = new Date().toISOString();
  const candidates = [
    candidateRow({ id: 10, title: 'Seed Track', artist: 'M83', artistId: 1, genreId: 1, genreName: 'Synthwave', plays: 900, duration: 243, isrc: 'USAAA2300010', platforms: 'Spotify', sourcePairs: `Spotify::${SP_ID_1}` }),
    candidateRow({ id: 11, title: 'Seed Track (2011 Remaster)', artist: 'M83', artistId: 1, genreId: 1, genreName: 'Synthwave', plays: 850, duration: 245, platforms: 'YouTube', sourcePairs: `YouTube::${YT_ID_1}` }),
    candidateRow({ id: 12, title: 'Seed Track (Live)', artist: 'M83', artistId: 1, genreId: 1, genreName: 'Synthwave', plays: 300, duration: 245, platforms: 'YouTube', sourcePairs: `YouTube::${YT_ID_2}` }),
    candidateRow({ id: 13, title: 'Co-Occurring Gem', artist: 'Kavinsky', artistId: 2, genreId: 1, genreName: 'Synthwave', plays: 200, platforms: 'SoundCloud', sourcePairs: 'SoundCloud::55501' }),
    candidateRow({ id: 14, title: 'Skipped Track', artist: 'Rain', artistId: 3, genreId: 1, genreName: 'Synthwave', plays: 1000, platforms: 'Spotify' }),
    candidateRow({ id: 15, title: 'Night Drive', artist: 'Chromatics', artistId: 4, genreId: 1, genreName: 'Synthwave', plays: 220, platforms: 'Spotify' }),
    candidateRow({ id: 16, title: 'Starlight Echo', artist: 'Gunship', artistId: 5, genreId: 1, genreName: 'Synthwave', plays: 210, platforms: 'YouTube' }),
    candidateRow({ id: 17, title: 'Midnight Highway', artist: 'Timecop1983', artistId: 6, genreId: 1, genreName: 'Synthwave', plays: 205, platforms: 'SoundCloud' }),
    candidateRow({ id: 18, title: 'Already Known Track', artist: 'OldFav', artistId: 7, genreId: 1, genreName: 'Synthwave', plays: 200, platforms: 'Spotify' }),
  ];

  const { pool, sqlLog } = makeSuggestionsPool({
    signals: {
      likedRows: [{ master_track_id: 18, liked_at: now }],
      feedbackRows: [
        { master_track_id: 14, outcome: 'skipped', source_used: 'Spotify', measured_seconds: 5, duration_seconds: 200, created_at: now },
      ],
    },
    meta: [
      { master_track_id: 18, genre_id: 1, genre_name: 'Synthwave', artist_pairs: '7::OldFav' },
      { master_track_id: 14, genre_id: 1, genre_name: 'Synthwave', artist_pairs: '3::Rain' },
    ],
    candidates,
    coOccurrencePlaylist: [{ master_track_id: 13, co_count: 8 }],
  });
  db.setPool(pool);

  // Spy on provider search methods to guarantee ZERO fresh provider fanout during /suggestions & rotation
  const origSpSearch = ADAPTERS.Spotify.searchTracksPage;
  const origSpCatalog = ADAPTERS.Spotify.searchCatalogPage;
  const origYtSearch = ADAPTERS.YouTube.searchTracksPage;
  let providerFanoutCalls = 0;
  ADAPTERS.Spotify.searchTracksPage = async () => { providerFanoutCalls += 1; return { items: [] }; };
  ADAPTERS.Spotify.searchCatalogPage = async () => { providerFanoutCalls += 1; return { items: [], artists: [] }; };
  ADAPTERS.YouTube.searchTracksPage = async () => { providerFanoutCalls += 1; return { items: [] }; };

  try {
    // Track surface with seed=10: excludes seed (10) AND its alias (11), preserves distinct Live version (12),
    // boosts co-occurring track (13), excludes heavily skipped track (14), diversifies platforms, zero provider calls!
    const rot0 = await getContextualSuggestions({
      userId: USER_A,
      body: {
        surface: 'track',
        seed: { master_track_id: 10, title: 'Seed Track', artists: ['M83'], duration_seconds: 243, genre_name: 'Synthwave' },
        limit: 6,
        rotation: 0,
      },
    });

    assert.equal(providerFanoutCalls, 0, 'suggestions must NEVER trigger fresh provider fanout');
    const likesCoOccurrenceRead = sqlLog.find(({ q }) => q.includes('FROM User_Liked_Tracks ult1'));
    assert.match(likesCoOccurrenceRead.q, /AND ult1\.user_id = \?/);
    assert.equal(likesCoOccurrenceRead.params.at(-1), USER_A);
    const ids0 = rot0.items.map((i) => i.track.master_track_id);
    assert.equal(ids0.includes(10), false, 'seed track itself must be excluded');
    assert.equal(ids0.includes(11), false, 'remaster alias of seed must be excluded');
    assert.equal(ids0.includes(12), true, 'distinct Live version MUST be preserved');
    assert.equal(ids0.includes(13), true, 'co-occurring track must be surfaced');
    assert.equal(ids0.includes(14), false, 'heavily skipped track must be excluded when alternatives exist');
    assert.ok(
      rot0.items.find((i) => i.track.master_track_id === 13).reasons.some((r) => r.kind === 'co_occurrence'),
      'co-occurring track should carry co_occurrence reason'
    );

    // Multi-provider diversification across Spotify, YouTube, SoundCloud
    const providersReturned = new Set(rot0.items.map((i) => i.track.provider).filter(Boolean));
    assert.ok(providersReturned.size >= 2, 'suggestions must diversify across available platforms');

    // Adjacent artists spaced
    for (let i = 1; i < rot0.items.length; i += 1) {
      assert.notEqual(rot0.items[i].track.artists, rot0.items[i - 1].track.artists);
    }

    // Deterministic close-candidate rotation with ZERO provider fanout
    const rot1 = await getContextualSuggestions({
      userId: USER_A,
      body: {
        surface: 'track',
        seed: { master_track_id: 10, title: 'Seed Track', artists: ['M83'], duration_seconds: 243, genre_name: 'Synthwave' },
        limit: 6,
        rotation: 1,
      },
    });
    const rot0Again = await getContextualSuggestions({
      userId: USER_A,
      body: {
        surface: 'track',
        seed: { master_track_id: 10, title: 'Seed Track', artists: ['M83'], duration_seconds: 243, genre_name: 'Synthwave' },
        limit: 6,
        rotation: 0,
      },
    });
    assert.equal(providerFanoutCalls, 0, 'rotation must trigger ZERO fresh provider fanout');
    assert.deepEqual(
      rot0Again.items.map((i) => i.track.master_track_id),
      ids0,
      'rotation=0 must remain deterministic'
    );
    assert.notDeepEqual(
      rot1.items.map((i) => i.track.master_track_id),
      ids0,
      'rotation=1 must deterministically rotate close candidates'
    );

    // Filter-only exclude: context_key is unaffected by exclude, and excluded track does not appear
    const withExclude = await getContextualSuggestions({
      userId: USER_A,
      body: {
        surface: 'track',
        seed: { master_track_id: 10, title: 'Seed Track', artists: ['M83'], duration_seconds: 243, genre_name: 'Synthwave' },
        exclude: [{ master_track_id: 13 }],
        limit: 6,
        rotation: 0,
      },
    });
    assert.equal(withExclude.context_key, rot0.context_key, 'exclude must not alter context_key');
    assert.equal(withExclude.items.some((i) => i.track.master_track_id === 13), false);

    // Search surface lexical match
    const searchRes = await getContextualSuggestions({
      userId: USER_A,
      body: { surface: 'search', query: 'Starlight Echo', limit: 4 },
    });
    assert.equal(searchRes.items[0].track.master_track_id, 16);
    assert.ok(searchRes.items[0].reasons.some((r) => r.kind === 'search_context'));

    // Exposure penalty across contexts: tracks exposed on home get penalized when switching to queue
    const poolExposure = makeSuggestionsPool({
      candidates: [
        candidateRow({ id: 101, title: 'Close A', artist: 'ArtA', artistId: 101, genreId: 1, genreName: 'Pop', plays: 100 }),
        candidateRow({ id: 102, title: 'Close B', artist: 'ArtB', artistId: 102, genreId: 1, genreName: 'Pop', plays: 99 }),
        candidateRow({ id: 103, title: 'Close C', artist: 'ArtC', artistId: 103, genreId: 1, genreName: 'Pop', plays: 98 }),
      ],
    });
    db.setPool(poolExposure.pool);
    const homeFirst = await getContextualSuggestions({ userId: USER_A, body: { surface: 'home', limit: 1 } });
    assert.equal(homeFirst.items[0].track.master_track_id, 101);
    const queueNext = await getContextualSuggestions({ userId: USER_A, body: { surface: 'queue', limit: 1 } });
    assert.equal(
      queueNext.items[0].track.master_track_id,
      102,
      'recent-exposure penalty must demote track already surfaced in prior context'
    );
  } finally {
    ADAPTERS.Spotify.searchTracksPage = origSpSearch;
    ADAPTERS.Spotify.searchCatalogPage = origSpCatalog;
    ADAPTERS.YouTube.searchTracksPage = origYtSearch;
    db.setPool(null);
  }
});

test('Phase 23: viewer profile cache is shared between GET /api/recommendations and POST /api/recommendations/suggestions', async () => {
  const { pool, sqlLog } = makeSuggestionsPool({
    signals: { likedRows: [{ master_track_id: 1, liked_at: new Date().toISOString() }] },
    meta: [{ master_track_id: 1, genre_id: 1, genre_name: 'Pop', artist_pairs: '1::Sun' }],
    candidates: [
      candidateRow({ id: 1, title: 'Liked Seed', artist: 'Sun', artistId: 1, plays: 90 }),
      candidateRow({ id: 2, title: 'Unheard Moon', artist: 'Moon', artistId: 2, plays: 80 }),
    ],
  });
  db.setPool(pool);
  try {
    await withEnv({
      SPOTIFY_CLIENT_ID: '',
      SPOTIFY_CLIENT_SECRET: '',
      SPOTIFY_REDIRECT_URI: '',
      YOUTUBE_API_KEY: '',
    }, async () => {
      await getRecommendations({ userId: USER_A, limit: 6 });
      const signalReadsAfterGet = sqlLog.filter((e) => e.q.includes('FROM User_Liked_Tracks WHERE user_id')).length;
      assert.equal(signalReadsAfterGet, 1);

      await getContextualSuggestions({ userId: USER_A, body: { surface: 'home', limit: 6 } });
      const signalReadsAfterSuggest = sqlLog.filter((e) => e.q.includes('FROM User_Liked_Tracks WHERE user_id')).length;
      assert.equal(signalReadsAfterSuggest, 1, 'suggestions must reuse cached viewer taste profile');
    });
  } finally {
    db.setPool(null);
  }
});

// ---------------------------------------------------------------------------
// PART 2: Live Play Counts API, playStatsService & Provider Adapters
// ---------------------------------------------------------------------------

test('Phase 23: POST /api/history/counts sets private no-store + Vary: Authorization, enforces 90/min limiter, and omits Local_Upload from reported_status', async () => {
  resetPlayStatsCache();
  setMockPoolWithActiveUsers(db, {
    execute: async (sql) => {
      const q = normalizeSql(sql);
      if (q.includes('FROM Local_Uploads')) return [[], []];
      if (q.includes('COUNT(*) AS local_listens')) return [[{ master_track_id: 41, local_listens: 7 }], []];
      if (q.includes('SELECT master_track_id, platform, external_track_id, stream_uri')) {
        return [[{ master_track_id: 41, platform: 'Local_Upload', external_track_id: 'local-1', stream_uri: '/api/uploads/41/stream' }], []];
      }
      return [[], []];
    },
  });

  try {
    await withEnv({ RATE_LIMIT_MAX: '5000' }, () => withServer(async (baseUrl) => {
      const post = (body, ip = '198.51.202.1') => fetch(`${baseUrl}/api/history/counts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
        body: JSON.stringify(body),
      });

      const res1 = await post({ tracks: [{ master_track_id: 41 }], include_reported: true });
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get('cache-control'), 'private, no-store');
      assert.match(res1.headers.get('vary') || '', /Authorization/i);
      const body1 = await res1.json();
      assert.equal(typeof body1.local_as_of, 'string');
      assert.equal(typeof body1.counts[0].local_as_of, 'string');
      assert.deepEqual(body1.counts[0].reported_status, [], 'Local_Upload must never appear in reported_status');

      const res2 = await post({ tracks: [{ master_track_id: 41 }], include_reported: false });
      assert.equal(res2.status, 200);
      const body2 = await res2.json();
      assert.deepEqual(body2.counts[0].reported_status, []);

      // Dedicated 90/min rate limiter caps at 90 even when RATE_LIMIT_MAX=5000
      for (let i = 2; i < 90; i += 1) {
        const r = await post({ tracks: [{ master_track_id: 41 }], include_reported: false });
        assert.equal(r.status, 200, `counts request ${i + 1} should succeed`);
      }
      const res91 = await post({ tracks: [{ master_track_id: 41 }], include_reported: false });
      assert.equal(res91.status, 429);
      assert.equal(res91.headers.get('x-ratelimit-limit'), '90');
      assert.equal(res91.headers.get('cache-control'), 'private, no-store');
      assert.match(res91.headers.get('vary') || '', /Authorization/i);

      // >50 tracks rejected with 400 and still carries private no-store + Vary: Authorization
      const tooMany = await post(
        { tracks: Array.from({ length: 51 }, (_, i) => ({ master_track_id: i + 1 })) },
        '198.51.202.2'
      );
      assert.equal(tooMany.status, 400);
      assert.equal(tooMany.headers.get('cache-control'), 'private, no-store');
      assert.match(tooMany.headers.get('vary') || '', /Authorization/i);
    }));
  } finally {
    resetPlayStatsCache();
    db.setPool(null);
  }
});

test('Phase 23: playStatsService singleflight, TTLs, deliberate miss vs transient stale last-good, and rate-limit Retry-After + cooldown', async () => {
  assert.equal(YOUTUBE_CACHE_TTL_MS, 90_000);
  assert.ok(SOUNDCLOUD_CACHE_TTL_MS >= 120_000 && SOUNDCLOUD_CACHE_TTL_MS <= 180_000);
  assert.ok(SPOTIFY_CACHE_TTL_MS >= 300_000);

  resetPlayStatsCache();
  const origYtConf = youtubeAdapter.isSearchConfigured;
  const origYtFetch = youtubeAdapter.fetchVideoViewCounts;
  const origDateNow = Date.now;

  let fakeNow = Date.parse('2027-01-01T12:00:00.000Z');
  Date.now = () => fakeNow;

  let ytCalls = 0;
  let ytMode = 'ok';
  let releasePendingFetch = null;

  youtubeAdapter.isSearchConfigured = () => true;
  youtubeAdapter.fetchVideoViewCounts = async (ids) => {
    ytCalls += 1;
    if (ytMode === 'delayed') {
      await new Promise((resolve) => { releasePendingFetch = resolve; });
      const m = new Map(ids.map((id) => [id, {
        provider: 'YouTube',
        external_id: id,
        kind: 'views',
        value: '123456',
        as_of: new Date(fakeNow).toISOString(),
      }]));
      return m;
    }
    if (ytMode === 'transient_fail') {
      throw new ProviderError(502, 'YouTube', 'UPSTREAM_ERROR', 'temporary 502');
    }
    if (ytMode === 'deliberate_miss') {
      const m = new Map();
      Object.defineProperty(m, 'meta', {
        value: {
          ok: true,
          rateLimited: false,
          retryAfterSeconds: null,
          missingIds: new Set(ids),
          failedIds: new Set(),
          rateLimitedIds: new Set(),
        },
        enumerable: false,
      });
      return m;
    }
    if (ytMode === 'rate_limited') {
      throw new ProviderError(429, 'YouTube', 'RATE_LIMITED', 'quota exceeded', 45);
    }
    return new Map(ids.map((id) => [id, {
      provider: 'YouTube',
      external_id: id,
      kind: 'views',
      value: '555000',
      as_of: new Date(fakeNow).toISOString(),
    }]));
  };

  db.setPool({
    execute: async () => [[], []],
  });

  try {
    // 1. Singleflight deduplicates concurrent upstream calls for the same target
    ytMode = 'delayed';
    const p1 = getTrackPlayCounts({ tracks: [{ provider: 'YouTube', external_id: YT_ID_1 }] });
    const p2 = getTrackPlayCounts({ tracks: [{ provider: 'YouTube', external_id: YT_ID_1 }] });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ytCalls, 1, 'concurrent callers must share a single upstream fetch');
    releasePendingFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.counts[0].reported_counts[0].value, '123456');
    assert.equal(r2.counts[0].reported_counts[0].value, '123456');
    assert.equal(r1.counts[0].reported_status[0].status, 'fresh');
    assert.equal(r1.counts[0].reported_status[0].retry_after_seconds, undefined);

    // 2. Within 90s TTL -> cached hit, zero upstream calls
    fakeNow += 30_000;
    const cached = await getTrackPlayCounts({ tracks: [{ provider: 'YouTube', external_id: YT_ID_1 }] });
    assert.equal(ytCalls, 1);
    assert.equal(cached.counts[0].reported_status[0].status, 'cached');
    assert.equal(cached.counts[0].reported_counts[0].value, '123456');

    // 3. After 90s TTL expires + transient failure -> retains lastGood with status='stale', NO provider cooldown
    fakeNow += 65_000;
    ytMode = 'transient_fail';
    const stale = await getTrackPlayCounts({ tracks: [{ provider: 'YouTube', external_id: YT_ID_1 }] });
    assert.equal(ytCalls, 2);
    assert.equal(stale.counts[0].reported_counts[0].value, '123456', 'lastGood must be retained on transient failure');
    assert.equal(stale.counts[0].reported_status[0].status, 'stale');
    assert.equal(stale.counts[0].reported_status[0].as_of, r1.counts[0].reported_counts[0].as_of);
    assert.equal(stale.counts[0].reported_status[0].retry_after_seconds, undefined);

    // Another video on YouTube is NOT blocked by cooldown after a transient failure
    ytMode = 'deliberate_miss';
    const missRes = await getTrackPlayCounts({ tracks: [{ provider: 'YouTube', external_id: YT_ID_2 }] });
    assert.equal(ytCalls, 3, 'transient failure must NOT trigger provider-wide cooldown');
    assert.deepEqual(missRes.counts[0].reported_counts, []);
    assert.equal(missRes.counts[0].reported_status[0].status, 'unavailable');
    assert.equal(missRes.counts[0].reported_status[0].as_of, null);

    // Deliberate miss is negative-cached (does not re-fetch immediately) AND does not cooldown other IDs
    const missCached = await getTrackPlayCounts({ tracks: [{ provider: 'YouTube', external_id: YT_ID_2 }] });
    assert.equal(ytCalls, 3, 'deliberate miss must be negative-cached');
    assert.equal(missCached.counts[0].reported_status[0].status, 'unavailable');

    // 4. Advance past stale backoff and hit 429 with Retry-After=45 -> retains lastGood, status='rate_limited', sets provider cooldown!
    fakeNow += 30_000;
    ytMode = 'rate_limited';
    const rl = await getTrackPlayCounts({ tracks: [{ provider: 'YouTube', external_id: YT_ID_1 }] });
    assert.equal(ytCalls, 4);
    assert.equal(rl.counts[0].reported_counts[0].value, '123456', 'lastGood must be retained on 429');
    assert.equal(rl.counts[0].reported_status[0].status, 'rate_limited');
    assert.ok(rl.counts[0].reported_status[0].retry_after_seconds >= 45, 'must respect upstream Retry-After + jitter');

    // Different YouTube ID during provider cooldown does NOT call upstream!
    const blockedByCooldown = await getTrackPlayCounts({ tracks: [{ provider: 'YouTube', external_id: YT_ID_3 }] });
    assert.equal(ytCalls, 4, 'provider cooldown must block new upstream fetches across IDs');
    assert.equal(blockedByCooldown.counts[0].reported_status[0].status, 'rate_limited');
    assert.ok(blockedByCooldown.counts[0].reported_status[0].retry_after_seconds >= 1);
  } finally {
    Date.now = origDateNow;
    youtubeAdapter.isSearchConfigured = origYtConf;
    youtubeAdapter.fetchVideoViewCounts = origYtFetch;
    resetPlayStatsCache();
    db.setPool(null);
  }
});

test('Phase 23: distinct YouTube count requests share a process-wide upstream concurrency budget', async () => {
  resetPlayStatsCache();
  const originalConfigured = youtubeAdapter.isSearchConfigured;
  const originalFetch = youtubeAdapter.fetchVideoViewCounts;
  const pending = [];
  youtubeAdapter.isSearchConfigured = () => true;
  youtubeAdapter.fetchVideoViewCounts = () => new Promise((resolve) => pending.push(resolve));
  db.setPool({ execute: async () => [[], []] });

  const readCounts = (external_id) => getTrackPlayCounts({ tracks: [{ provider: 'YouTube', external_id }] });
  const first = readCounts(YT_ID_1);
  const second = readCounts(YT_ID_2);
  try {
    await new Promise(setImmediate);
    assert.equal(pending.length, 2);
    const third = await readCounts(YT_ID_3);
    assert.equal(pending.length, 2);
    assert.equal(third.counts[0].reported_status[0].status, 'unavailable');
    assert.ok(Date.parse(third.counts[0].reported_status[0].next_check_at) > Date.now());
  } finally {
    for (const resolve of pending) resolve(new Map());
    await Promise.allSettled([first, second]);
    youtubeAdapter.isSearchConfigured = originalConfigured;
    youtubeAdapter.fetchVideoViewCounts = originalFetch;
    resetPlayStatsCache();
    db.setPool(null);
  }
});

test('Phase 23: YouTube alias expansion dispatches one page and gives deferred IDs priority on retry', async () => {
  resetPlayStatsCache();
  const originalConfigured = youtubeAdapter.isSearchConfigured;
  const originalFetch = youtubeAdapter.fetchVideoViewCounts;
  const originalNow = Date.now;
  let now = Date.parse('2027-01-01T12:00:00.000Z');
  Date.now = () => now;

  const ids = Array.from({ length: 55 }, (_, index) => `video${String(index).padStart(6, '0')}`);
  const batches = [];
  youtubeAdapter.isSearchConfigured = () => true;
  youtubeAdapter.fetchVideoViewCounts = async (batch) => {
    batches.push(batch);
    return new Map(batch.map((id) => [id, { value: '42' }]));
  };
  db.setPool({
    execute: async (sql) => /SELECT master_track_id, platform, external_track_id, stream_uri/.test(sql)
      ? [ids.map((id) => ({ master_track_id: 10, platform: 'YouTube', external_track_id: id })), []]
      : [[], []],
  });

  try {
    const readCounts = () => getTrackPlayCounts({ tracks: [{ master_track_id: 10 }] });
    const first = (await readCounts()).counts[0];
    assert.deepEqual(batches[0], ids.slice(0, 50));
    assert.equal(first.reported_counts.length, 50);
    assert.equal(first.reported_status.length, 55);
    const deferred = first.reported_status.find(({ external_id }) => external_id === ids[50]);
    assert.equal(deferred.as_of, null);
    assert.ok(Date.parse(deferred.next_check_at) > now);
    assert.ok(Date.parse(deferred.next_check_at) < now + 30_000, 'a deferred ID is eligible before a known miss');
    await readCounts();
    assert.equal(batches.length, 1);

    // Even after the first 50 results are due again, they cannot starve the five unattempted IDs.
    now += YOUTUBE_CACHE_TTL_MS + 1;
    const second = (await readCounts()).counts[0];
    assert.equal(batches[1].length, 50);
    assert.deepEqual(batches[1].slice(0, 5), ids.slice(50));
    assert.equal(second.reported_counts.length, 55);
    assert.equal(second.reported_status.find(({ external_id }) => external_id === ids[50]).status, 'fresh');
    assert.equal(second.reported_status.find(({ external_id }) => external_id === ids[49]).status, 'stale');
  } finally {
    Date.now = originalNow;
    youtubeAdapter.isSearchConfigured = originalConfigured;
    youtubeAdapter.fetchVideoViewCounts = originalFetch;
    resetPlayStatsCache();
    db.setPool(null);
  }
});

test('Phase 23: youtubeAdapter.fetchVideoViewCounts attaches non-enumerable .meta distinguishing missing, failed, and 429 rate-limited IDs', async () => {
  const origFetch = global.fetch;
  try {
    await withEnv({ YOUTUBE_API_KEY: 'mock-yt-key' }, async () => {
      // Partial result + deliberate miss
      global.fetch = async () => new Response(JSON.stringify({
        items: [{ id: YT_ID_1, statistics: { viewCount: '999' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      const okMap = await youtubeAdapter.fetchVideoViewCounts([YT_ID_1, YT_ID_2]);
      assert.equal(okMap.get(YT_ID_1).value, '999');
      assert.equal(okMap.has(YT_ID_2), false);
      assert.equal(okMap.meta.ok, true);
      assert.equal(okMap.meta.missingIds.has(YT_ID_2), true);
      assert.equal(okMap.meta.rateLimited, false);

      // 429 with Retry-After
      global.fetch = async () => new Response(JSON.stringify({
        error: { message: 'Quota exceeded', errors: [{ reason: 'quotaExceeded' }] },
      }), { status: 429, headers: { 'Retry-After': '75', 'Content-Type': 'application/json' } });

      const rlMap = await youtubeAdapter.fetchVideoViewCounts([YT_ID_1, YT_ID_2]);
      assert.deepEqual(rlMap, new Map(), 'non-enumerable .meta must preserve Map deepEqual compatibility');
      assert.equal(rlMap.meta.rateLimited, true);
      assert.equal(rlMap.meta.retryAfterSeconds, 75);
      assert.equal(rlMap.meta.rateLimitedIds.has(YT_ID_1), true);
      assert.equal(rlMap.meta.rateLimitedIds.has(YT_ID_2), true);
    });
  } finally {
    global.fetch = origFetch;
  }
});

test('Phase 23: soundcloudAdapter.fetchTrackPlayCounts enforces global max-3 concurrency and stops remaining batch on 429', async () => {
  const origFetch = global.fetch;
  let inFlight = 0;
  let maxObservedConcurrency = 0;
  let totalCalls = 0;
  let trip429OnCall = Infinity;

  global.fetch = async (url) => {
    totalCalls += 1;
    const callNum = totalCalls;
    inFlight += 1;
    maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight -= 1;

    if (callNum >= trip429OnCall) {
      return new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: { 'Retry-After': '50', 'Content-Type': 'application/json' },
      });
    }
    if (String(url).endsWith('/404')) {
      return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    }
    const id = String(url).split('/').pop();
    return new Response(JSON.stringify({ id: Number(id), playback_count: Number(id) * 10 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  try {
    // Two concurrent batches of 4 IDs each (8 total) must NEVER exceed 3 concurrent fetches globally
    const [m1, m2] = await Promise.all([
      soundcloudAdapter.fetchTrackPlayCounts(['101', '102', '103', '404'], { accessToken: 'mock-sc-token' }),
      soundcloudAdapter.fetchTrackPlayCounts(['201', '202', '203', '204'], { accessToken: 'mock-sc-token' }),
    ]);
    assert.ok(
      maxObservedConcurrency <= soundcloudAdapter.PLAY_COUNT_MAX_CONCURRENCY,
      `observed concurrency ${maxObservedConcurrency} exceeded cap ${soundcloudAdapter.PLAY_COUNT_MAX_CONCURRENCY}`
    );
    assert.equal(m1.get('101').value, '1010');
    assert.equal(m1.meta.missingIds.has('404'), true, '404 must be classified as deliberate miss');
    assert.equal(m1.meta.failedIds.size, 0);
    assert.equal(m2.size, 4);

    // 429 stops launching remaining batch items immediately
    totalCalls = 0;
    trip429OnCall = 1;
    const ids = ['301', '302', '303', '304', '305', '306', '307', '308', '309', '310'];
    const rlMap = await soundcloudAdapter.fetchTrackPlayCounts(ids, { accessToken: 'mock-sc-token' });
    assert.equal(rlMap.meta.rateLimited, true);
    assert.equal(rlMap.meta.retryAfterSeconds, 50);
    assert.ok(totalCalls <= 3, `must stop launching remaining IDs after 429 (made ${totalCalls} calls)`);
    assert.equal(rlMap.meta.rateLimitedIds.size, ids.length);
  } finally {
    global.fetch = origFetch;
  }
});

test('Phase 23: spotifyPlayCountAdapter separates not_found vs transient failure vs rate_limited and retains last-good on expiry', async () => {
  const originalSpawn = childProcess.spawn;
  const origDateNow = Date.now;
  let fakeNow = Date.parse('2027-01-01T15:00:00.000Z');
  Date.now = () => fakeNow;

  let spawnCount = 0;
  let nextResponse = null;
  let nextExitCode = 0;

  childProcess.spawn = (_binary, _args, _options) => {
    spawnCount += 1;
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
      const code = nextExitCode;
      if (code === 0 && nextResponse) {
        child.stdout.end(JSON.stringify(nextResponse));
      } else {
        child.stdout.end('');
      }
      child.exitCode = code;
      process.nextTick(() => child.emit('close', code, null));
    });
    return child;
  };

  const adapterPath = require.resolve('../../src/backend/providers/spotifyPlayCountAdapter');
  delete require.cache[adapterPath];
  const freshAdapter = require(adapterPath);

  try {
    await withEnv({
      SPOTIFY_SCRAPER_ENABLED: 'true',
      SPOTIFY_SCRAPER_PYTHON: 'mock-python',
    }, async () => {
      freshAdapter.resetSpotifyPlayCountCache();
      assert.ok(freshAdapter.POSITIVE_CACHE_TTL_MS >= 300_000, 'Spotify positive cache TTL must be >= 5m');

      // 1. Fresh positive + deliberate not_found miss
      nextExitCode = 0;
      nextResponse = {
        counts: { [SP_ID_1]: '88888' },
        errors: { [SP_ID_2]: 'not_found' },
        rate_limited: false,
        as_of: new Date(fakeNow).toISOString(),
      };
      const first = await freshAdapter.fetchTrackPlayCounts([SP_ID_1, SP_ID_2]);
      assert.equal(first.get(SP_ID_1).value, '88888');
      assert.equal(first.meta.statuses.get(SP_ID_1).status, 'fresh');
      assert.equal(first.meta.missingIds.has(SP_ID_2), true);
      assert.equal(first.meta.statuses.get(SP_ID_2).status, 'unavailable');
      assert.equal(first.meta.rateLimited, false);

      // 2. Advance past POSITIVE_CACHE_TTL_MS and fail transiently -> retains lastGood as 'stale'
      fakeNow += freshAdapter.POSITIVE_CACHE_TTL_MS + 1000;
      nextExitCode = 1;
      const stale = await freshAdapter.fetchTrackPlayCounts([SP_ID_1]);
      assert.equal(stale.get(SP_ID_1).value, '88888', 'lastGood must be retained on expiry + transient failure');
      assert.equal(stale.meta.statuses.get(SP_ID_1).status, 'stale');
      assert.equal(stale.meta.failedIds.has(SP_ID_1), true);

      // 3. Advance past transient backoff and hit rate_limited with custom retry_after_seconds=90 -> retains lastGood with status='rate_limited'
      fakeNow += freshAdapter.TRANSIENT_BACKOFF_BASE_MS + 10_000;
      nextExitCode = 0;
      nextResponse = {
        counts: {},
        errors: { [SP_ID_1]: 'rate_limited' },
        rate_limited: true,
        retry_after_seconds: 90,
        as_of: new Date(fakeNow).toISOString(),
      };
      const limited = await freshAdapter.fetchTrackPlayCounts([SP_ID_1]);
      assert.equal(limited.get(SP_ID_1).value, '88888', 'lastGood must be retained on expiry + 429');
      assert.equal(limited.meta.rateLimited, true);
      assert.equal(limited.meta.statuses.get(SP_ID_1).status, 'rate_limited');
      assert.ok(limited.meta.statuses.get(SP_ID_1).retry_after_seconds >= 90, 'must honor retry_after_seconds + jitter');
      const spawnsBeforeCooldownCheck = spawnCount;

      // Immediate second call during cooldown must NOT spawn
      const duringCooldown = await freshAdapter.fetchTrackPlayCounts([SP_ID_1]);
      assert.equal(spawnCount, spawnsBeforeCooldownCheck);
      assert.equal(duringCooldown.get(SP_ID_1).value, '88888');
      assert.equal(duringCooldown.meta.statuses.get(SP_ID_1).status, 'rate_limited');
    });
  } finally {
    freshAdapter.resetSpotifyPlayCountCache();
    Date.now = origDateNow;
    childProcess.spawn = originalSpawn;
    delete require.cache[adapterPath];
  }
});
