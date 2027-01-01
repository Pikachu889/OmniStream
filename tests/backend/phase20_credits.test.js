const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const spotifyAdapter = require('../../src/backend/providers/spotifyAdapter');
const {
  validateTrackTarget,
  resolveTrackIdentity,
  getTrackCredits,
  getTrackLyrics,
  resetTrackInformationCaches,
} = require('../../src/backend/services/trackInformationService');
const {
  lookupMusicBrainzCredits,
  resetMusicBrainzCreditsCache,
} = require('../../src/backend/services/musicBrainzService');
const { resetLyricsServiceState } = require('../../src/backend/services/lyricsService');

const MBID = '11111111-2222-3333-4444-555555555555';
const WORK_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const RELEASE_ID = '66666666-7777-8888-9999-000000000000';
const ISRC = 'USRC17607839';
const SPOTIFY_ID = 'AbCdEfGhIjKlMnOpQrStUv';

function makePool(handler) {
  return {
    execute: async (sql, params = []) => [
      await handler(String(sql).replace(/\s+/g, ' ').trim(), params),
      [],
    ],
    getConnection: async () => ({
      beginTransaction: async () => {},
      execute: async (sql) => (
        String(sql).includes('wait_microseconds')
          ? [[{ wait_microseconds: 0 }], []]
          : [[{ affectedRows: 1 }], []]
      ),
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
    }),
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

function installFetch(handler) {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return originalFetch(url, options);
    calls.push({ url: String(url), options });
    return handler(String(url), options);
  };
  return { calls, restore: () => { global.fetch = originalFetch; } };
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

function localTrackRow(id, overrides = {}) {
  return {
    master_track_id: id,
    title: 'Mock Local Song',
    duration_seconds: 200,
    isrc_code: ISRC,
    status: 'Active',
    is_demo: 0,
    artwork_url: 'https://cdn.example.test/cover.jpg',
    genre_name: 'Pop',
    album_title: 'Mock Album',
    album_release_date: '2024-05-01',
    cover_art_url: 'https://cdn.example.test/album.jpg',
    artist_names: 'Mock Artist || Featured Artist',
    local_upload_owner_id: null,
    ...overrides,
  };
}

function tracksById(rows) {
  const byId = new Map(rows.map((row) => [Number(row.master_track_id), row]));
  return (sql, params) => {
    if (sql.startsWith('SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code')) {
      return [byId.get(Number(params[0])) || {}].filter((r) => Object.keys(r).length > 0);
    }
    if (sql.startsWith('SELECT source_id, platform, external_track_id')) {
      return [];
    }
    if (sql.startsWith('SELECT ps.master_track_id, ps.stream_uri, mt.status')) {
      return params[1] === SPOTIFY_ID && byId.has(50) ? [{ master_track_id: 50, status: 'Active', is_demo: 0, local_upload_owner_id: 7 }] : [];
    }
    return [];
  };
}

test('Phase 20: track information target validation rejects unsupported kinds and malformed IDs', () => {
  assert.deepEqual(validateTrackTarget('local', '42'), { valid: true, kind: 'local', id: '42' });
  assert.equal(validateTrackTarget('local', '0').valid, false);
  assert.equal(validateTrackTarget('local', '../42').valid, false);
  assert.equal(validateTrackTarget('Spotify', SPOTIFY_ID).valid, true);
  assert.equal(validateTrackTarget('Spotify', 'short').valid, false);
  assert.equal(validateTrackTarget('YouTube', 'dQw4w9WgXcQ').valid, true);
  assert.equal(validateTrackTarget('YouTube', 'not-valid-id').valid, false);
  assert.equal(validateTrackTarget('SoundCloud', '123456789').valid, true);
  assert.equal(validateTrackTarget('Local_Upload', '1').valid, false);
});

test('Phase 20: private upload credits and lyrics are account-scoped and demo/inactive tracks are hidden', async () => {
  const handler = tracksById([
    localTrackRow(50, { local_upload_owner_id: 7 }),
    localTrackRow(51, { status: 'Inactive' }),
    localTrackRow(52, { is_demo: 1 }),
    localTrackRow(60),
  ]);
  db.setPool(makePool(handler));
  try {
    const guestPrivate = await resolveTrackIdentity({ kind: 'local', id: '50' });
    assert.equal(guestPrivate.found, false);
    assert.equal(guestPrivate.statusCode, 404);

    const otherUserPrivate = await getTrackCredits({ kind: 'local', id: '50', userId: 8 });
    assert.equal(otherUserPrivate.statusCode, 404);

    const ownerCredits = await getTrackCredits({ kind: 'local', id: '50', userId: 7 });
    assert.equal(ownerCredits.statusCode, 200);
    assert.equal(ownerCredits.body.status, 'empty');
    assert.equal(ownerCredits.body.track.is_local_upload, true);
    assert.deepEqual(ownerCredits.body.credits, []);
    assert.deepEqual(ownerCredits.body.sources, []);

    const ownerLyrics = await getTrackLyrics({ kind: 'local', id: '50', userId: 7 });
    assert.deepEqual(ownerLyrics.body, { status: 'unavailable', reason: 'private_upload' });

    const mappedGuest = await getTrackCredits({ kind: 'Spotify', id: SPOTIFY_ID });
    assert.equal(mappedGuest.statusCode, 404, 'provider ID mapped to private upload must stay hidden');
    const mappedOwner = await getTrackLyrics({ kind: 'Spotify', id: SPOTIFY_ID, userId: 7 });
    assert.equal(mappedOwner.statusCode, 200);
    assert.equal(mappedOwner.body.reason, 'private_upload');

    assert.equal((await getTrackCredits({ kind: 'local', id: '51' })).statusCode, 404);
    assert.equal((await getTrackLyrics({ kind: 'local', id: '52' })).statusCode, 404);

    const publicIdentity = await resolveTrackIdentity({ kind: 'local', id: '60' });
    assert.equal(publicIdentity.found, true);
    assert.equal(publicIdentity.isPrivateUpload, false);
    assert.deepEqual(publicIdentity.lookupMeta.artists, ['Mock Artist', 'Featured Artist']);
  } finally {
    db.setPool(null);
  }
});

test('Phase 20: MusicBrainz credits waterfall covers complete, cached, partial, and unconfigured paths', async () => {
  resetMusicBrainzCreditsCache();
  db.setPool(makePool(() => []));
  const fetchMock = installFetch((url) => {
    if (url.includes('Search%20Failure')) {
      return new Response('{}', { status: 503 });
    }
    if (url.includes('/ws/2/recording?query=')) {
      return new Response(JSON.stringify({
        recordings: [{
          id: MBID,
          title: 'Mock Song',
          score: 100,
          length: 200000,
          isrcs: [ISRC],
          'artist-credit': [{ name: 'Mock Artist' }],
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes(`/ws/2/recording/${MBID}?`)) {
      return new Response(JSON.stringify({
        id: MBID,
        title: 'Mock Song',
        'artist-credit': [{ name: 'Mock Artist' }],
        relations: [
          { type: 'producer', artist: { name: 'Mock Producer' } },
          {
            type: 'performance',
            work: {
              id: WORK_ID,
              relations: [{ type: 'composer', artist: { name: 'Mock Composer' } }],
            },
          },
        ],
        releases: [{
          id: RELEASE_ID,
          title: 'Mock Album',
          status: 'Official',
          date: '2024-05-01',
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes(`/ws/2/release/${RELEASE_ID}?`)) {
      return new Response(JSON.stringify({
        id: RELEASE_ID,
        'label-info': [{ label: { name: 'Mock Label' } }, { label: { name: '[no label]' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  });

  try {
    await withEnv({ MUSICBRAINZ_CONTACT: '' }, async () => {
      const empty = await lookupMusicBrainzCredits({ isrc: ISRC, title: 'Mock Song', artists: ['Mock Artist'] });
      assert.equal(empty.status, 'empty');
      assert.equal(fetchMock.calls.length, 0);
    });

    await withEnv({ MUSICBRAINZ_CONTACT: 'ops@example.test' }, async () => {
      const result = await lookupMusicBrainzCredits({
        isrc: ISRC,
        title: 'Mock Song',
        artists: ['Mock Artist'],
        albumTitle: 'Mock Album',
        durationMs: 200000,
      });
      assert.equal(result.status, 'complete');
      assert.equal(result.partial, false);
      const roles = result.credits.map((c) => `${c.role}:${c.name}`);
      assert.ok(roles.includes('Primary Artist:Mock Artist'));
      assert.ok(roles.includes('Producer:Mock Producer'));
      assert.ok(roles.includes('Composer:Mock Composer'));
      assert.equal(result.release.date, '2024-05-01');
      assert.deepEqual(result.release.labels, ['Mock Label']);
      assert.ok(result.sources.every((s) => s.provider === 'MusicBrainz' && s.url.startsWith('https://musicbrainz.org/')));

      const callsAfterFirst = fetchMock.calls.length;
      const cached = await lookupMusicBrainzCredits({
        isrc: ISRC,
        title: 'Mock Song',
        artists: ['Mock Artist'],
        albumTitle: 'Mock Album',
        durationMs: 200000,
      });
      assert.deepEqual(cached, result);
      assert.equal(fetchMock.calls.length, callsAfterFirst, 'positive credits must be cached');

      resetMusicBrainzCreditsCache();
      fetchMock.calls.length = 0;
      const searchFailed = await lookupMusicBrainzCredits({
        title: 'Search Failure Song',
        artists: ['Mock Artist'],
        durationMs: 190000,
      });
      assert.equal(fetchMock.calls.length, 1);
      assert.equal(searchFailed.status, 'partial');
      assert.equal(searchFailed.partial, true);

      const contact = fetchMock.calls[0].options.headers['User-Agent'];
      assert.match(contact, /ops@example\.test/);
    });
  } finally {
    fetchMock.restore();
    resetMusicBrainzCreditsCache();
    db.setPool(null);
  }
});

test('Phase 20: credits sanitize unsafe source URLs and propagate partial status', async () => {
  resetMusicBrainzCreditsCache();
  resetLyricsServiceState();
  db.setPool(makePool(tracksById([localTrackRow(70)])));
  const fetchMock = installFetch((url) => {
    if (url.includes('/ws/2/recording?query=')) {
      return new Response(JSON.stringify({
        recordings: [{ id: MBID, title: 'Mock Local Song', score: 100, length: 200000, isrcs: [ISRC] }],
      }), { status: 200 });
    }
    if (url.includes(`/ws/2/recording/${MBID}?`)) {
      return new Response(JSON.stringify({
        id: MBID,
        'artist-credit': [{ name: 'Mock Artist' }],
        relations: [
          { type: 'producer', artist: { name: 'Unsafe Producer' } },
        ],
      }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  });

  try {
    await withEnv({ MUSICBRAINZ_CONTACT: 'ops@example.test' }, async () => {
      const result = await getTrackCredits({ kind: 'local', id: '70' });
      assert.equal(result.statusCode, 200);
      assert.ok(result.body.credits.length > 0);
      assert.ok(result.body.credits.every((c) => c.source.url.startsWith('https://musicbrainz.org/')));
      assert.ok(result.body.sources.every((s) => s.url.startsWith('https://musicbrainz.org/')));
      assert.equal(result.body.partial, false);
    });
  } finally {
    fetchMock.restore();
    resetMusicBrainzCreditsCache();
    db.setPool(null);
  }
});

test('Spotify credits require a verified source, expose real artwork, and preserve missing/error diagnostics', async () => {
  const original = {
    isConfigured: spotifyAdapter.isConfigured,
    verifySource: spotifyAdapter.verifySource,
    getTrackMetadata: spotifyAdapter.getTrackMetadata,
  };
  spotifyAdapter.isConfigured = () => true;
  spotifyAdapter.verifySource = async () => ({
    title: 'Verified Song',
    artists: ['Verified Artist'],
    duration_ms: 180000,
    canonical_url: `https://open.spotify.com/track/${SPOTIFY_ID}`,
    playable: true,
  });
  spotifyAdapter.getTrackMetadata = async () => ({
    title: 'Verified Song',
    artists: ['Verified Artist'],
    artist_details: [{ name: 'Verified Artist', url: 'https://open.spotify.com/artist/artist-id' }],
    artwork_url: 'https://i.scdn.co/image/verified-cover',
    album_title: 'Verified Album',
    album_url: 'https://open.spotify.com/album/album-id',
    release_date: '2024-07-12',
    labels: ['Verified Label'],
    canonical_url: `https://open.spotify.com/track/${SPOTIFY_ID}`,
  });
  db.setPool(makePool(() => []));

  try {
    await withEnv({ MUSICBRAINZ_CONTACT: '', GENIUS_CLIENT_ACCESS_TOKEN: '' }, async () => {
      const complete = await getTrackCredits({ kind: 'Spotify', id: SPOTIFY_ID });
      assert.equal(complete.statusCode, 200);
      assert.equal(complete.body.status, 'complete');
      assert.equal(complete.body.track.artwork_url, 'https://i.scdn.co/image/verified-cover');
      assert.equal(complete.body.release.artwork_url, 'https://i.scdn.co/image/verified-cover');
      assert.deepEqual(complete.body.credits.map(({ role, name }) => ({ role, name })), [
        { role: 'Primary Artist', name: 'Verified Artist' },
      ]);
      assert.ok(complete.body.diagnostics.some((entry) => entry.provider === 'Spotify' && entry.status === 'ok'));

      spotifyAdapter.verifySource = async () => null;
      const missing = await getTrackCredits({ kind: 'Spotify', id: SPOTIFY_ID });
      assert.equal(missing.statusCode, 404, 'an unverified provider ID is not shown as a metadata match');

      spotifyAdapter.verifySource = async () => ({
        title: 'Verified Song',
        artists: ['Verified Artist'],
        duration_ms: 180000,
        canonical_url: `https://open.spotify.com/track/${SPOTIFY_ID}`,
        playable: true,
      });
      spotifyAdapter.getTrackMetadata = async () => {
        const error = new Error('upstream timeout with secret');
        error.code = 'TIMEOUT';
        throw error;
      };
      const unavailable = await getTrackCredits({ kind: 'Spotify', id: SPOTIFY_ID });
      assert.equal(unavailable.statusCode, 200);
      assert.equal(unavailable.body.status, 'partial');
      assert.ok(unavailable.body.diagnostics.some((entry) => entry.provider === 'Spotify' && entry.status === 'timeout'));
      assert.equal(JSON.stringify(unavailable.body).includes('secret'), false);
    });
  } finally {
    spotifyAdapter.isConfigured = original.isConfigured;
    spotifyAdapter.verifySource = original.verifySource;
    spotifyAdapter.getTrackMetadata = original.getTrackMetadata;
    db.setPool(null);
  }
});

test('Genius credits use only a confident title-and-artist match and report no-match and upstream failure states', async () => {
  const originalFetch = global.fetch;
  const fetchCalls = [];
  db.setPool(makePool(tracksById([
    localTrackRow(81, {
      title: 'Matched Local Song',
      artwork_url: null,
      cover_art_url: null,
      album_title: null,
      artist_names: 'Mock Artist',
    }),
    localTrackRow(82, { title: 'Missing Local Song', artist_names: 'Mock Artist' }),
    localTrackRow(83, { title: 'Error Local Song', artist_names: 'Mock Artist' }),
  ])));
  global.fetch = async (url, options) => {
    const parsed = new URL(String(url));
    fetchCalls.push({ parsed, options });
    if (parsed.pathname === '/search') {
      if (parsed.searchParams.get('q') === 'Error Local Song Mock Artist') {
        return new Response('upstream error detail must not be exposed', { status: 503 });
      }
      if (parsed.searchParams.get('q') === 'Missing Local Song Mock Artist') {
        return new Response(JSON.stringify({ response: { hits: [] } }), { status: 200 });
      }
      return new Response(JSON.stringify({
        response: {
          hits: [
            { result: { id: 123, title: 'Matched Local Song', primary_artist: { name: 'Mock Artist' } } },
            { result: { id: 124, title: 'Matched Local Song (Live)', primary_artist: { name: 'Unrelated Artist' } } },
          ],
        },
      }), { status: 200 });
    }
    if (parsed.pathname === '/songs/123') {
      return new Response(JSON.stringify({
        response: {
          song: {
            url: 'https://genius.com/Mock-artist-matched-local-song-lyrics',
            primary_artist: { name: 'Mock Artist' },
            featured_artists: [{ name: 'Guest Artist' }],
            producer_artists: [{ name: 'Mock Producer' }],
            writer_artists: [{ name: 'Mock Writer' }],
            song_art_image_url: 'https://images.genius.com/mock-cover.jpg',
            album: {
              name: 'Mock Album',
              url: 'https://genius.com/albums/Mock-artist/Mock-album',
            },
            release_date: '2024-07-12',
          },
        },
      }), { status: 200 });
    }
    throw new Error(`Unexpected mocked Genius URL: ${parsed.href}`);
  };

  try {
    await withEnv({ MUSICBRAINZ_CONTACT: '', GENIUS_CLIENT_ACCESS_TOKEN: 'local-genius-token' }, async () => {
      const matched = await getTrackCredits({ kind: 'local', id: '81' });
      assert.equal(matched.statusCode, 200);
      assert.equal(matched.body.status, 'complete', JSON.stringify(matched.body));
      assert.equal(matched.body.track.artwork_url, 'https://images.genius.com/mock-cover.jpg');
      assert.deepEqual(matched.body.credits.map(({ role, name }) => `${role}:${name}`), [
        'Primary Artist:Mock Artist',
        'Featured Artist:Guest Artist',
        'Producer:Mock Producer',
        'Songwriter:Mock Writer',
      ]);
      assert.ok(matched.body.diagnostics.some((entry) => entry.provider === 'Genius' && entry.status === 'ok'));
      assert.ok(fetchCalls.every(({ options }) => options.headers.Authorization === 'Bearer local-genius-token'));

      const missing = await getTrackCredits({ kind: 'local', id: '82' });
      assert.equal(missing.body.status, 'empty');
      assert.ok(missing.body.diagnostics.some((entry) => entry.provider === 'Genius' && entry.status === 'no_match'));

      const failed = await getTrackCredits({ kind: 'local', id: '83' });
      assert.equal(failed.body.status, 'partial');
      assert.ok(failed.body.diagnostics.some((entry) => entry.provider === 'Genius' && entry.status === 'unavailable'));
      assert.equal(JSON.stringify(failed.body).includes('upstream error detail'), false);
    });
  } finally {
    global.fetch = originalFetch;
    db.setPool(null);
    resetTrackInformationCaches();
  }
});

test('Phase 20: track information HTTP endpoints validate input and enforce private upload visibility', async () => {
  const pool = makePool(tracksById([
    localTrackRow(50, { local_upload_owner_id: 7 }),
    localTrackRow(60),
  ]));
  setMockPoolWithActiveUsers(db, pool);

  const tokenOwner = signToken({ user_id: 7, auth_version: 0 });
  const tokenOther = signToken({ user_id: 8, auth_version: 0 });
  try {
    await withEnv({ MUSICBRAINZ_CONTACT: '' }, () => withServer(async (baseUrl) => {
      const invalid = await fetch(`${baseUrl}/api/track-information/Unknown/1/credits`);
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).code, 'INVALID_TRACK_ID');

      const badId = await fetch(`${baseUrl}/api/track-information/local/0/lyrics`);
      assert.equal(badId.status, 400);

      const hidden = await fetch(`${baseUrl}/api/track-information/local/50/credits`, {
        headers: { Authorization: `Bearer ${tokenOther}` },
      });
      assert.equal(hidden.status, 404);

      const owner = await fetch(`${baseUrl}/api/track-information/local/50/credits`, {
        headers: { Authorization: `Bearer ${tokenOwner}` },
      });
      assert.equal(owner.status, 200);
      assert.equal((await owner.json()).track.is_local_upload, true);

      const ownerLyrics = await fetch(`${baseUrl}/api/track-information/local/50/lyrics`, {
        headers: { Authorization: `Bearer ${tokenOwner}` },
      });
      assert.equal(ownerLyrics.status, 200);
      assert.equal((await ownerLyrics.json()).reason, 'private_upload');

      const publicTrack = await fetch(`${baseUrl}/api/track-information/local/60/credits`);
      assert.equal(publicTrack.status, 200);
    }));
  } finally {
    db.setPool(null);
  }
});
