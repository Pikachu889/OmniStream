const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { encryptToken } = require('../../src/backend/services/tokenCrypto');

test('Phase 8: PKCE OAuth, paginated preview/import with rate-limit resume, and approved export', async () => {
  const syncLogs = [];
  let nextTrackId = 200;
  let nextPlaylistId = 80;
  const importedPlaylistTracks = [];
  const importedTrackInserts = [];
  const artworkUpdates = [];

  const mockConn = {
    execute: async (sql, params = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('SELECT playlist_id FROM Playlists')) {
        return [[], []];
      }
      if (q.startsWith('INSERT INTO Playlists')) {
        return [{ insertId: nextPlaylistId++ }, []];
      }
      if (q.includes('MAX(order_index)')) {
        return [[{ max_idx: importedPlaylistTracks.length }], []];
      }
      if (q.includes('FROM Platform_Sources')) {
        if (params[1] === '1234567890123456789012') return [[{ master_track_id: 1 }], []];
        return [[], []];
      }
      if (q.includes('SELECT master_track_id FROM Master_Tracks WHERE isrc_code')) {
        return [[], []];
      }
      if (q.startsWith('INSERT INTO Master_Tracks')) {
        importedTrackInserts.push(params);
        return [{ insertId: nextTrackId++ }, []];
      }
      if (q.includes('UPDATE Master_Tracks SET artwork_url = COALESCE')) {
        artworkUpdates.push(params);
        return [{ affectedRows: 1 }, []];
      }
      if (q.startsWith('INSERT INTO Platform_Sources')) {
        return [{ affectedRows: 1 }, []];
      }
      if (q.startsWith('INSERT IGNORE INTO User_Saved_Tracks')) {
        return [{ affectedRows: 1 }, []];
      }
      if (q.startsWith('INSERT IGNORE INTO Playlist_Tracks')) {
        importedPlaylistTracks.push(params[1]);
        return [{ affectedRows: 1 }, []];
      }
      if (q.startsWith('INSERT INTO Sync_Logs')) {
        syncLogs.push(params);
        return [{ insertId: syncLogs.length }, []];
      }
      if (q.startsWith('UPDATE Connected_Accounts')) {
        return [{ affectedRows: 1 }, []];
      }
      return [[], []];
    },
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };

  setMockPoolWithActiveUsers(db, {
    getConnection: async () => mockConn,
    execute: async (sql, params = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('SELECT connection_id, access_token, refresh_token, token_expires_at')) {
        return [
          [
            {
              connection_id: 1,
              access_token: encryptToken('sp_valid_tok'),
              refresh_token: encryptToken('sp_ref_tok'),
              token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
            },
          ],
          [],
        ];
      }
      if (q.includes('FROM Platform_Sources')) {
        if (params[1] === '1234567890123456789012') return [[{ master_track_id: 1 }], []];
        return [[], []];
      }
      if (q.includes('SELECT master_track_id FROM Master_Tracks WHERE isrc_code')) {
        return [[], []];
      }
      if (q.includes('SELECT playlist_id, owner_id, title FROM Playlists')) {
        return [[{ playlist_id: 1, owner_id: 7, title: 'Late Night Coding' }], []];
      }
      if (q.includes('FROM Playlist_Tracks pt') && q.includes('LEFT JOIN Platform_Sources ps')) {
        return [
          [
            { master_track_id: 1, title: 'Neon Boulevard', external_track_id: 'AbCdEfGhIjKlMnOpQrStUv' },
            { master_track_id: 2, title: 'Laser Rain', external_track_id: null },
          ],
          [],
        ];
      }
      if (q.startsWith('UPDATE Playlists SET last_exported_at') || q.startsWith('INSERT INTO Sync_Logs')) {
        return [{ affectedRows: 1 }, []];
      }
      return [[], []];
    },
  });

  const prevEnv = {
    id: process.env.SPOTIFY_CLIENT_ID,
    sec: process.env.SPOTIFY_CLIENT_SECRET,
    red: process.env.SPOTIFY_REDIRECT_URI,
  };
  process.env.SPOTIFY_CLIENT_ID = 'sp_id';
  process.env.SPOTIFY_CLIENT_SECRET = 'sp_sec';
  process.env.SPOTIFY_REDIRECT_URI = 'http://localhost:3001/api/auth/Spotify/callback';

  let page2Attempts = 0;
  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1:')) return originalFetch(url, opts);

    if (u === 'https://accounts.spotify.com/api/token') {
      return new Response(JSON.stringify({ access_token: 'sp_app_token', token_type: 'Bearer', expires_in: 3600 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.startsWith('https://api.spotify.com/v1/tracks/')) {
      const id = u.split('/').pop();
      return new Response(JSON.stringify({
        id,
        is_playable: true,
        external_urls: { spotify: `https://open.spotify.com/track/${id}` },
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u.startsWith('https://api.spotify.com/v1/me/playlists') && (opts?.method || 'GET').toUpperCase() === 'GET') {
      return new Response(
        JSON.stringify({
          items: [{ id: 'pl_sp_1', name: 'Synth Favorites', tracks: { total: 2 } }],
          next: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('/playlists/pl_sp_1/items') && u.includes('offset=0')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              item: {
                id: '1234567890123456789012',
                name: 'Neon Boulevard',
                artists: [{ name: 'Neon Horizon' }],
                duration_ms: 214000,
                is_playable: true,
                album: { images: [{ url: 'https://i.scdn.co/image/existing-neon.jpg' }] },
              },
            },
          ],
          next: 'https://api.spotify.com/v1/playlists/pl_sp_1/items?offset=1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u.includes('/playlists/pl_sp_1/items') && u.includes('offset=1')) {
      page2Attempts += 1;
      if (page2Attempts === 1) {
        return new Response(JSON.stringify({ error: 'rate_limit' }), {
          status: 429,
          headers: { 'Retry-After': '15', 'Content-Type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          items: [
            {
              track: {
                id: 'abcdefghijklmnopqrstuv',
                name: 'New Imported Song',
                artists: [{ name: 'Artist X' }],
                duration_ms: 180000,
                is_playable: true,
                album: { images: [{ url: 'https://i.scdn.co/image/new-imported.jpg' }] },
              },
            },
          ],
          next: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u === 'https://api.spotify.com/v1/me') {
      return new Response(JSON.stringify({ id: 'sp_user_7' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u === 'https://api.spotify.com/v1/me/playlists') {
      return new Response(JSON.stringify({ id: 'sp_exported_pl_99' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (u === 'https://api.spotify.com/v1/playlists/sp_exported_pl_99/items') {
      return new Response(JSON.stringify({ snapshot_id: 'snap_1' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const userToken = signToken({ user_id: 7, username: 'ali_dev', role: 'Creator' });

  try {
    // 1. PKCE code_challenge present in OAuth URL
    const oauthRes = await originalFetch(`${baseUrl}/api/auth/Spotify?action=import`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    const oauthBody = await oauthRes.json();
    assert.ok(oauthBody.authorization_url.includes('code_challenge_method=S256'));
    assert.ok(oauthBody.authorization_url.includes('code_challenge='));

    // 2. List playlists
    const plRes = await originalFetch(`${baseUrl}/api/sync/Spotify/playlists`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(plRes.status, 200);
    const plBody = await plRes.json();
    assert.ok(plBody.playlists.some((playlist) => playlist.id === 'pl_sp_1'));
    assert.ok(plBody.playlists.some((source) => source.id === '__spotify_recently_played__'));
    assert.ok(plBody.playlists.some((source) => source.id === '__spotify_saved_tracks__'));

    // 3. Preview page 0
    const prevRes = await originalFetch(`${baseUrl}/api/sync/Spotify/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ playlist_id: 'pl_sp_1', cursor: '0' }),
    });
    const prevBody = await prevRes.json();
    assert.equal(prevBody.matched_count, 1);
    assert.equal(prevBody.next_cursor, '1');

    // 4. Import page 0
    const imp1Res = await originalFetch(`${baseUrl}/api/sync/Spotify/import-page`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ playlist_id: 'pl_sp_1', cursor: '0' }),
    });
    const imp1Body = await imp1Res.json();
    assert.equal(imp1Body.tracks_processed, 1);
    assert.equal(imp1Body.next_cursor, '1');
    assert.ok(
      artworkUpdates.some(([url, trackId]) => url === 'https://i.scdn.co/image/existing-neon.jpg' && trackId === 1),
      're-importing an existing provider track must backfill its artwork'
    );

    // 5. Page 1 hits 429 rate limit -> returns resume_cursor='1', then resumes cleanly
    const imp2Fail = await originalFetch(`${baseUrl}/api/sync/Spotify/import-page`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ playlist_id: 'pl_sp_1', cursor: '1' }),
    });
    assert.equal(imp2Fail.status, 429);
    const imp2FailBody = await imp2Fail.json();
    assert.equal(imp2FailBody.resume_cursor, '1');

    const imp2Ok = await originalFetch(`${baseUrl}/api/sync/Spotify/import-page`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ playlist_id: 'pl_sp_1', cursor: imp2FailBody.resume_cursor }),
    });
    assert.equal(imp2Ok.status, 200);
    const imp2OkBody = await imp2Ok.json();
    assert.equal(imp2OkBody.tracks_processed, 1);
    assert.equal(imp2OkBody.items[0].outcome, 'imported_new');
    assert.ok(
      importedTrackInserts.some((params) => params.includes('https://i.scdn.co/image/new-imported.jpg')),
      'new imported tracks must persist provider artwork'
    );

    // 6. Export requires explicit approval and reports unmatched tracks
    const unapprovedRes = await originalFetch(`${baseUrl}/api/sync/Spotify/export-playlist`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ playlist_id: 1, approved: false }),
    });
    assert.equal(unapprovedRes.status, 400);

    const expRes = await originalFetch(`${baseUrl}/api/sync/Spotify/export-playlist`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ playlist_id: 1, approved: true }),
    });
    assert.equal(expRes.status, 200);
    const expBody = await expRes.json();
    assert.equal(expBody.status, 'Partial_Failure');
    assert.equal(expBody.tracks_processed, 1);
    assert.equal(expBody.unmatched_tracks.length, 1);
  } finally {
    global.fetch = originalFetch;
    await new Promise((resolve) => server.close(resolve));
    if (prevEnv.id === undefined) delete process.env.SPOTIFY_CLIENT_ID;
    else process.env.SPOTIFY_CLIENT_ID = prevEnv.id;
    if (prevEnv.sec === undefined) delete process.env.SPOTIFY_CLIENT_SECRET;
    else process.env.SPOTIFY_CLIENT_SECRET = prevEnv.sec;
    if (prevEnv.red === undefined) delete process.env.SPOTIFY_REDIRECT_URI;
    else process.env.SPOTIFY_REDIRECT_URI = prevEnv.red;
  }
});

test('Phase 8: export skips malformed Spotify track IDs instead of writing them to the provider', async () => {
  setMockPoolWithActiveUsers(db, {
    execute: async (sql, params = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('SELECT connection_id, access_token, refresh_token, token_expires_at')) {
        return [[{
          connection_id: 1,
          access_token: encryptToken('sp_valid_tok'),
          refresh_token: encryptToken('sp_ref_tok'),
          token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }], []];
      }
      if (q.includes('SELECT playlist_id, owner_id, title FROM Playlists')) {
        return [[{ playlist_id: 1, owner_id: 7, title: 'Malformed Export' }], []];
      }
      if (q.includes('FROM Playlist_Tracks pt') && q.includes('LEFT JOIN Platform_Sources ps')) {
        return [[{
          master_track_id: 9,
          title: 'Bad ID Song',
          duration_seconds: 180,
          is_demo: 0,
          artists: 'Artist X',
          external_track_id: 'sp_001',
          stream_uri: null,
          origin_type: 'import',
        }], []];
      }
      if (q.startsWith('UPDATE Playlists SET last_exported_at') || q.startsWith('INSERT INTO Sync_Logs')) {
        return [{ affectedRows: 1 }, []];
      }
      return [[], []];
    },
  });

  const prevEnv = {
    id: process.env.SPOTIFY_CLIENT_ID,
    sec: process.env.SPOTIFY_CLIENT_SECRET,
    red: process.env.SPOTIFY_REDIRECT_URI,
  };
  process.env.SPOTIFY_CLIENT_ID = 'sp_id';
  process.env.SPOTIFY_CLIENT_SECRET = 'sp_sec';
  process.env.SPOTIFY_REDIRECT_URI = 'http://localhost:3001/api/auth/Spotify/callback';

  const originalFetch = global.fetch;
  const providerCalls = [];
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1:')) return originalFetch(url, opts);
    providerCalls.push({ url: u, method: (opts?.method || 'GET').toUpperCase() });
    if (u.startsWith('https://api.spotify.com/v1/search?')) {
      return new Response(JSON.stringify({ tracks: { items: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Malformed ID must not trigger an external write: ${u}`);
  };

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const userToken = signToken({ user_id: 7, username: 'ali_dev', role: 'Creator' });

  try {
    const res = await originalFetch(`${baseUrl}/api/sync/Spotify/export-playlist`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ playlist_id: 1, approved: true }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'Rolled_Back');
    assert.equal(body.tracks_processed, 0);
    assert.equal(body.total_count, 1);
    assert.deepEqual(body.unmatched_tracks.map((track) => track.master_track_id), [9]);
    assert.equal(body.external_playlist_id, null);
    assert.ok(
      providerCalls.every((call) => call.method === 'GET' && call.url.includes('/search?')),
      'malformed ID must never be sent to playlist creation or item-add endpoints'
    );
  } finally {
    global.fetch = originalFetch;
    await new Promise((resolve) => server.close(resolve));
    if (prevEnv.id === undefined) delete process.env.SPOTIFY_CLIENT_ID;
    else process.env.SPOTIFY_CLIENT_ID = prevEnv.id;
    if (prevEnv.sec === undefined) delete process.env.SPOTIFY_CLIENT_SECRET;
    else process.env.SPOTIFY_CLIENT_SECRET = prevEnv.sec;
    if (prevEnv.red === undefined) delete process.env.SPOTIFY_REDIRECT_URI;
    else process.env.SPOTIFY_REDIRECT_URI = prevEnv.red;
  }
});
