const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { ProviderError, requestProviderJson } = require('../../src/backend/providers/baseAdapter');
const { decryptToken } = require('../../src/backend/services/tokenCrypto');
const { storePkceVerifier, consumePkceVerifier } = require('../../src/backend/services/oauthStateStore');
const youtubeAdapter = require('../../src/backend/providers/youtubeAdapter');
const spotifyAdapter = require('../../src/backend/providers/spotifyAdapter');

test('Spotify and YouTube refresh a rejected item write without recreating the playlist', async (t) => {
  for (const [adapter, isCreate, ids] of [
    [spotifyAdapter, (url) => url.endsWith('/me/playlists'), ['spotify-track']],
    [youtubeAdapter, (url) => url.includes('/playlists?'), ['video-one', 'video-two']],
  ]) {
    await t.test(adapter.provider, async (t) => {
      const requests = [];
      t.mock.method(global, 'fetch', async (url, options) => {
        requests.push({ url: String(url), authorization: options.headers.Authorization });
        if (isCreate(String(url))) return Response.json({ id: 'destination' });
        if (options.headers.Authorization === 'Bearer old-token') {
          return Response.json({ error: { message: 'Expired token' } }, { status: 401 });
        }
        return Response.json({ id: 'inserted' });
      });

      const refreshAccessToken = t.mock.fn(async () => 'new-token');
      const result = await adapter.exportPlaylistTracks('old-token', 'Test playlist', ids, { refreshAccessToken });
      assert.equal(result.external_playlist_id, 'destination');
      assert.equal(result.exported_count, ids.length);
      assert.deepEqual(result.failed_tracks, []);
      assert.equal(refreshAccessToken.mock.callCount(), 1);
      assert.equal(requests.filter(({ url }) => isCreate(url)).length, 1);
      assert.equal(requests[1].url, requests[2].url);
      assert.equal(requests[1].authorization, 'Bearer old-token');
      assert.ok(requests.slice(2).every(({ authorization }) => authorization === 'Bearer new-token'));
    });
  }
});

function withServer(fn) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', async () => {
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      try {
        await fn(baseUrl);
        await new Promise((res) => server.close(res));
        resolve();
      } catch (err) {
        await new Promise((res) => server.close(res));
        reject(err);
      }
    });
  });
}

test('import duration repair requires confirmation and updates only owned placeholder tracks', async (t) => {
  const writes = [];
  const candidate = { master_track_id: 41, title: 'Imported track', provider: 'Spotify', external_track_id: 'spotify-track' };
  const execute = async (sql, params) => {
    if (sql.includes('FROM User_Import_Entries i')) {
      assert.equal(params[0], 7);
      assert.match(sql, /p.owner_id = i.user_id/);
      if (params.includes(41) || params.length === 3) return [[candidate], []];
      return [[], []];
    }
    if (sql.startsWith('UPDATE')) {
      writes.push(params);
      return [{ affectedRows: 1 }, []];
    }
    return [[], []];
  };
  const connection = { execute, beginTransaction: async () => {}, commit: async () => {},
    rollback: async () => {}, release: () => {} };
  setMockPoolWithActiveUsers(db, { execute, getConnection: async () => connection });
  t.after(() => db.setPool(null));
  const verify = t.mock.method(spotifyAdapter, 'verifySource', async () => ({ duration_ms: 183000 }));
  const token = signToken({ user_id: 7, username: 'listener', role: 'Listener' });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  await withServer(async (baseUrl) => {
    const url = `${baseUrl}/api/sync/import-duration-repair`;
    const preview = await fetch(url, { headers });
    assert.equal(preview.status, 200);
    assert.deepEqual((await preview.json()).tracks, [candidate]);
    const submit = (body) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal((await submit({ track_ids: [41] })).status, 400);
    assert.equal(verify.mock.callCount(), 0);
    const result = await submit({ confirm: true, track_ids: [41, 99] });
    assert.deepEqual(await result.json(), { updated: 1, skipped: 1, checked: 1 });
    assert.deepEqual(writes, [[183, 41], [41, 182]]);
    assert.equal(verify.mock.callCount(), 1);
    assert.equal(verify.mock.calls[0].arguments[0], 'spotify-track');
  });
});

function createOAuthDbMock() {
  const pkceStates = new Map();
  const connections = new Map();

  async function execute(sql, params = []) {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.startsWith('DELETE FROM OAuth_PKCE_States WHERE expires_at')) {
      let removed = 0;
      for (const [nonce, row] of pkceStates.entries()) {
        if (row.expiresAt.getTime() <= Date.now()) {
          pkceStates.delete(nonce);
          removed += 1;
        }
      }
      return [{ affectedRows: removed }, []];
    }
    if (q.startsWith('INSERT INTO OAuth_PKCE_States')) {
      const [nonce, userId, platform, action, encryptedVerifier, expiresAt] = params;
      pkceStates.set(nonce, {
        nonce,
        userId,
        platform,
        action,
        encryptedVerifier,
        expiresAt: new Date(expiresAt),
        consumed: false,
      });
      return [{ affectedRows: 1 }, []];
    }
    if (q.startsWith('UPDATE OAuth_PKCE_States')) {
      const [nonce, userId, platform, action] = params;
      const row = pkceStates.get(nonce);
      const valid = row &&
        row.userId === userId &&
        row.platform === platform &&
        row.action === action &&
        !row.consumed &&
        row.expiresAt.getTime() > Date.now();
      if (!valid) return [{ affectedRows: 0 }, []];
      row.consumed = true;
      return [{ affectedRows: 1 }, []];
    }
    if (q.startsWith('SELECT code_verifier_encrypted FROM OAuth_PKCE_States')) {
      const [nonce, userId, platform, action] = params;
      const row = pkceStates.get(nonce);
      if (!row || row.userId !== userId || row.platform !== platform || row.action !== action) {
        return [[], []];
      }
      return [[{ code_verifier_encrypted: row.encryptedVerifier }], []];
    }
    if (q.startsWith('DELETE FROM OAuth_PKCE_States WHERE nonce = ?')) {
      pkceStates.delete(params[0]);
      return [{ affectedRows: 1 }, []];
    }
    if (q.startsWith('INSERT INTO Connected_Accounts')) {
      const [userId, platform, externalUserId, encAccess, encRefresh, expiresIn] = params;
      connections.set(`${userId}:${platform}`, {
        connection_id: connections.size + 1,
        user_id: userId,
        platform_name: platform,
        external_user_id: externalUserId,
        access_token: encAccess,
        refresh_token: encRefresh,
        token_expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
        last_synced_at: null,
      });
      return [{ affectedRows: 1 }, []];
    }
    if (q.includes('SELECT connection_id, platform_name, external_user_id, token_expires_at, last_synced_at')) {
      const rows = [...connections.values()]
        .filter((row) => row.user_id === params[0])
        .map((row) => ({
          connection_id: row.connection_id,
          platform_name: row.platform_name,
          external_user_id: row.external_user_id,
          token_expires_at: row.token_expires_at,
          last_synced_at: row.last_synced_at,
        }));
      return [rows, []];
    }
    return [[], []];
  }

  return { pkceStates, connections, execute };
}

async function withServerEnv(patch, fn) {
  const prev = {};
  for (const key of Object.keys(patch)) prev[key] = process.env[key];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('Phase 16: Spotify 403 allowlist/scope responses are classified with recovery guidance', async () => {
  const originalFetch = global.fetch;
  try {
    global.fetch = async () => new Response(
      'Check settings on https://developer.spotify.com/dashboard, the user may not be registered.',
      { status: 403, headers: { 'Content-Type': 'text/plain' } }
    );
    await assert.rejects(
      () => requestProviderJson('https://api.spotify.com/v1/me', {
        headers: { Authorization: 'Bearer secret-access-token' },
        retry: false,
      }, 'Spotify'),
      (err) => {
        assert.equal(err.name, 'ProviderError');
        assert.equal(err.code, 'ACCOUNT_NOT_ALLOWED');
        assert.equal(err.upstreamStatus, 403);
        assert.equal(err.operation, 'spotify.profile.get');
        assert.match(err.message, /User Management/i);
        assert.match(err.message, /Spotify Premium/i);
        assert.match(err.recovery, /Developer Dashboard/i);
        assert.ok(err.requestId);
        assert.ok(err.durationMs >= 0);
        assert.equal(err.message.includes('secret-access-token'), false);
        assert.equal(err.message.includes('Check settings on'), false);
        return true;
      }
    );

    global.fetch = async () => new Response(
      JSON.stringify({ error: { status: 403, message: 'Insufficient client scope' } }),
      { status: 403, headers: { 'Content-Type': 'application/json' } }
    );
    await assert.rejects(
      () => requestProviderJson('https://api.spotify.com/v1/me/playlists', {
        headers: { Authorization: 'Bearer token' },
        retry: false,
      }, 'Spotify'),
      (err) => {
        assert.equal(err.code, 'MISSING_SCOPE');
        assert.equal(err.operation, 'spotify.playlists.list');
        assert.match(err.message, /permission/i);
        assert.match(err.recovery, /Reconnect Spotify/i);
        return true;
      }
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('Phase 16: YouTube timeout reports the failed operation and transient GETs retry safely', async () => {
  const originalFetch = global.fetch;
  try {
    let searchCalls = 0;
    let videoCalls = 0;
    global.fetch = async (url) => {
      if (url.includes('/youtube/v3/search')) {
        searchCalls += 1;
        return new Response(JSON.stringify({ items: [{ id: { videoId: 'dQw4w9WgXcQ' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/youtube/v3/videos')) {
        videoCalls += 1;
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    await withServerEnv({ YOUTUBE_API_KEY: 'yt_key' }, async () => {
      await assert.rejects(
        () => youtubeAdapter.searchTracks('timeout test', 1),
        (err) => {
          assert.equal(err.code, 'TIMEOUT');
          assert.equal(err.operation, 'youtube.videos.list');
          assert.match(err.message, /youtube\.videos\.list/);
          assert.match(err.recovery, /provider status/i);
          return true;
        }
      );
    });
    assert.equal(searchCalls, 1);
    assert.equal(videoCalls, 3, 'safe timeouts on GET details are retried with a bounded policy');

    let timeoutCalls = 0;
    global.fetch = (_url, options = {}) => {
      timeoutCalls += 1;
      return new Promise((_, reject) => {
        if (options.signal?.aborted) {
          const err = new Error('timed out');
          err.name = 'TimeoutError';
          reject(err);
          return;
        }
        options.signal?.addEventListener('abort', () => {
          const err = new Error('timed out');
          err.name = 'TimeoutError';
          reject(err);
        }, { once: true });
      });
    };
    await assert.rejects(
      () => requestProviderJson(
        'https://www.googleapis.com/youtube/v3/search',
        { timeoutMs: 20, retry: false },
        'YouTube'
      ),
      (err) => {
        assert.equal(err.code, 'TIMEOUT');
        assert.equal(err.operation, 'youtube.search.list');
        assert.match(err.message, /youtube\.search\.list/);
        assert.ok(err.requestId);
        assert.ok(err.durationMs >= 0);
        return true;
      }
    );
    assert.equal(timeoutCalls, 1, 'non-retry override keeps timeout tests deterministic');

    let attempts = 0;
    global.fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(JSON.stringify({ error: { message: 'temporary' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    const data = await requestProviderJson(
      'https://www.googleapis.com/youtube/v3/videos',
      { retry: { maxRetries: 1, baseDelayMs: 5, jitterMs: 1 } },
      'YouTube'
    );
    assert.deepEqual(data, { items: [] });
    assert.equal(attempts, 2);
  } finally {
    global.fetch = originalFetch;
  }
});

test('Phase 16: 429 quota/rate-limit handling honors Retry-After and never retries non-idempotent OAuth POSTs', async () => {
  const originalFetch = global.fetch;
  try {
    let calls = 0;
    global.fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({
        error: { status: 429, message: 'Too many requests', reason: 'QUOTA_EXCEEDED' },
      }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '1' },
      });
    };
    await assert.rejects(
      () => requestProviderJson('https://api.spotify.com/v1/me', {
        timeoutMs: 1000,
        retry: { maxRetries: 2, baseDelayMs: 5, maxRetryWaitMs: 2000 },
      }, 'Spotify'),
      (err) => {
        assert.equal(err.code, 'QUOTA_EXCEEDED');
        assert.equal(err.retryAfterSeconds, 1);
        assert.match(err.recovery, /quota/i);
        return true;
      }
    );
    assert.equal(calls, 1, 'quota errors must not be retried');

    calls = 0;
    global.fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { status: 429, message: 'Too many requests' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json', 'Retry-After': '30' },
      });
    };
    await assert.rejects(
      () => requestProviderJson('https://www.googleapis.com/youtube/v3/videos', {
        timeoutMs: 1000,
        retry: { maxRetries: 2, baseDelayMs: 5, maxRetryWaitMs: 100 },
      }, 'YouTube'),
      (err) => {
        assert.equal(err.code, 'RATE_LIMITED');
        assert.equal(err.retryAfterSeconds, 30);
        return true;
      }
    );
    assert.equal(calls, 1, 'long Retry-After values must be surfaced, not slept through');

    calls = 0;
    global.fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { status: 429, message: 'Too many requests' } }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '0' },
        });
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
    await requestProviderJson('https://www.googleapis.com/youtube/v3/videos', {
      timeoutMs: 1000,
      retry: { maxRetries: 1, baseDelayMs: 5, maxRetryWaitMs: 1000 },
    }, 'YouTube');
    assert.equal(calls, 2, 'short Retry-After values are honored and retried');

    calls = 0;
    global.fetch = async () => {
      calls += 1;
      const err = new Error('socket reset');
      err.code = 'ECONNRESET';
      throw err;
    };
    await assert.rejects(
      () => requestProviderJson('https://accounts.spotify.com/api/token', {
        method: 'POST',
        body: 'grant_type=authorization_code&code=secret-code',
        timeoutMs: 1000,
        operation: 'spotify.oauth.token_exchange',
      }, 'Spotify'),
      (err) => {
        assert.equal(err.code, 'NETWORK_ERROR');
        assert.equal(err.operation, 'spotify.oauth.token_exchange');
        assert.equal(err.message.includes('secret-code'), false);
        return true;
      }
    );
    assert.equal(calls, 1, 'authorization-code exchange must not retry');

    calls = 0;
    global.fetch = async () => {
      calls += 1;
      return new Response(JSON.stringify({
        error: 'invalid_client',
        error_description: 'Invalid client',
      }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    };
    await assert.rejects(
      () => requestProviderJson('https://accounts.spotify.com/api/token', {
        method: 'POST',
        body: 'grant_type=authorization_code',
        timeoutMs: 1000,
        operation: 'spotify.oauth.token_exchange',
      }, 'Spotify'),
      (err) => {
        assert.equal(err.code, 'OAUTH_ERROR');
        assert.equal(err.reason, 'invalid_client');
        assert.match(err.message, /client ID and secret/i);
        assert.match(err.recovery, /credentials/i);
        return true;
      }
    );
    assert.equal(calls, 1);

    global.fetch = async () => new Response('<html>bad gateway</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });
    await assert.rejects(
      () => requestProviderJson('https://api.spotify.com/v1/search?q=x', { retry: false }, 'Spotify'),
      (err) => {
        assert.equal(err.code, 'INVALID_RESPONSE');
        return true;
      }
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('Phase 16: PKCE verifiers are encrypted, one-time, and expire via the persistent store', async () => {
  const mock = createOAuthDbMock();
  setMockPoolWithActiveUsers(db, { execute: mock.execute });

  const nonce = 'nonce-persist-1';
  const verifier = 'verifier-value-that-must-be-encrypted-1234567890';
  await storePkceVerifier({
    nonce,
    userId: 7,
    platform: 'Spotify',
    action: 'import',
    codeVerifier: verifier,
    ttlMs: 60_000,
  });
  const row = mock.pkceStates.get(nonce);
  assert.ok(row);
  assert.notEqual(row.encryptedVerifier, verifier);
  assert.equal(decryptToken(row.encryptedVerifier), verifier);
  assert.equal(
    await consumePkceVerifier({ nonce, userId: 7, platform: 'Spotify', action: 'import' }),
    verifier
  );
  assert.equal(
    await consumePkceVerifier({ nonce, userId: 7, platform: 'Spotify', action: 'import' }),
    null,
    'PKCE verifier must be one-time use'
  );
  assert.equal(mock.pkceStates.has(nonce), false);

  await storePkceVerifier({
    nonce: 'nonce-expired',
    userId: 7,
    platform: 'Spotify',
    action: 'import',
    codeVerifier: verifier,
    ttlMs: -1,
  });
  assert.equal(
    await consumePkceVerifier({ nonce: 'nonce-expired', userId: 7, platform: 'Spotify', action: 'import' }),
    null
  );
});

test('Phase 16: OAuth callback returns frontend HTML messages, stores tokens, and rejects replay/expired state', async () => {
  const mock = createOAuthDbMock();
  setMockPoolWithActiveUsers(db, { execute: mock.execute });
  const originalFetch = global.fetch;
  const frontendOrigin = 'https://omnistream.vercel.app';
  const accessToken = 'sp_access_secret_value';

  await withServerEnv({
    SPOTIFY_CLIENT_ID: 'sp_id',
    SPOTIFY_CLIENT_SECRET: 'sp_secret',
    SPOTIFY_REDIRECT_URI: 'https://api.example.com/api/auth/Spotify/callback',
    ALLOWED_ORIGINS: frontendOrigin,
  }, async () => {
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1:')) return originalFetch(url, opts);
      if (u === 'https://accounts.spotify.com/api/token') {
        return new Response(JSON.stringify({
          access_token: accessToken,
          refresh_token: 'sp_refresh_secret',
          expires_in: 3600,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (u === 'https://api.spotify.com/v1/me') {
        assert.equal(opts.headers.Authorization, `Bearer ${accessToken}`);
        return new Response(JSON.stringify({
          account_id: 'stable_spotify_account',
          id: 'legacy_spotify_id',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const userToken = signToken({ user_id: 7, username: 'friendly', role: 'Creator' });
    await withServer(async (baseUrl) => {
      const startRes = await originalFetch(
        `${baseUrl}/api/auth/Spotify?action=import&frontend_origin=${encodeURIComponent(frontendOrigin)}`,
        { headers: { Authorization: `Bearer ${userToken}` } }
      );
      assert.equal(startRes.status, 200);
      const startBody = await startRes.json();
      const authUrl = new URL(startBody.authorization_url);
      assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(
        authUrl.searchParams.get('scope'),
        'user-library-read user-read-recently-played playlist-read-private'
      );
      assert.equal(mock.pkceStates.size, 1);

      const callbackRes = await originalFetch(
        `${baseUrl}/api/auth/Spotify/callback?code=valid-code&state=${encodeURIComponent(startBody.state)}`
      );
      assert.equal(callbackRes.status, 200);
      assert.match(callbackRes.headers.get('content-type'), /text\/html/);
      const callbackHtml = await callbackRes.text();
      assert.match(callbackHtml, /omnistream:provider-connected/);
      assert.match(callbackHtml, /postMessage/);
      assert.ok(callbackHtml.includes(JSON.stringify(frontendOrigin)));
      assert.equal(callbackHtml.includes(accessToken), false);
      assert.equal(mock.connections.get('7:Spotify').external_user_id, 'stable_spotify_account');
      assert.notEqual(mock.connections.get('7:Spotify').access_token, accessToken);

      const connRes = await originalFetch(`${baseUrl}/api/auth/connections/me`, {
        headers: { Authorization: `Bearer ${userToken}` },
      });
      const connBody = await connRes.json();
      assert.equal(connBody.connections.length, 1);
      assert.equal(connBody.connections[0].platform_name, 'Spotify');
      assert.equal(connBody.connections[0].access_token, undefined);

      const replayRes = await originalFetch(
        `${baseUrl}/api/auth/Spotify/callback?code=valid-code&state=${encodeURIComponent(startBody.state)}`
      );
      assert.equal(replayRes.status, 401);
      assert.match(replayRes.headers.get('content-type'), /text\/html/);
      const replayHtml = await replayRes.text();
      assert.match(replayHtml, /PKCE verifier expired or was already consumed/);
      assert.match(replayHtml, /omnistream:provider-error/);

      const expiredState = signToken({
        purpose: 'oauth_state',
        user_id: 7,
        platform: 'Spotify',
        action: 'import',
        nonce: 'missing',
        frontend_origin: frontendOrigin,
      }, -1);
      const expiredRes = await originalFetch(
        `${baseUrl}/api/auth/Spotify/callback?code=some-code&state=${encodeURIComponent(expiredState)}`
      );
      assert.equal(expiredRes.status, 401);
      assert.match(expiredRes.headers.get('content-type'), /text\/html/);
      assert.match(await expiredRes.text(), /Invalid or expired OAuth state/);
    });
  });
  global.fetch = originalFetch;
});

test('Phase 16: callback 403 allowlist failure posts sanitized error guidance to the frontend', async () => {
  const mock = createOAuthDbMock();
  setMockPoolWithActiveUsers(db, { execute: mock.execute });
  const originalFetch = global.fetch;
  const frontendOrigin = 'https://omnistream.vercel.app';

  await withServerEnv({
    SPOTIFY_CLIENT_ID: 'sp_id',
    SPOTIFY_CLIENT_SECRET: 'sp_secret',
    SPOTIFY_REDIRECT_URI: 'https://api.example.com/api/auth/Spotify/callback',
    ALLOWED_ORIGINS: frontendOrigin,
  }, async () => {
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1:')) return originalFetch(url, opts);
      if (u === 'https://accounts.spotify.com/api/token') {
        return new Response(JSON.stringify({ access_token: 'sp_tok_failure', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u === 'https://api.spotify.com/v1/me') {
        return new Response(
          'Check settings on https://developer.spotify.com/dashboard, the user may not be registered.',
          { status: 403, headers: { 'Content-Type': 'text/plain' } }
        );
      }
      throw new Error(`Unexpected URL: ${u}`);
    };

    const userToken = signToken({ user_id: 8, username: 'friend', role: 'Listener' });
    await withServer(async (baseUrl) => {
      const startRes = await originalFetch(
        `${baseUrl}/api/auth/Spotify?action=import&frontend_origin=${encodeURIComponent(frontendOrigin)}`,
        { headers: { Authorization: `Bearer ${userToken}` } }
      );
      const startBody = await startRes.json();

      const callbackRes = await originalFetch(
        `${baseUrl}/api/auth/Spotify/callback?code=code-403&state=${encodeURIComponent(startBody.state)}`
      );
      assert.equal(callbackRes.status, 502);
      assert.match(callbackRes.headers.get('content-type'), /text\/html/);
      const html = await callbackRes.text();
      assert.match(html, /omnistream:provider-error/);
      assert.match(html, /ACCOUNT_NOT_ALLOWED/);
      assert.match(html, /User Management/i);
      assert.match(html, /Spotify Premium/i);
      assert.equal(html.includes('Check settings on'), false);
      assert.equal(html.includes('sp_tok_failure'), false);
    });
  });
  global.fetch = originalFetch;
});

test('Phase 16: catalog search surfaces YouTube timeout classification without breaking local results', async () => {
  const originalFetch = global.fetch;
  setMockPoolWithActiveUsers(db, { execute: async () => [[], []] });

  await withServerEnv({
    YOUTUBE_API_KEY: 'yt_key',
    SOUNDCLOUD_SCRAPE_ENABLED: 'false',
    PROVIDER_SEARCH_TIMEOUT_MS: '100',
  }, async () => {
    global.fetch = async (url, opts) => {
      const u = String(url);
      if (u.startsWith('http://127.0.0.1:')) return originalFetch(url, opts);
      if (opts?.signal?.aborted) {
        const err = new Error('timed out');
        err.name = 'TimeoutError';
        throw err;
      }
      return new Promise((_, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          const err = new Error('timed out');
          err.name = 'TimeoutError';
          reject(err);
        }, { once: true });
      });
    };

    await withServer(async (baseUrl) => {
      const res = await originalFetch(`${baseUrl}/api/catalog/search?q=timeout-check&providers=YouTube`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.provider_results.length, 0);
      assert.equal(body.provider_status.YouTube.status, 'timeout');
      assert.equal(body.provider_status.YouTube.code, 'TIMEOUT');
      assert.equal(body.provider_status.YouTube.operation, 'youtube.search.list');
      assert.match(body.provider_status.YouTube.recovery, /provider/i);
      assert.ok(body.provider_status.YouTube.request_id);
    });
  });
  global.fetch = originalFetch;
});

test('Spotify artist catalog collects release tracks, removes provider duplicates, and reports incomplete album reads', async () => {
  const originalFetch = global.fetch;
  const artistId = 'AbCdEfGhIjKlMnOpQrStUv';
  const albumIds = [
    'AAAAAAAAAAAAAAAAAAAAAA',
    'BBBBBBBBBBBBBBBBBBBBBB',
    'CCCCCCCCCCCCCCCCCCCCCC',
    'DDDDDDDDDDDDDDDDDDDDDD',
    'EEEEEEEEEEEEEEEEEEEEEE',
  ];
  const trackIds = [
    '1111111111111111111111',
    '2222222222222222222222',
    '3333333333333333333333',
    '4444444444444444444444',
  ];
  let failSecondAlbum = false;
  const calls = [];
  const track = (id, name, isrc) => ({
    id,
    name,
    artists: [{ id: artistId, name: 'Mock Artist' }],
    duration_ms: 180000,
    external_ids: { isrc },
    external_urls: { spotify: `https://open.spotify.com/track/${id}` },
    is_playable: true,
  });

  global.fetch = async (url) => {
    const parsed = new URL(String(url));
    calls.push(parsed.pathname + parsed.search);
    if (parsed.pathname === `/v1/artists/${artistId}`) {
      return new Response(JSON.stringify({
        id: artistId, name: 'Mock Artist', genres: ['Indie Rock'], images: [],
      }), { status: 200 });
    }
    if (parsed.pathname === `/v1/artists/${artistId}/albums`) {
      const limit = Number(parsed.searchParams.get('limit'));
      if (limit < 1 || limit > 10) {
        return new Response(JSON.stringify({ error: { status: 400, message: 'Invalid limit' } }), { status: 400 });
      }
      return new Response(JSON.stringify({
        items: albumIds.map((id, idx) => ({
          id,
          name: `Release ${idx + 1}`,
          album_type: idx === 0 ? 'album' : 'single',
          artists: [{ id: artistId, name: 'Mock Artist' }],
          total_tracks: 2,
          release_date: '2024-01-01',
        })),
        next: 'https://api.spotify.com/v1/artists/next',
      }), { status: 200 });
    }
    if (parsed.pathname === `/v1/artists/${artistId}/top-tracks`) {
      return new Response(JSON.stringify({
        tracks: [track(trackIds[0], 'Top Track', 'USAAA1111111')],
      }), { status: 200 });
    }
    const albumIndex = albumIds.indexOf(parsed.pathname.split('/')[3]);
    if (parsed.pathname.startsWith('/v1/albums/') && parsed.pathname.endsWith('/tracks')) {
      if (failSecondAlbum && albumIndex === 1) {
        return new Response('{}', { status: 503 });
      }
      const byAlbum = [
        [track(trackIds[0], 'Release Track One', 'USAAA1111111'), track(trackIds[1], 'Release Track Two', 'USAAA2222222')],
        [track(trackIds[0], 'Release Track One', 'USAAA1111111'), track(trackIds[2], 'Release Track Three', 'USAAA3333333')],
        [track(trackIds[3], 'Release Track Four', 'USAAA4444444')],
        [],
      ];
      return new Response(JSON.stringify({ items: byAlbum[albumIndex] || [] }), { status: 200 });
    }
    throw new Error(`Unexpected Spotify URL: ${parsed.href}`);
  };

  try {
    const complete = await spotifyAdapter.getArtistCatalog(artistId, { accessToken: 'mock-token', limit: 25 });
    assert.equal(complete.tracks.length, 4, 'release tracks include unheard catalog tracks and dedupe cross-release duplicates');
    assert.deepEqual(complete.tracks.map((item) => item.external_id), trackIds);
    assert.equal(complete.top_tracks.length, 1);
    assert.equal(complete.next_cursor, '4', 'release paging advances by the four albums processed');
    assert.ok(calls.some((path) => path.includes('include_groups=album,single,appears_on')));

    calls.length = 0;
    failSecondAlbum = true;
    const partial = await spotifyAdapter.getArtistCatalog(artistId, { accessToken: 'mock-token', limit: 25 });
    assert.equal(partial.availability.status, 'partial', 'a failed release track request must not be reported as a complete discography');
    assert.ok(partial.tracks.length > 0);
  } finally {
    global.fetch = originalFetch;
  }
});
