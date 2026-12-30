const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { encryptToken, decryptToken } = require('../../src/backend/services/tokenCrypto');
const { normalizeProviderTrack, getProviderStatusSummary } = require('../../src/backend/providers');

test('Phase 5: tokenCrypto AES-256-GCM roundtrip and tamper detection', () => {
  const secret = 'real_oauth_access_token_xyz';
  const encrypted = encryptToken(secret);
  assert.notEqual(encrypted, secret);
  assert.equal(encrypted.split(':').length, 3);
  assert.equal(decryptToken(encrypted), secret);

  const tampered = encrypted.slice(0, -2) + 'aa';
  assert.throws(() => decryptToken(tampered));
});

test('Phase 5: normalizeProviderTrack enforces common provider result shape', () => {
  const normalized = normalizeProviderTrack({
    provider: 'Spotify',
    external_id: '4uLU6hMCjMI75M1A2tKUQC',
    title: 'Never Gonna Give You Up',
    artists: ['Rick Astley'],
    duration_ms: 213573,
    isrc: 'GBARL9300135',
    canonical_url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC',
    embed_url: 'https://open.spotify.com/embed/track/4uLU6hMCjMI75M1A2tKUQC',
    playable: true,
  });

  assert.equal(normalized.provider, 'Spotify');
  assert.equal(normalized.duration_ms, 213573);
  assert.equal(normalized.playable, true);
  assert.ok(normalized.checked_at);
  assert.throws(() => normalizeProviderTrack({ provider: 'Spotify' }), TypeError);
});

test('Phase 5: real OAuth callback, token encryption at rest, refresh, and disconnect', async () => {
  const savedConnections = new Map();
  const pkceStates = new Map();

  setMockPoolWithActiveUsers(db, {
    execute: async (sql, params = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.startsWith('DELETE FROM OAuth_PKCE_States WHERE expires_at')) {
        return [{ affectedRows: 0 }, []];
      }
      if (q.startsWith('INSERT INTO OAuth_PKCE_States')) {
        const [nonce, userId, platform, action, encryptedVerifier, expiresAt] = params;
        pkceStates.set(nonce, {
          nonce,
          userId,
          platform,
          action,
          encryptedVerifier,
          expiresAt,
          consumed: false,
        });
        return [{ affectedRows: 1 }, []];
      }
      if (q.startsWith('UPDATE OAuth_PKCE_States')) {
        const [nonce, userId, platform, action] = params;
        const state = pkceStates.get(nonce);
        const valid = state &&
          state.userId === userId &&
          state.platform === platform &&
          state.action === action &&
          !state.consumed &&
          new Date(state.expiresAt).getTime() > Date.now();
        if (!valid) return [{ affectedRows: 0 }, []];
        state.consumed = true;
        return [{ affectedRows: 1 }, []];
      }
      if (q.startsWith('SELECT code_verifier_encrypted FROM OAuth_PKCE_States')) {
        const [nonce, userId, platform, action] = params;
        const state = pkceStates.get(nonce);
        if (!state || state.userId !== userId || state.platform !== platform || state.action !== action) {
          return [[], []];
        }
        return [[{ code_verifier_encrypted: state.encryptedVerifier }], []];
      }
      if (q.startsWith('DELETE FROM OAuth_PKCE_States WHERE nonce = ?')) {
        pkceStates.delete(params[0]);
        return [{ affectedRows: 1 }, []];
      }
      if (q.startsWith('INSERT INTO Connected_Accounts')) {
        const [userId, platform, extId, encAccess, encRefresh] = params;
        savedConnections.set(`${userId}:${platform}`, {
          connection_id: 1,
          user_id: userId,
          platform_name: platform,
          external_user_id: extId,
          access_token: encAccess,
          refresh_token: encRefresh,
          token_expires_at: '2026-12-09 17:00:00',
          last_synced_at: null,
        });
        return [{ affectedRows: 1 }, []];
      }
      if (q.includes('SELECT connection_id, platform_name, external_user_id')) {
        const row = savedConnections.get(`${params[0]}:Spotify`);
        if (!row) return [[], []];
        return [[{
          connection_id: row.connection_id,
          platform_name: row.platform_name,
          external_user_id: row.external_user_id,
          token_expires_at: row.token_expires_at,
          last_synced_at: row.last_synced_at,
        }], []];
      }
      if (q.includes('SELECT connection_id, refresh_token')) {
        const row = savedConnections.get(`${params[0]}:${params[1]}`);
        return [row ? [row] : [], []];
      }
      if (q.startsWith('UPDATE Connected_Accounts')) {
        const [encAccess, encRefresh, _exp, _scopes, _cid, userId] = params;
        const row = savedConnections.get(`${userId}:Spotify`);
        if (row) {
          row.access_token = encAccess;
          row.refresh_token = encRefresh;
        }
        return [{ affectedRows: 1 }, []];
      }
      if (q.includes('SELECT connection_id, access_token')) {
        const row = savedConnections.get(`${params[0]}:${params[1]}`);
        return [row ? [row] : [], []];
      }
      if (q.startsWith('DELETE FROM Connected_Accounts')) {
        savedConnections.delete(`${params[1]}:Spotify`);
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
  process.env.SPOTIFY_CLIENT_ID = 'test_sp_id';
  process.env.SPOTIFY_CLIENT_SECRET = 'test_sp_secret';
  process.env.SPOTIFY_REDIRECT_URI = 'http://localhost:3001/api/auth/Spotify/callback';

  const originalFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    // Allow local test server requests through
    if (u.startsWith('http://127.0.0.1:')) {
      return originalFetch(url, opts);
    }
    if (u === 'https://accounts.spotify.com/api/token') {
      const bodyStr = String(opts?.body || '');
      if (bodyStr.includes('grant_type=refresh_token')) {
        return new Response(
          JSON.stringify({ access_token: 'sp_refreshed_tok', expires_in: 3600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          access_token: 'sp_real_access_tok',
          refresh_token: 'sp_real_refresh_tok',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (u === 'https://api.spotify.com/v1/me') {
      return new Response(JSON.stringify({ id: 'real_spotify_user_99' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected fetch URL in test: ${u}`);
  };

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const userToken = signToken({ user_id: 7, username: 'ali_dev', role: 'Creator' });

    const statusRes = await originalFetch(`${baseUrl}/api/auth/providers/status`);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.providers.Spotify.configured, true);
    assert.equal(getProviderStatusSummary().Spotify.configured, true);

    const initRes = await originalFetch(`${baseUrl}/api/auth/Spotify`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(initRes.status, 200);
    const initBody = await initRes.json();
    assert.ok(initBody.authorization_url.includes('test_sp_id'));

    const cbRes = await originalFetch(
      `${baseUrl}/api/auth/Spotify/callback?code=real_auth_code&state=${encodeURIComponent(initBody.state)}`
    );
    assert.equal(cbRes.status, 200);
    const cbBody = await cbRes.json();
    assert.equal(cbBody.external_user_id, 'real_spotify_user_99');

    // Verify tokens are encrypted at rest in DB
    const stored = savedConnections.get('7:Spotify');
    assert.notEqual(stored.access_token, 'sp_real_access_tok');
    assert.equal(decryptToken(stored.access_token), 'sp_real_access_tok');

    // Verify connections/me never exposes tokens
    const connRes = await originalFetch(`${baseUrl}/api/auth/connections/me`, {
      headers: { Authorization: `Bearer ${userToken}` },
    });
    const connBody = await connRes.json();
    assert.equal(connBody.connections.length, 1);
    assert.equal(connBody.connections[0].access_token, undefined);

    // Refresh token flow
    const refRes = await originalFetch(`${baseUrl}/api/auth/Spotify/refresh`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(refRes.status, 200);
    assert.equal(decryptToken(savedConnections.get('7:Spotify').access_token), 'sp_refreshed_tok');

    // Disconnect flow
    const delRes = await originalFetch(`${baseUrl}/api/auth/Spotify`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal(savedConnections.has('7:Spotify'), false);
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
