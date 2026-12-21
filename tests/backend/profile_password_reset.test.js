const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

process.env.AUTH_SECRET = 'profile-reset-tests-only';
process.env.RESEND_API_KEY = 're_test_key';
process.env.RESEND_FROM = 'OmniStream <no-reply@example.test>';
process.env.ALLOWED_ORIGINS = 'https://omni-stream.live';
process.env.STORAGE_BACKEND = 'local';

const mailer = require('../../src/backend/services/mailer');
const sentEmails = [];
let failEmailDelivery = false;
mailer.sendPasswordReset = async (message) => {
  if (failEmailDelivery) throw new Error('test email delivery failure');
  sentEmails.push(message);
};

const app = require('../../src/backend/app');
const db = require('../../src/backend/config/db');
const { signToken, hashPassword, verifyPassword } = require('../../src/backend/middleware/auth');
const { MAX_AVATAR_BYTES, writeAvatarFile } = require('../../src/backend/services/mediaStorage');

const user = {
  user_id: 7,
  username: 'listener',
  email: 'listener@example.test',
  role: 'Listener',
  account_status: 'Active',
  email_verified: true,
  auth_version: 0,
  password_hash: hashPassword('old-password'),
  avatar_storage_key: null,
  avatar_mime_type: null,
  avatar_url: null,
};
let rateBuckets;
let resetToken;

function execute(sql, params = []) {
  const query = String(sql).replace(/\s+/g, ' ').trim();
  if (query.startsWith('SELECT user_id, role, account_status, auth_version FROM Users')) {
    const userId = Number(params[0]);
    return [[userId === user.user_id || userId === 8 ? {
      user_id: userId,
      role: 'Listener',
      account_status: 'Active',
      auth_version: userId === user.user_id ? user.auth_version : 0,
    } : undefined].filter(Boolean), []];
  }
  if (query.startsWith('SELECT user_id, username, email, avatar_storage_key FROM Users')) {
    return [[user.user_id === Number(params[0]) ? { ...user } : undefined].filter(Boolean), []];
  }
  if (query.startsWith('SELECT avatar_storage_key, avatar_mime_type FROM Users WHERE user_id = ? LIMIT 1')) {
    return [[user.user_id === Number(params[0]) ? {
      avatar_storage_key: user.avatar_storage_key,
      avatar_mime_type: user.avatar_mime_type,
    } : undefined].filter(Boolean), []];
  }
  if (query.startsWith('SELECT avatar_storage_key, avatar_mime_type FROM Users WHERE user_id = ? AND account_status')) {
    return [[user.user_id === Number(params[0]) && user.account_status === 'Active' ? {
      avatar_storage_key: user.avatar_storage_key,
      avatar_mime_type: user.avatar_mime_type,
    } : undefined].filter(Boolean), []];
  }
  if (query.startsWith('SELECT COUNT(*) AS uses_count FROM Users')) {
    return [[{ uses_count: user.avatar_storage_key === params[0] ? 1 : 0 }], []];
  }
  if (query.startsWith('SELECT user_id, email FROM Users')) {
    return [[user.email === params[0] && user.email_verified && user.account_status === 'Active'
      ? { user_id: user.user_id, email: user.email }
      : undefined].filter(Boolean), []];
  }
  if (query.startsWith('UPDATE Users SET username')) {
    if (user.username !== params[0] && params[0] === 'taken') {
      const error = new Error('duplicate');
      error.code = 'ER_DUP_ENTRY';
      throw error;
    }
    user.username = params[0];
    return [{ affectedRows: 1 }, []];
  }
  if (query.startsWith('DELETE FROM Password_Reset_Rate_Limits')) return [{ affectedRows: 0 }, []];
  if (query.startsWith('INSERT INTO Password_Reset_Rate_Limits')) {
    const [key] = params;
    rateBuckets.set(key, (rateBuckets.get(key) || 0) + 1);
    return [{ affectedRows: 1 }, []];
  }
  if (query.startsWith('SELECT request_count FROM Password_Reset_Rate_Limits')) {
    return [[{ request_count: rateBuckets.get(params[0]) || 0 }], []];
  }
  if (query.startsWith('UPDATE Password_Reset_Tokens SET consumed_at')) {
    if (resetToken?.user_id === Number(params[0]) && resetToken.token_hash === params[1]) resetToken.consumed = true;
    return [{ affectedRows: 1 }, []];
  }
  throw new Error(`Unexpected database query: ${query}`);
}

function transactionExecute(sql, params = []) {
  const query = String(sql).replace(/\s+/g, ' ').trim();
  if (query.startsWith('INSERT INTO Password_Reset_Rate_Limits')) {
    const [key] = params;
    rateBuckets.set(key, (rateBuckets.get(key) || 0) + 1);
    return [{ affectedRows: 1 }, []];
  }
  if (query.startsWith('SELECT request_count FROM Password_Reset_Rate_Limits')) {
    return [[{ request_count: rateBuckets.get(params[0]) || 0 }], []];
  }
  if (query.startsWith('SELECT user_id FROM Users WHERE user_id = ? AND account_status')) {
    return [[user.user_id === Number(params[0]) && user.account_status === 'Active' && user.email_verified
      ? { user_id: user.user_id }
      : undefined].filter(Boolean), []];
  }
  if (query.startsWith('SELECT user_id FROM Users WHERE user_id = ? FOR UPDATE')) {
    return [[user.user_id === Number(params[0]) ? { user_id: user.user_id } : undefined].filter(Boolean), []];
  }
  if (query.startsWith('SELECT avatar_storage_key FROM Users WHERE user_id = ? FOR UPDATE')) {
    return [[user.user_id === Number(params[0]) ? { avatar_storage_key: user.avatar_storage_key } : undefined].filter(Boolean), []];
  }
  if (query.startsWith('INSERT INTO Password_Reset_Tokens')) {
    resetToken = { user_id: Number(params[0]), token_hash: params[1], consumed: false, expired: false };
    return [{ affectedRows: 1 }, []];
  }
  if (query.startsWith('SELECT user_id FROM Password_Reset_Tokens WHERE token_hash = ? LIMIT 1')) {
    return [[resetToken?.token_hash === params[0] ? { user_id: resetToken.user_id } : undefined].filter(Boolean), []];
  }
  if (query.startsWith('SELECT user_id FROM Password_Reset_Tokens') && query.includes('consumed_at IS NULL')) {
    return [[resetToken?.user_id === Number(params[0]) && resetToken.token_hash === params[1] && !resetToken.consumed && !resetToken.expired
      ? { user_id: resetToken.user_id }
      : undefined].filter(Boolean), []];
  }
  if (query.startsWith('UPDATE Users SET password_hash')) {
    user.password_hash = params[0];
    user.auth_version += 1;
    return [{ affectedRows: 1 }, []];
  }
  if (query.startsWith('UPDATE Password_Reset_Tokens SET consumed_at = NOW() WHERE user_id')) {
    if (resetToken?.user_id === Number(params[0])) resetToken.consumed = true;
    return [{ affectedRows: 1 }, []];
  }
  if (query.startsWith('DELETE FROM Login_OTP_Challenges')) return [{ affectedRows: 1 }, []];
  if (query.startsWith('UPDATE Users SET avatar_storage_key = ?, avatar_mime_type')) {
    [user.avatar_storage_key, user.avatar_mime_type] = params;
    user.avatar_url = '/api/users/me/avatar';
    return [{ affectedRows: 1 }, []];
  }
  if (query.startsWith('UPDATE Users SET avatar_storage_key = NULL')) {
    user.avatar_storage_key = null;
    user.avatar_mime_type = null;
    user.avatar_url = null;
    return [{ affectedRows: 1 }, []];
  }
  throw new Error(`Unexpected transaction query: ${query}`);
}

function resetFixture() {
  Object.assign(user, {
    user_id: 7,
    username: 'listener',
    email: 'listener@example.test',
    role: 'Listener',
    account_status: 'Active',
    email_verified: true,
    auth_version: 0,
    password_hash: hashPassword('old-password'),
    avatar_storage_key: null,
    avatar_mime_type: null,
    avatar_url: null,
  });
  rateBuckets = new Map();
  resetToken = null;
  sentEmails.length = 0;
  failEmailDelivery = false;

  const connection = {
    execute: async (sql, params) => transactionExecute(sql, params),
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };
  db.setPool({
    execute: async (sql, params) => execute(sql, params),
    getConnection: async () => connection,
  });
}

async function withServer(run) {
  resetFixture();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await run(baseUrl);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function authHeaders(token = signToken({ user_id: 7, username: user.username, role: user.role, auth_version: 0 })) {
  return { Authorization: `Bearer ${token}` };
}

function pngFixture() {
  return Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/r3cAAAAASUVORK5CYII=', 'base64');
}

function waitForBackgroundWork() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('profile is self-only; avatar upload validates, stores privately, and cleans replaced files', async () => {
  const mediaDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omnistream-profile-'));
  const previousDir = process.env.MEDIA_STORAGE_DIR;
  process.env.MEDIA_STORAGE_DIR = mediaDir;
  try {
    await withServer(async (baseUrl) => {
      const token = signToken({ user_id: 7, username: 'listener', role: 'Listener', auth_version: 0 });
      const profileResponse = await fetch(`${baseUrl}/api/users/me/profile`, { headers: authHeaders(token) });
      assert.equal(profileResponse.status, 200);
      assert.equal((await profileResponse.json()).profile.user_id, 7);

      const update = await fetch(`${baseUrl}/api/users/me/profile`, {
        method: 'PATCH',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: 8, username: 'renamed' }),
      });
      assert.equal(update.status, 200);
      assert.equal(user.username, 'renamed');

      const otherProfile = await fetch(`${baseUrl}/api/users/8/profile`, { headers: authHeaders(token) });
      assert.equal(otherProfile.status, 404);

      const invalid = await fetch(`${baseUrl}/api/users/me/avatar`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'image/png' },
        body: Buffer.from('not a PNG'),
      });
      assert.equal(invalid.status, 415);

      const oversized = await fetch(`${baseUrl}/api/users/me/avatar`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'image/png' },
        body: Buffer.alloc(MAX_AVATAR_BYTES + 1),
      });
      assert.equal(oversized.status, 413);

      const valid = await fetch(`${baseUrl}/api/users/me/avatar`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'image/png' },
        body: pngFixture(),
      });
      assert.equal(valid.status, 200);
      const firstKey = user.avatar_storage_key;
      assert.match(firstKey, /^avatars\/7\/[a-f0-9-]+\.png$/);
      assert.equal(await fs.promises.readFile(path.join(mediaDir, ...firstKey.split('/'))).then(() => true), true);

      const wrongMime = await fetch(`${baseUrl}/api/users/me/avatar`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'image/jpeg' },
        body: pngFixture(),
      });
      assert.equal(wrongMime.status, 415);

      const replacement = await fetch(`${baseUrl}/api/users/me/avatar`, {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'image/png' },
        body: pngFixture(),
      });
      assert.equal(replacement.status, 200);
      assert.notEqual(user.avatar_storage_key, firstKey);
      await assert.rejects(fs.promises.access(path.join(mediaDir, ...firstKey.split('/'))));

      const image = await fetch(`${baseUrl}/api/users/me/avatar`, { headers: authHeaders(token) });
      assert.equal(image.status, 200);
      assert.equal(image.headers.get('content-type'), 'image/png');
      assert.equal(image.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(Buffer.from(await image.arrayBuffer()), pngFixture());

      const anotherUserToken = signToken({
        user_id: 8,
        username: 'another-listener',
        role: 'Listener',
        auth_version: 0,
      });
      const sharedImage = await fetch(`${baseUrl}/api/users/7/avatar`, {
        headers: authHeaders(anotherUserToken),
      });
      assert.equal(sharedImage.status, 200);
      assert.equal(sharedImage.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(Buffer.from(await sharedImage.arrayBuffer()), pngFixture());

      const privateImageUnauthenticated = await fetch(`${baseUrl}/api/users/7/avatar`);
      assert.equal(privateImageUnauthenticated.status, 401);

      const removed = await fetch(`${baseUrl}/api/users/me/avatar`, { method: 'DELETE', headers: authHeaders(token) });
      assert.equal(removed.status, 200);
      assert.equal(user.avatar_storage_key, null);
    });
  } finally {
    if (previousDir === undefined) delete process.env.MEDIA_STORAGE_DIR;
    else process.env.MEDIA_STORAGE_DIR = previousDir;
    await fs.promises.rm(mediaDir, { recursive: true, force: true });
  }
});

test('avatar storage uses a user-scoped server key and mocked S3 upload', async () => {
  const keys = ['STORAGE_BACKEND', 'S3_BUCKET', 'S3_REGION', 'S3_ENDPOINT', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const previousFetch = global.fetch;
  const requests = [];
  process.env.STORAGE_BACKEND = 's3';
  process.env.S3_BUCKET = 'profile-media';
  process.env.S3_REGION = 'us-east-1';
  process.env.S3_ENDPOINT = 'https://objects.example.test';
  process.env.S3_ACCESS_KEY_ID = 'test-access';
  process.env.S3_SECRET_ACCESS_KEY = 'test-secret';
  global.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    return { ok: true, status: 200 };
  };
  try {
    const stored = await writeAvatarFile(pngFixture(), 'image/png', 7);
    assert.match(stored.storageKey, /^avatars\/7\/[a-f0-9-]+\.png$/);
    assert.match(requests[0].url, /\/profile-media\/avatars\/7\//);
    assert.equal(requests[0].options.method, 'PUT');
    assert.equal(requests[0].options.headers['content-type'], 'image/png');
  } finally {
    global.fetch = previousFetch;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('password reset is generic for unknown users and email delivery failure does not reveal accounts', async () => {
  await withServer(async (baseUrl) => {
    const request = (email) => fetch(`${baseUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const known = await request(user.email);
    const knownBody = await known.json();
    assert.equal(known.status, 202);
    assert.deepEqual(knownBody, {
      message: 'If an eligible account matches that address, password reset instructions will be sent.',
    });
    await waitForBackgroundWork();
    assert.equal(sentEmails.length, 1);
    const resetUrl = new URL(sentEmails[0].resetUrl);
    assert.equal(resetUrl.origin, 'https://omni-stream.live');
    const token = new URLSearchParams(resetUrl.hash.slice(1)).get('password_reset');
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.equal(JSON.stringify(knownBody).includes(token), false);
    assert.equal(resetToken.token_hash.length, 64);
    assert.notEqual(resetToken.token_hash, token);

    const unknown = await request('missing@example.test');
    assert.equal(unknown.status, known.status);
    assert.deepEqual(await unknown.json(), knownBody);
    assert.equal(sentEmails.length, 1);

    failEmailDelivery = true;
    const failedDelivery = await request(user.email);
    assert.equal(failedDelivery.status, 202);
    assert.deepEqual(await failedDelivery.json(), knownBody);
    await waitForBackgroundWork();
    assert.equal(resetToken.consumed, true);
  });
});

test('password reset shows a generic unavailable state when email configuration is missing', async () => {
  const keys = ['RESEND_API_KEY', 'RESEND_FROM', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  try {
    await withServer(async (baseUrl) => {
      const request = (email) => fetch(`${baseUrl}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const known = await request(user.email);
      const unknown = await request('missing@example.test');
      assert.equal(known.status, 503);
      assert.equal(unknown.status, known.status);
      const knownBody = await known.json();
      assert.deepEqual(await unknown.json(), knownBody);
      assert.deepEqual(knownBody, {
        error: 'Password reset email is temporarily unavailable. Please try again later.',
      });
      assert.equal(sentEmails.length, 0);
    });
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('password reset rate limits by email and IP without account-specific responses', async () => {
  await withServer(async (baseUrl) => {
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const response = await fetch(`${baseUrl}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'rate-limited@example.test' }),
      });
      assert.equal(response.status, attempt <= 3 ? 202 : 429);
    }
    assert.equal(sentEmails.length, 0);
  });
});

test('password reset rejects invalid, expired, and reused tokens and revokes older sessions on success', async () => {
  await withServer(async (baseUrl) => {
    const oldToken = signToken({ user_id: 7, username: 'listener', role: 'Listener', auth_version: 0 });
    const requestReset = async () => {
      const response = await fetch(`${baseUrl}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: user.email }),
      });
      assert.equal(response.status, 202);
      const url = new URL(sentEmails.at(-1).resetUrl);
      return new URLSearchParams(url.hash.slice(1)).get('password_reset');
    };
    const confirm = (token, password = 'new-password') => fetch(`${baseUrl}/api/auth/password-reset/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, password }),
    });

    const expiredToken = await requestReset();
    await waitForBackgroundWork();
    resetToken.expired = true;
    assert.equal((await confirm(expiredToken)).status, 400);
    assert.equal((await confirm('invalid')).status, 400);

    const validToken = await requestReset();
    await waitForBackgroundWork();
    assert.equal((await confirm(validToken, 'short')).status, 400);
    assert.equal((await confirm(validToken, { malformed: true })).status, 400);
    const completed = await confirm(validToken);
    assert.equal(completed.status, 200);
    assert.deepEqual(await completed.json(), { password_reset: true });
    assert.equal(verifyPassword('new-password', user.password_hash), true);
    assert.equal(user.auth_version, 1);

    const replay = await confirm(validToken);
    assert.equal(replay.status, 400);
    const oldSession = await fetch(`${baseUrl}/api/users/me/profile`, { headers: authHeaders(oldToken) });
    assert.equal(oldSession.status, 401);
  });
});
