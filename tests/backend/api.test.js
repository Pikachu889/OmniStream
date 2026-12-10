const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { resetDsaRegistry } = require('../../src/backend/services/dsaRegistry');

function createMockPool() {
  const state = {
    users: [],
    nextUserId: 10,
    nextPlaylistId: 50,
    nextTrackId: 100,
    syncLogs: [],
    commits: 0,
    rollbacks: 0,
    streamCalls: 0,
  };

  async function handleQuery(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();

    if (q.startsWith('INSERT INTO Users')) {
      const [username, email, password_hash, role] = params;
      if (state.users.some((u) => u.email === email || u.username === username)) {
        const err = new Error('Duplicate');
        err.code = 'ER_DUP_ENTRY';
        throw err;
      }
      const user = {
        user_id: state.nextUserId++,
        username,
        email,
        password_hash,
        role,
        account_status: 'Active',
      };
      state.users.push(user);
      return [{ insertId: user.user_id }, []];
    }

    if (q.includes('FROM Users WHERE email = ?')) {
      const found = state.users.filter((u) => u.email === params[0]);
      return [found, []];
    }

    if (q.includes('INSERT INTO Connected_Accounts')) {
      return [{ affectedRows: 1 }, []];
    }

    if (q.startsWith('CALL sp_resolve_track_stream')) {
      state.streamCalls += 1;
      const [trackId] = params;
      if (trackId === 2) {
        return [
          [
            [
              {
                source_id: 6,
                master_track_id: 2,
                platform: 'SoundCloud',
                external_track_id: 'sc_002',
                stream_uri: 'https://soundcloud.com/omnistream/track-002',
                fallback_triggered: 1,
                requested_source_id: 4,
              },
            ],
          ],
          [],
        ];
      }
      return [[[]], []];
    }

    if (q.startsWith('UPDATE Platform_Sources SET is_available')) {
      return [{ affectedRows: 1 }, []];
    }

    if (q.includes('FROM Master_Tracks mt') && q.includes('GROUP BY mt.master_track_id') && !q.includes('LIKE ?')) {
      return [
        [
          { master_track_id: 1, title: 'Neon Boulevard', duration_seconds: 214, genre_name: 'Synthwave', artists: 'Neon Horizon' },
          { master_track_id: 2, title: 'Laser Rain', duration_seconds: 198, genre_name: 'Synthwave', artists: 'Neon Horizon' },
        ],
        [],
      ];
    }

    if (q.includes('mt.title LIKE ? OR a.name LIKE ?')) {
      return [
        [{ master_track_id: 1, title: 'Neon Boulevard', duration_seconds: 214, genre_name: 'Synthwave', artists: 'Neon Horizon' }],
        [],
      ];
    }

    if (q.includes('WHERE user_id IN (?, ?) AND account_status')) {
      return [
        [
          { user_id: params[0], username: 'ali_dev' },
          { user_id: params[1], username: 'sara_dev' },
        ],
        [],
      ];
    }

    if (q.includes('FROM Listening_History') && q.includes('UNION ALL')) {
      return [
        [
          { user_id: 1, trackId: 1, weight: 2 },
          { user_id: 2, trackId: 1, weight: 3 },
        ],
        [],
      ];
    }

    if (q.includes('mt.master_track_id AS trackId, mt.genre_id AS genreId')) {
      return [[{ trackId: 1, genreId: 1 }], []];
    }

    if (q.startsWith('INSERT INTO Playlists')) {
      return [{ insertId: state.nextPlaylistId++ }, []];
    }

    if (q.startsWith('INSERT INTO Playlist_Collaborators') || q.startsWith('INSERT INTO Playlist_Tracks')) {
      return [{ affectedRows: 1 }, []];
    }

    if (q.includes('FROM Playlist_Tracks pt') && q.includes('WHERE pt.playlist_id = ?')) {
      return [[{ order_index: 1, master_track_id: 1, title: 'Neon Boulevard', duration_seconds: 214 }], []];
    }

    if (q.includes('SELECT user_id FROM Users WHERE user_id = ?')) {
      return [[{ user_id: params[0] }], []];
    }

    if (q.includes('SELECT master_track_id FROM Platform_Sources')) {
      return [[], []];
    }

    if (q.startsWith('INSERT INTO Master_Tracks')) {
      return [{ insertId: state.nextTrackId++ }, []];
    }

    if (q.startsWith('INSERT INTO Platform_Sources') || q.startsWith('INSERT IGNORE INTO User_Saved_Tracks') || q.startsWith('UPDATE Connected_Accounts')) {
      return [{ affectedRows: 1 }, []];
    }

    if (q.startsWith('INSERT INTO Sync_Logs')) {
      state.syncLogs.push(params);
      return [{ insertId: state.syncLogs.length }, []];
    }

    return [[], []];
  }

  const mockConnection = {
    execute: handleQuery,
    query: handleQuery,
    beginTransaction: async () => {},
    commit: async () => {
      state.commits += 1;
    },
    rollback: async () => {
      state.rollbacks += 1;
    },
    release: () => {},
  };

  return {
    state,
    execute: handleQuery,
    query: handleQuery,
    getConnection: async () => mockConnection,
  };
}

let server;
let baseUrl;
let mockPool;

test.before(async () => {
  resetDsaRegistry();
  mockPool = createMockPool();
  db.setPool(mockPool);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('API: health check', async () => {
  const res = await fetch(`${baseUrl}/api/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'ok');
});

test('API: register, login, and OAuth returns 503 when provider is unconfigured', async () => {
  const prevId = process.env.SPOTIFY_CLIENT_ID;
  const prevSecret = process.env.SPOTIFY_CLIENT_SECRET;
  delete process.env.SPOTIFY_CLIENT_ID;
  delete process.env.SPOTIFY_CLIENT_SECRET;

  try {
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'tester', email: 'tester@omni.edu', password: 'password123' }),
    });
    assert.equal(regRes.status, 201);
    const regBody = await regRes.json();
    assert.ok(regBody.token);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@omni.edu', password: 'password123' }),
    });
    assert.equal(loginRes.status, 200);
    const loginBody = await loginRes.json();

    const authUrlRes = await fetch(`${baseUrl}/api/auth/Spotify`, {
      headers: { Authorization: `Bearer ${loginBody.token}` },
    });
    assert.equal(authUrlRes.status, 503);
    const authUrlBody = await authUrlRes.json();
    assert.equal(authUrlBody.code, 'NOT_CONFIGURED');
  } finally {
    if (prevId !== undefined) process.env.SPOTIFY_CLIENT_ID = prevId;
    if (prevSecret !== undefined) process.env.SPOTIFY_CLIENT_SECRET = prevSecret;
  }
});

test('API: stream fallback resolution + LRUCache hit + invalidation', async () => {
  const r1 = await fetch(`${baseUrl}/api/tracks/2/stream?platform=Spotify`);
  assert.equal(r1.status, 200);
  const b1 = await r1.json();
  assert.equal(b1.platform, 'SoundCloud');
  assert.equal(b1.fallback_triggered, true);
  assert.equal(b1.cached, false);
  assert.equal(mockPool.state.streamCalls, 1);

  const r2 = await fetch(`${baseUrl}/api/tracks/2/stream?platform=Spotify`);
  assert.equal(r2.status, 200);
  const b2 = await r2.json();
  assert.equal(b2.cached, true);
  assert.equal(mockPool.state.streamCalls, 1);

  const adminToken = signToken({ user_id: 5, username: 'admin_sys', role: 'Admin' });
  const patchRes = await fetch(`${baseUrl}/api/tracks/2/sources/4/availability`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ is_available: true }),
  });
  assert.equal(patchRes.status, 200);

  const r3 = await fetch(`${baseUrl}/api/tracks/2/stream?platform=Spotify`);
  const b3 = await r3.json();
  assert.equal(b3.cached, false);
  assert.equal(mockPool.state.streamCalls, 2);
});

test('API: search uses Trie fuzzy match + DB fallback', async () => {
  const res = await fetch(`${baseUrl}/api/search?q=Neom`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.suggestions[0].title, 'Neon Boulevard');
  assert.equal(body.results[0].master_track_id, 1);
});

test('API: blend creates playlist in transaction', async () => {
  const commitsBefore = mockPool.state.commits;
  const userToken = signToken({ user_id: 1, username: 'ali_dev', role: 'Creator' });
  const res = await fetch(`${baseUrl}/api/playlists/blend`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
    body: JSON.stringify({ userIds: [1, 2], limit: 5 }),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.playlist_type, 'Blend');
  assert.equal(body.tracks.length, 1);
  assert.equal(mockPool.state.commits, commitsBefore + 1);
});

test('API: legacy sync import is retired (410 Gone)', async () => {
  const userToken = signToken({ user_id: 1, username: 'ali_dev', role: 'Creator' });
  const res = await fetch(`${baseUrl}/api/sync/import`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userToken}` },
    body: JSON.stringify({
      platform: 'Spotify',
      tracks: [
        {
          title: 'Imported Track',
          duration_seconds: 200,
          external_track_id: 'sp_imp_1',
          stream_uri: 'spotify:track:sp_imp_1',
        },
      ],
    }),
  });
  assert.equal(res.status, 410);
});
