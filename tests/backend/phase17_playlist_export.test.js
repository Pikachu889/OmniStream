const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.AUTH_SECRET = 'phase17-export-tests-only';
process.env.SPOTIFY_CLIENT_ID = 'sp_test_id';
process.env.SPOTIFY_CLIENT_SECRET = 'sp_test_secret';
process.env.SPOTIFY_REDIRECT_URI = 'http://localhost:3001/api/auth/Spotify/callback';
process.env.YOUTUBE_CLIENT_ID = 'yt_test_id';
process.env.YOUTUBE_CLIENT_SECRET = 'yt_test_secret';
process.env.YOUTUBE_REDIRECT_URI = 'http://localhost:3001/api/auth/YouTube/callback';

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { encryptToken } = require('../../src/backend/services/tokenCrypto');

const SPOTIFY_SCOPES = 'user-library-read playlist-modify-private';
const YOUTUBE_SCOPES = 'https://www.googleapis.com/auth/youtube';

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function createFixture({
  platform = 'Spotify',
  rows = [],
  grantedScopes = SPOTIFY_SCOPES,
  ownerId = 7,
  connected = true,
} = {}) {
  const logs = [];
  const timestampUpdates = [];
  let activeRows = rows;

  db.setPool({
    execute: async (sql, params = []) => runSql(sql, params),
  });

  function runSql(sql, params = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    if (q.startsWith('SELECT user_id, role, account_status, auth_version FROM Users WHERE user_id = ? LIMIT 1')) {
      return [[{ user_id: Number(params[0]), role: 'Listener', account_status: 'Active', auth_version: 0 }], []];
    }
    if (q.startsWith('SELECT playlist_id, owner_id, title FROM Playlists WHERE playlist_id = ? LIMIT 1')) {
      return [[{ playlist_id: Number(params[0]), owner_id: ownerId, title: 'My OmniStream Mix' }], []];
    }
    if (q.startsWith('SELECT connection_id, access_token, refresh_token, token_expires_at, granted_scopes FROM Connected_Accounts')) {
      if (!connected) return [[], []];
      return [[{
        connection_id: 55,
        access_token: encryptToken('export_user_token'),
        refresh_token: encryptToken('export_refresh_token'),
        token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
        granted_scopes: grantedScopes,
      }], []];
    }
    if (q.startsWith('SELECT pt.order_index, pt.master_track_id') && q.includes('FROM Playlist_Tracks pt')) {
      return [[...activeRows], []];
    }
    if (q.startsWith('UPDATE Playlists SET last_exported_at')) {
      timestampUpdates.push(params[0]);
      return [{ affectedRows: 1 }, []];
    }
    if (q.startsWith('INSERT INTO Sync_Logs')) {
      logs.push(params);
      return [{ affectedRows: 1 }, []];
    }
    if (q.startsWith('INSERT INTO Audit_Logs') || q.startsWith('DELETE FROM')) return [{ affectedRows: 1 }, []];
    throw new Error(`Unexpected database query: ${q}`);
  }

  return {
    logs,
    timestampUpdates,
    setRows(nextRows) { activeRows = nextRows; },
  };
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

function installFetch(handler) {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, opts) => {
    const text = String(url);
    if (text.startsWith('http://127.0.0.1:')) return originalFetch(url, opts);
    calls.push({ url: text, method: (opts?.method || 'GET').toUpperCase(), body: opts?.body ? JSON.parse(opts.body) : null });
    return handler(text, opts, calls);
  };
  return {
    calls,
    restore: () => { global.fetch = originalFetch; },
  };
}

function exportBody(platform, playlistId = 1, approved = true) {
  return {
    method: 'POST',
    headers: { Authorization: `Bearer ${signToken({ user_id: 7, username: 'ali_dev', role: 'Listener', auth_version: 0 })}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ playlist_id: playlistId, approved }),
  };
}

test('Phase 17: export rejects bad approval, unsupported platform, non-owner, missing connection, and missing scopes', async () => {
  const fixture = createFixture({ platform: 'Spotify', grantedScopes: 'user-library-read' });
  const mocked = installFetch(() => json({ error: 'unexpected' }, 500));

  try {
    await withServer(async (baseUrl) => {
      const send = (body) => fetch(`${baseUrl}/api/sync/Spotify/export-playlist`, {
        method: 'POST',
        headers: body.headers,
        body: body.body,
      });

      const unapproved = await send(exportBody('Spotify', 1, false));
      assert.equal(unapproved.status, 400);
      assert.equal((await unapproved.json()).code, 'APPROVAL_REQUIRED');

      const invalidId = await send(exportBody('Spotify', 'abc', true));
      assert.equal(invalidId.status, 400);

      const unsupported = await fetch(`${baseUrl}/api/sync/SoundCloud/export-playlist`, exportBody('SoundCloud'));
      assert.equal(unsupported.status, 400);
      assert.equal((await unsupported.json()).code, 'UNSUPPORTED');

      const missingScope = await send(exportBody('Spotify'));
      assert.equal(missingScope.status, 403);
      assert.equal((await missingScope.json()).code, 'MISSING_SCOPE');

      fixture.setRows([]);
      fixture.logs.length = 0;
      createFixture({ platform: 'Spotify', grantedScopes: SPOTIFY_SCOPES, ownerId: 99 });
      const notOwner = await send(exportBody('Spotify'));
      assert.equal(notOwner.status, 403);
      assert.equal((await notOwner.json()).code, 'FORBIDDEN');

      createFixture({ platform: 'Spotify', grantedScopes: SPOTIFY_SCOPES, connected: false });
      const notConnected = await send(exportBody('Spotify'));
      assert.equal(notConnected.status, 404);
      assert.equal((await notConnected.json()).code, 'NOT_CONNECTED');

      assert.equal(mocked.calls.length, 0, 'no provider write should happen on rejected exports');
    });
  } finally {
    mocked.restore();
  }
});

test('Phase 17: Spotify export resolves partial matches, skips bad IDs/demos, and returns a partial external link', async () => {
  const fixture = createFixture({
    platform: 'Spotify',
    rows: [
      { master_track_id: 1, title: 'Direct Track', duration_seconds: 210, isrc_code: null, is_demo: false, artists: 'Neon Horizon', external_track_id: 'AbCdEfGhIjKlMnOpQrStUv', stream_uri: null, origin_type: 'import' },
      { master_track_id: 2, title: 'Search Rescue', duration_seconds: 180, isrc_code: null, is_demo: false, artists: 'Artist X', external_track_id: 'not-a-valid-id', stream_uri: null, origin_type: 'import' },
      { master_track_id: 3, title: 'Unmatched Song', duration_seconds: 195, isrc_code: null, is_demo: false, artists: 'Unknown Band', external_track_id: 'still-bad', stream_uri: null, origin_type: 'import' },
      { master_track_id: 4, title: 'Demo Fixture', duration_seconds: 200, isrc_code: null, is_demo: true, artists: 'Sample', external_track_id: 'ZyXwVuTsRqPoNmLkJiHgFe', stream_uri: null, origin_type: 'demo_fixture' },
    ],
  });
  const mocked = installFetch((url) => {
    if (url === 'https://api.spotify.com/v1/me/playlists') return json({ id: 'sp_partial_pl' }, 201);
    if (url.includes('/search?')) {
      const query = new URL(url).searchParams.get('q') || '';
      if (query.includes('Search Rescue')) {
        return json({ tracks: { items: [{
          id: '1234567890123456789012',
          name: 'Search Rescue',
          artists: [{ name: 'Artist X' }],
          duration_ms: 180000,
          is_playable: true,
          external_urls: { spotify: 'https://open.spotify.com/track/1234567890123456789012' },
        }] } });
      }
      return json({ tracks: { items: [] } });
    }
    if (url === 'https://api.spotify.com/v1/playlists/sp_partial_pl/items') return json({ snapshot_id: 'snap_partial' }, 201);
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  try {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/sync/Spotify/export-playlist`, exportBody('Spotify'));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, 'Partial_Failure');
      assert.equal(body.total_count, 4);
      assert.equal(body.tracks_processed, 2);
      assert.equal(body.external_playlist_id, 'sp_partial_pl');
      assert.equal(body.external_playlist_url, 'https://open.spotify.com/playlist/sp_partial_pl');
      assert.deepEqual(body.unmatched_tracks.map((t) => t.master_track_id), [3, 4]);
      assert.ok(body.error_message.includes('2 track(s) lacked a valid Spotify mapping'));

      const createCall = mocked.calls.find((c) => c.url === 'https://api.spotify.com/v1/me/playlists');
      assert.deepEqual(createCall.body, { name: 'My OmniStream Mix', public: false });
      const addCall = mocked.calls.find((c) => c.url === 'https://api.spotify.com/v1/playlists/sp_partial_pl/items');
      assert.deepEqual(addCall.body.uris, [
        'spotify:track:AbCdEfGhIjKlMnOpQrStUv',
        'spotify:track:1234567890123456789012',
      ]);
      assert.equal(fixture.timestampUpdates.length, 1);
      assert.equal(fixture.logs[0][3], 'Partial_Failure');
    });
  } finally {
    mocked.restore();
  }
});

test('Phase 17: Spotify export chunks writes at the 100-item cap', async () => {
  const count = 205;
  const rows = Array.from({ length: count }, (_, i) => ({
    master_track_id: i + 1,
    title: `Track ${i + 1}`,
    duration_seconds: 200,
    isrc_code: null,
    is_demo: false,
    artists: 'Artist',
    external_track_id: String(i + 1).padStart(22, '0'),
    stream_uri: null,
    origin_type: 'import',
  }));
  createFixture({ platform: 'Spotify', rows });
  const mocked = installFetch((url) => {
    if (url === 'https://api.spotify.com/v1/me/playlists') return json({ id: 'sp_chunked_pl' }, 201);
    if (url === 'https://api.spotify.com/v1/playlists/sp_chunked_pl/items') return json({ snapshot_id: 'snap_ok' }, 201);
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  try {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/sync/Spotify/export-playlist`, exportBody('Spotify'));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, 'Success');
      assert.equal(body.tracks_processed, count);
      assert.equal(body.unmatched_tracks.length, 0);

      const addCalls = mocked.calls.filter((c) => c.url === 'https://api.spotify.com/v1/playlists/sp_chunked_pl/items');
      assert.deepEqual(addCalls.map((c) => c.body.uris.length), [100, 100, 5]);
      assert.equal(new Set(addCalls.flatMap((c) => c.body.uris)).size, count);
    });
  } finally {
    mocked.restore();
  }
});

test('Phase 17: Spotify export honors the 429 retry budget and preserves the partial playlist link', async () => {
  createFixture({
    platform: 'Spotify',
    rows: [{
      master_track_id: 1,
      title: 'Rate Limited Track',
      duration_seconds: 200,
      isrc_code: null,
      is_demo: false,
      artists: 'Artist',
      external_track_id: 'AbCdEfGhIjKlMnOpQrStUv',
      stream_uri: null,
      origin_type: 'import',
    }],
  });
  let writeAttempts = 0;
  const mocked = installFetch((url) => {
    if (url === 'https://api.spotify.com/v1/me/playlists') return json({ id: 'sp_429_pl' }, 201);
    if (url === 'https://api.spotify.com/v1/playlists/sp_429_pl/items') {
      writeAttempts += 1;
      if (writeAttempts === 1) return json({ error: 'rate_limit' }, 429, { 'Retry-After': '0' });
      return json({ error: 'rate_limit' }, 429, { 'Retry-After': '60' });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  try {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/sync/Spotify/export-playlist`, exportBody('Spotify'));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, 'Partial_Failure');
      assert.equal(body.tracks_processed, 0);
      assert.equal(body.external_playlist_id, 'sp_429_pl');
      assert.equal(body.external_playlist_url, 'https://open.spotify.com/playlist/sp_429_pl');
      assert.equal(body.rate_limited, true);
      assert.equal(body.retry_after_seconds, 60);
      assert.equal(body.failed_tracks.length, 1);
      assert.equal(body.failed_tracks[0].code, 'RATE_LIMITED');
      assert.equal(writeAttempts, 2, 'one in-budget retry, then stop before exceeding the retry budget');
    });
  } finally {
    mocked.restore();
  }
});

test('Phase 17: YouTube export writes all items in order and halts on 429', async () => {
  const rows = Array.from({ length: 55 }, (_, i) => ({
    master_track_id: i + 1,
    title: `Video ${i + 1}`,
    duration_seconds: 200,
    isrc_code: null,
    is_demo: false,
    artists: 'Artist',
    external_track_id: `vid${String(i + 1).padStart(8, '0')}`,
    stream_uri: null,
    origin_type: 'import',
  }));
  const fixture = createFixture({ platform: 'YouTube', rows, grantedScopes: YOUTUBE_SCOPES });
  let itemWrites = [];
  const mocked = installFetch((url, _opts, calls) => {
    if (url.includes('/youtube/v3/playlists?part=')) return json({ id: 'PL_partial_yt' }, 201);
    if (url.includes('/youtube/v3/playlistItems?part=')) {
      const call = calls[calls.length - 1];
      itemWrites.push(call.body.snippet.resourceId.videoId);
      return json({ id: `item_${itemWrites.length}` }, 201);
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  });

  try {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/api/sync/YouTube/export-playlist`, exportBody('YouTube'));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.status, 'Success');
      assert.equal(body.tracks_processed, 55);
      assert.equal(body.deferred_count, 0);
      assert.equal(body.external_playlist_id, 'PL_partial_yt');
      assert.equal(body.external_playlist_url, 'https://www.youtube.com/playlist?list=PL_partial_yt');
      assert.equal(itemWrites.length, 55);
      assert.equal(itemWrites[0], 'vid00000001');
      assert.equal(itemWrites[54], 'vid00000055');
      assert.equal(fixture.logs[0][3], 'Success');

      // Now simulate a 429 with an excessive Retry-After on the third item; remaining items are deferred.
      itemWrites = [];
      let attempt = 0;
      mocked.restore();
      const rateLimited = installFetch((url) => {
        if (url.includes('/youtube/v3/playlists?part=')) return json({ id: 'PL_429_yt' }, 201);
        if (url.includes('/youtube/v3/playlistItems?part=')) {
          attempt += 1;
          if (attempt === 3) return json({ error: { code: 429, message: 'Quota exceeded', errors: [{ reason: 'rateLimitExceeded' }] } }, 429, { 'Retry-After': '60' });
          itemWrites.push(attempt);
          return json({ id: `item_${attempt}` }, 201);
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      });
      fixture.setRows(rows.slice(0, 5));

      const res2 = await fetch(`${baseUrl}/api/sync/YouTube/export-playlist`, exportBody('YouTube'));
      assert.equal(res2.status, 200);
      const body2 = await res2.json();
      assert.equal(body2.status, 'Partial_Failure');
      assert.equal(body2.tracks_processed, 2);
      assert.equal(body2.rate_limited, true);
      assert.equal(body2.retry_after_seconds, 60);
      assert.equal(body2.deferred_count, 2);
      assert.equal(body2.external_playlist_id, 'PL_429_yt');
      assert.equal(body2.failed_tracks.length, 1);
      assert.equal(body2.failed_tracks[0].master_track_id, 3);
      mocked.restore = rateLimited.restore;
    });
  } finally {
    mocked.restore();
  }
});
