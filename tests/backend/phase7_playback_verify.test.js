const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { resetDsaRegistry } = require('../../src/backend/services/dsaRegistry');
const { buildPlaybackMetadata } = require('../../src/backend/services/playbackResolver');

test('Phase 7: buildPlaybackMetadata validates real IDs and flags demo IDs as embed_valid=false', () => {
  const demoYt = buildPlaybackMetadata({
    platform: 'YouTube',
    external_track_id: 'yt_001',
    stream_uri: 'https://www.youtube.com/watch?v=yt_001',
  });
  assert.equal(demoYt.embed_valid, false);
  assert.equal(demoYt.embed_url, null);

  const realYt = buildPlaybackMetadata({
    platform: 'YouTube',
    external_track_id: 'dQw4w9WgXcQ',
    stream_uri: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
  });
  assert.equal(realYt.adapter_type, 'youtube_iframe');
  assert.equal(realYt.embed_valid, true);
  assert.equal(realYt.embed_url, 'https://www.youtube.com/embed/dQw4w9WgXcQ');

  const realSp = buildPlaybackMetadata({
    platform: 'Spotify',
    external_track_id: '4uLU6hMCjMI75M1A2tKUQC',
    stream_uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
  });
  assert.equal(realSp.adapter_type, 'spotify_embed');
  assert.equal(realSp.embed_valid, true);

  const realSc = buildPlaybackMetadata({
    platform: 'SoundCloud',
    external_track_id: '123456',
    stream_uri: 'https://soundcloud.com/omnistream/track-001',
  });
  assert.equal(realSc.adapter_type, 'soundcloud_widget');
  assert.equal(realSc.embed_valid, true);
  assert.ok(realSc.embed_url.startsWith('https://w.soundcloud.com/player/?url='));
});

test('Phase 7: POST /api/tracks/:id/verify updates availability and rejects low-confidence fallbacks', async () => {
  resetDsaRegistry();
  const availabilityUpdates = [];

  setMockPoolWithActiveUsers(db, {
    execute: async (sql, params = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('SELECT source_id, master_track_id, platform, external_track_id, stream_uri')) {
        return [
          [
            {
              source_id: 10,
              master_track_id: 5,
              platform: 'YouTube',
              external_track_id: 'dQw4w9WgXcQ',
              stream_uri: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
              is_available: 1,
            },
            {
              source_id: 11,
              master_track_id: 5,
              platform: 'Spotify',
              external_track_id: '4uLU6hMCjMI75M1A2tKUQC',
              stream_uri: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
              is_available: 1,
            },
          ],
          [],
        ];
      }
      if (q.includes("SELECT 1 FROM Users WHERE user_id = ? AND role = 'Admin' AND account_status = 'Active'")) {
        return params[0] === 5 ? [[{ 1: 1 }], []] : [[], []];
      }
      if (q.startsWith('UPDATE Platform_Sources SET is_available')) {
        availabilityUpdates.push({ source_id: params[2], is_available: params[0] });
        return [{ affectedRows: 1 }, []];
      }
      if (q.includes('SELECT match_confidence FROM Track_Fallbacks')) {
        return [[{ match_confidence: 60.0 }], []];
      }
      return [[], []];
    },
    query: async (sql) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.startsWith('CALL sp_resolve_track_stream')) {
        return [
          [
            [
              {
                source_id: 12,
                master_track_id: 99,
                platform: 'SoundCloud',
                external_track_id: 'sc_99',
                stream_uri: 'https://soundcloud.com/omnistream/track-99',
                fallback_triggered: 1,
                requested_source_id: 9,
              },
            ],
          ],
          [],
        ];
      }
      return [[], []];
    },
  });

  const prevEnv = {
    ytKey: process.env.YOUTUBE_API_KEY,
    spId: process.env.SPOTIFY_CLIENT_ID,
    spSec: process.env.SPOTIFY_CLIENT_SECRET,
    spRed: process.env.SPOTIFY_REDIRECT_URI,
  };
  process.env.YOUTUBE_API_KEY = 'yt_key';
  process.env.SPOTIFY_CLIENT_ID = 'sp_id';
  process.env.SPOTIFY_CLIENT_SECRET = 'sp_sec';
  process.env.SPOTIFY_REDIRECT_URI = 'http://localhost:3001/api/auth/Spotify/callback';

  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1:')) return originalFetch(url, opts);
    if (u.startsWith('https://www.googleapis.com/youtube/v3/videos')) {
      return new Response(
        JSON.stringify({
          items: [{ id: 'dQw4w9WgXcQ', status: { privacyStatus: 'public', embeddable: false } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u === 'https://accounts.spotify.com/api/token') {
      return new Response(JSON.stringify({ access_token: 'sp_tok', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.startsWith('https://api.spotify.com/v1/tracks/')) {
      return new Response(JSON.stringify({ id: '4uLU6hMCjMI75M1A2tKUQC', is_playable: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const adminToken = signToken({ user_id: 5, username: 'admin_sys', role: 'Admin' });
    const verifyRes = await originalFetch(`${baseUrl}/api/tracks/5/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(verifyRes.status, 200);
    const verifyBody = await verifyRes.json();
    assert.equal(verifyBody.sources[0].playable, false);
    assert.match(verifyBody.sources[0].reason, /embedding disabled/i);
    assert.equal(verifyBody.sources[1].playable, true);
    assert.deepEqual(availabilityUpdates, [
      { source_id: 10, is_available: false },
      { source_id: 11, is_available: true },
    ]);

    const lowConfRes = await originalFetch(`${baseUrl}/api/tracks/99/stream?platform=Spotify`);
    assert.equal(lowConfRes.status, 409);
  } finally {
    global.fetch = originalFetch;
    await new Promise((resolve) => server.close(resolve));
    if (prevEnv.ytKey === undefined) delete process.env.YOUTUBE_API_KEY;
    else process.env.YOUTUBE_API_KEY = prevEnv.ytKey;
    if (prevEnv.spId === undefined) delete process.env.SPOTIFY_CLIENT_ID;
    else process.env.SPOTIFY_CLIENT_ID = prevEnv.spId;
    if (prevEnv.spSec === undefined) delete process.env.SPOTIFY_CLIENT_SECRET;
    else process.env.SPOTIFY_CLIENT_SECRET = prevEnv.spSec;
    if (prevEnv.spRed === undefined) delete process.env.SPOTIFY_REDIRECT_URI;
    else process.env.SPOTIFY_REDIRECT_URI = prevEnv.spRed;
  }
});
