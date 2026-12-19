const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const { resetDsaRegistry } = require('../../src/backend/services/dsaRegistry');

test('Phase 6: GET /api/catalog/search combines local + live providers, handles partial outages, and caches', async () => {
  resetDsaRegistry();

  setMockPoolWithActiveUsers(db, {
    execute: async (sql) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('FROM Master_Tracks mt') && !q.includes('LIKE ?')) {
        return [
          [
            {
              master_track_id: 1,
              title: 'Neon Boulevard',
              duration_seconds: 214,
              genre_name: 'Synthwave',
              artists: 'Neon Horizon',
            },
          ],
          [],
        ];
      }
      if (q.includes('mt.title LIKE ? OR a.name LIKE ?')) {
        return [
          [
            {
              master_track_id: 1,
              title: 'Neon Boulevard',
              duration_seconds: 214,
              genre_name: 'Synthwave',
              artists: 'Neon Horizon',
            },
          ],
          [],
        ];
      }
      return [[], []];
    },
  });

  const prevEnv = {
    spId: process.env.SPOTIFY_CLIENT_ID,
    spSec: process.env.SPOTIFY_CLIENT_SECRET,
    spRed: process.env.SPOTIFY_REDIRECT_URI,
    scId: process.env.SOUNDCLOUD_CLIENT_ID,
    scSec: process.env.SOUNDCLOUD_CLIENT_SECRET,
    scRed: process.env.SOUNDCLOUD_REDIRECT_URI,
    ytKey: process.env.YOUTUBE_API_KEY,
  };

  process.env.SPOTIFY_CLIENT_ID = 'sp_id';
  process.env.SPOTIFY_CLIENT_SECRET = 'sp_sec';
  process.env.SPOTIFY_REDIRECT_URI = 'http://localhost:3001/api/auth/Spotify/callback';
  process.env.SOUNDCLOUD_CLIENT_ID = 'sc_id';
  process.env.SOUNDCLOUD_CLIENT_SECRET = 'sc_sec';
  process.env.SOUNDCLOUD_REDIRECT_URI = 'http://localhost:3001/api/auth/SoundCloud/callback';
  process.env.YOUTUBE_API_KEY = 'yt_key';

  let providerCalls = 0;
  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1:')) {
      return originalFetch(url, opts);
    }
    providerCalls += 1;

    if (u === 'https://accounts.spotify.com/api/token') {
      return new Response(JSON.stringify({ access_token: 'sp_app_tok', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.startsWith('https://api.spotify.com/v1/search')) {
      return new Response(
        JSON.stringify({
          tracks: {
            items: [
              {
                id: 'sp_live_1',
                name: 'Neon Drive',
                artists: [{ name: 'Kavinsky' }],
                duration_ms: 258000,
                external_ids: { isrc: 'FR12345' },
                album: { images: [{ url: 'https://i.scdn.co/image/1.jpg' }] },
                external_urls: { spotify: 'https://open.spotify.com/track/sp_live_1' },
                is_playable: true,
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.startsWith('https://www.googleapis.com/youtube/v3/search')) {
      return new Response(
        JSON.stringify({ items: [{ id: { videoId: 'yt_vid_99' } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.startsWith('https://www.googleapis.com/youtube/v3/videos')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'yt_vid_99',
              snippet: {
                title: 'Neon Drive (Official Audio)',
                channelTitle: 'KavinskyVEVO',
                thumbnails: { medium: { url: 'https://i.ytimg.com/vi/yt_vid_99/mqdefault.jpg' } },
              },
              contentDetails: { duration: 'PT4M18S' },
              status: { embeddable: true, privacyStatus: 'public' },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u === 'https://secure.soundcloud.com/oauth/token') {
      return new Response(JSON.stringify({ access_token: 'sc_app_tok', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.startsWith('https://api.soundcloud.com/tracks')) {
      // Simulate SoundCloud 429 rate limit to verify partial failure resilience
      return new Response(JSON.stringify({ error: 'rate_limit' }), {
        status: 429,
        headers: { 'Retry-After': '45', 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const res1 = await originalFetch(`${baseUrl}/api/catalog/search?q=Neon&limit=5`);
    assert.equal(res1.status, 200);
    const body1 = await res1.json();

    assert.equal(body1.cached, false);
    assert.equal(body1.local_results.length, 0, 'anonymous search must not expose another account\'s library');

    assert.equal(body1.provider_results.length, 2);
    const sp = body1.provider_results.find((r) => r.provider === 'Spotify');
    const yt = body1.provider_results.find((r) => r.provider === 'YouTube');
    assert.equal(sp.canonical_url, 'https://open.spotify.com/track/sp_live_1');
    assert.equal(sp.embed_url, 'https://open.spotify.com/embed/track/sp_live_1');
    assert.equal(yt.duration_ms, 258000);
    assert.equal(yt.embed_url, 'https://www.youtube.com/embed/yt_vid_99');

    assert.equal(body1.provider_status.Spotify.status, 'ok');
    assert.equal(body1.provider_status.YouTube.status, 'ok');
    assert.equal(body1.provider_status.SoundCloud.status, 'rate_limited');
    assert.equal(body1.provider_status.SoundCloud.retry_after_seconds, 45);

    const callsAfterFirst = providerCalls;
    const res2 = await originalFetch(`${baseUrl}/api/catalog/search?q=Neon&limit=5`);
    const body2 = await res2.json();
    assert.equal(body2.cached, true);
    assert.equal(providerCalls, callsAfterFirst);
  } finally {
    global.fetch = originalFetch;
    await new Promise((resolve) => server.close(resolve));
    Object.entries(prevEnv).forEach(([k, v]) => {
      const map = {
        spId: 'SPOTIFY_CLIENT_ID',
        spSec: 'SPOTIFY_CLIENT_SECRET',
        spRed: 'SPOTIFY_REDIRECT_URI',
        scId: 'SOUNDCLOUD_CLIENT_ID',
        scSec: 'SOUNDCLOUD_CLIENT_SECRET',
        scRed: 'SOUNDCLOUD_REDIRECT_URI',
        ytKey: 'YOUTUBE_API_KEY',
      };
      if (v === undefined) delete process.env[map[k]];
      else process.env[map[k]] = v;
    });
  }
});

test('GET /api/catalog/artists includes artists from the global MusicBrainz catalog', async () => {
  setMockPoolWithActiveUsers(db, {
    execute: async (sql, params = []) => {
      const query = sql.replace(/\s+/g, ' ').trim();
      if (query.includes('FROM Artists') && query.includes('WHERE ? =')) {
        return params[0] === 'Pinegrove'
          ? [[{ artist_id: 7, name: 'Pinegrove', image_url: null }], []]
          : [[], []];
      }
      if (query.includes('FROM Artists WHERE LOWER(name) = LOWER(?)')) return [[], []];
      if (query.startsWith('INSERT INTO Artists')) return [{ insertId: 29 }, []];
      throw new Error(`Unexpected database query: ${query}`);
    },
    getConnection: async () => ({
      execute: async (sql) => {
        if (sql.includes('UPDATE MusicBrainz_Rate_Limit')) return [[], []];
        if (sql.includes('SELECT GREATEST(TIMESTAMPDIFF')) return [[{ wait_microseconds: 0 }], []];
        throw new Error(`Unexpected rate-limit query: ${sql}`);
      },
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
    }),
  });

  const originalFetch = global.fetch;
  let musicBrainzUrl = '';
  global.fetch = async (url, options) => {
    const target = String(url);
    if (target.startsWith('http://127.0.0.1:')) return originalFetch(url, options);
    musicBrainzUrl = target;
    if (new URL(target).searchParams.get('query') === 'artist:"Pinegrove"') {
      return new Response('{}', { status: 503 });
    }
    return new Response(JSON.stringify({
      artists: [{ id: 'mbid-bayaan', name: 'Bayaan', score: 100 }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const response = await originalFetch(`${baseUrl}/api/catalog/artists?q=Bayaan&limit=15`);
    assert.equal(response.status, 200);
    const body = await response.json();

    assert.equal(body.global_search_status, 'available');
    assert.deepEqual(body.artists, [{ artist_id: 29, name: 'Bayaan', image_url: null }]);
    assert.equal(new URL(musicBrainzUrl).pathname, '/ws/2/artist');
    assert.equal(new URL(musicBrainzUrl).searchParams.get('query'), 'artist:"Bayaan"');

    const fallbackResponse = await originalFetch(`${baseUrl}/api/catalog/artists?q=Pinegrove&limit=15`);
    const fallbackBody = await fallbackResponse.json();
    assert.equal(fallbackBody.global_search_status, 'unavailable');
    assert.deepEqual(fallbackBody.artists, [{ artist_id: 7, name: 'Pinegrove', image_url: null }]);
  } finally {
    global.fetch = originalFetch;
    await new Promise((resolve) => server.close(resolve));
  }
});
