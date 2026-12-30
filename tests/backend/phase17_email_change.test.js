const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.AUTH_SECRET = 'phase17-email-change-tests-only';
process.env.RESEND_API_KEY = 're_phase17_test_key';
process.env.RESEND_FROM = 'OmniStream <no-reply@example.test>';
process.env.ALLOWED_ORIGINS = 'https://omni-stream.live';

const db = require('../../src/backend/config/db');
const mailer = require('../../src/backend/services/mailer');
const app = require('../../src/backend/app');
const { signToken, hashPassword, verifyPassword } = require('../../src/backend/middleware/auth');
const { keyedHash, MAX_ATTEMPTS, OTP_TTL_SECONDS } = require('../../src/backend/services/emailChange');
const { verifyLoginCode, keyedHash: otpKeyedHash } = require('../../src/backend/services/registrationOtp');

const sentOtpEmails = [];
mailer.sendEmailChangeOtp = async (message) => {
  sentOtpEmails.push(message);
};
mailer.sendPasswordReset = async () => {};

function makeUser(overrides = {}) {
  return {
    user_id: 7,
    username: 'ali_dev',
    email: 'old@example.test',
    role: 'Listener',
    account_status: 'Active',
    email_verified: false,
    auth_version: 3,
    password_hash: hashPassword('correct-horse'),
    avatar_storage_key: null,
    ...overrides,
  };
}

let user;
let otherUser;
let rateBuckets;
let challenges;
let resetTokens;
let loginChallenges;
let auditLogs;

function resetFixture() {
  user = makeUser();
  otherUser = makeUser({
    user_id: 8,
    username: 'other_dev',
    email: 'taken@example.test',
    email_verified: true,
    auth_version: 0,
  });
  rateBuckets = new Map();
  challenges = new Map();
  resetTokens = [];
  loginChallenges = new Map();
  auditLogs = [];
  sentOtpEmails.length = 0;

  const connection = {
    execute: async (sql, params = []) => runSql(sql, params),
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };
  db.setPool({
    execute: async (sql, params = []) => runSql(sql, params),
    getConnection: async () => connection,
  });
}

function runSql(sql, params = []) {
  const q = String(sql).replace(/\s+/g, ' ').trim();

  if (q.startsWith('DELETE FROM Email_Change_Rate_Limits WHERE window_started_at')) return [{ affectedRows: 0 }, []];
  if (q.startsWith('INSERT INTO Email_Change_Rate_Limits')) {
    const [key] = params;
    rateBuckets.set(key, Math.min((rateBuckets.get(key) || 0) + 1, 100));
    return [{ affectedRows: 1 }, []];
  }
  if (q.startsWith('SELECT request_count, window_started_at, GREATEST')) {
    return [[{
      request_count: rateBuckets.get(params[0]) || 0,
      window_started_at: new Date(Date.now() - 1000).toISOString(),
      retry_after_seconds: 900,
    }], []];
  }
  if (q.startsWith('DELETE FROM Password_Reset_Rate_Limits')) return [{ affectedRows: 0 }, []];
  if (q.startsWith('INSERT INTO Password_Reset_Rate_Limits')) return [{ affectedRows: 1 }, []];
  if (q.startsWith('SELECT request_count FROM Password_Reset_Rate_Limits')) return [[{ request_count: 0 }], []];

  if (q.startsWith('SELECT user_id, role, account_status, auth_version FROM Users WHERE user_id = ? LIMIT 1')) {
    const row = [user, otherUser].find((u) => u.user_id === Number(params[0]));
    return [[row ? {
      user_id: row.user_id,
      role: row.role,
      account_status: row.account_status,
      auth_version: row.auth_version,
    } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('SELECT user_id, username, email, password_hash, role, account_status, auth_version, avatar_storage_key FROM Users WHERE user_id = ? LIMIT 1')) {
    return [[Number(params[0]) === user.user_id ? { ...user } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('SELECT user_id, username, email, avatar_storage_key FROM Users WHERE user_id = ? LIMIT 1')) {
    return [[Number(params[0]) === user.user_id ? { ...user } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('SELECT user_id, username, email, role, account_status, auth_version FROM Users WHERE user_id = ? FOR UPDATE')) {
    return [[Number(params[0]) === user.user_id ? { ...user } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('SELECT user_id, username, email, role, account_status, auth_version, avatar_storage_key FROM Users WHERE user_id = ? FOR UPDATE')) {
    return [[Number(params[0]) === user.user_id ? { ...user } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('SELECT user_id FROM Users WHERE email = ? AND user_id <> ? LIMIT 1')) {
    const row = [user, otherUser].find((u) => u.email === params[0] && u.user_id !== Number(params[1]));
    return [[row ? { user_id: row.user_id } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('SELECT user_id FROM Users WHERE email = ? LIMIT 1')) {
    const row = [user, otherUser].find((u) => u.email === params[0]);
    return [[row ? { user_id: row.user_id } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('SELECT user_id, email FROM Users WHERE email = ?')) {
    return [[user.email === params[0] && user.email_verified && user.account_status === 'Active'
      ? { user_id: user.user_id, email: user.email }
      : undefined].filter(Boolean), []];
  }
  if (q.startsWith('SELECT user_id FROM Users WHERE user_id = ? AND account_status =') && q.includes('email = ? FOR UPDATE')) {
    return [[user.user_id === Number(params[0]) && user.email_verified && user.email === params[1]
      ? { user_id: user.user_id }
      : undefined].filter(Boolean), []];
  }
  if (q.startsWith('SELECT user_id FROM Users WHERE user_id = ? FOR UPDATE')) {
    return [[user.user_id === Number(params[0]) ? { user_id: user.user_id } : undefined].filter(Boolean), []];
  }

  if (q.startsWith('DELETE FROM Email_Change_Challenges WHERE user_id = ? AND consumed_at IS NULL')) {
    for (const [id, row] of challenges.entries()) {
      if (row.user_id === Number(params[0]) && !row.consumed_at) challenges.delete(id);
    }
    return [{ affectedRows: 1 }, []];
  }
  if (q.startsWith('INSERT INTO Email_Change_Challenges')) {
    const [challengeId, userId, authVersion, newEmail, otpHash, , ipHash] = params;
    challenges.set(challengeId, {
      challenge_id: challengeId,
      user_id: Number(userId),
      auth_version: Number(authVersion),
      new_normalized_email: newEmail,
      otp_hash: otpHash,
      expires_at: new Date(Date.now() + OTP_TTL_SECONDS * 1000).toISOString(),
      attempts: 0,
      consumed_at: null,
      ip_hash: ipHash,
    });
    return [{ affectedRows: 1 }, []];
  }
  if (q.startsWith('SELECT challenge_id, user_id, auth_version, new_normalized_email, otp_hash, expires_at, attempts, consumed_at FROM Email_Change_Challenges WHERE challenge_id = ? AND user_id = ? FOR UPDATE')) {
    const row = challenges.get(params[0]);
    return [[row && row.user_id === Number(params[1]) ? { ...row } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('UPDATE Email_Change_Challenges SET attempts = attempts + 1 WHERE challenge_id = ?')) {
    const row = challenges.get(params[0]);
    if (row) row.attempts += 1;
    return [{ affectedRows: row ? 1 : 0 }, []];
  }
  if (q.startsWith('UPDATE Email_Change_Challenges SET consumed_at = NOW(), otp_hash = REPEAT')) {
    if (q.includes('WHERE challenge_id = ?')) {
      const row = challenges.get(params[0]);
      if (row) {
        row.consumed_at = new Date().toISOString();
        row.otp_hash = '0'.repeat(64);
      }
    } else if (q.includes('WHERE user_id = ?')) {
      for (const row of challenges.values()) {
        if (row.user_id === Number(params[0]) && !row.consumed_at && row.challenge_id !== params[1]) {
          row.consumed_at = new Date().toISOString();
          row.otp_hash = '0'.repeat(64);
        }
      }
    }
    return [{ affectedRows: 1 }, []];
  }
  if (q.startsWith('DELETE FROM Email_Change_Challenges WHERE challenge_id = ? AND consumed_at IS NULL')) {
    const row = challenges.get(params[0]);
    if (row && !row.consumed_at) challenges.delete(params[0]);
    return [{ affectedRows: 1 }, []];
  }

  if (q.startsWith('UPDATE Users SET email = ?, email_verified = TRUE, auth_version = auth_version + 1 WHERE user_id = ?')) {
    user.email = params[0];
    user.email_verified = true;
    user.auth_version += 1;
    return [{ affectedRows: 1 }, []];
  }
  if (q.startsWith('UPDATE Password_Reset_Tokens SET consumed_at = NOW() WHERE user_id = ? AND consumed_at IS NULL')) {
    for (const token of resetTokens) {
      if (token.user_id === Number(params[0]) && !token.consumed_at) token.consumed_at = new Date().toISOString();
    }
    return [{ affectedRows: 1 }, []];
  }
  if (q.startsWith('INSERT INTO Password_Reset_Tokens')) {
    resetTokens.push({ user_id: Number(params[0]), token_hash: params[1], consumed_at: null });
    return [{ affectedRows: 1 }, []];
  }
  if (q.startsWith('UPDATE Password_Reset_Tokens SET consumed_at = NOW() WHERE user_id = ? AND token_hash = ?')) {
    const token = resetTokens.find((t) => t.user_id === Number(params[0]) && t.token_hash === params[1]);
    if (token) token.consumed_at = new Date().toISOString();
    return [{ affectedRows: 1 }, []];
  }

  if (q.startsWith('SELECT challenge_id, user_id, normalized_email, otp_hash, expires_at, attempts, consumed_at FROM Login_OTP_Challenges WHERE challenge_id = ? FOR UPDATE')) {
    const row = loginChallenges.get(params[0]);
    return [[row ? { ...row } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('SELECT COUNT(*) AS hits FROM OTP_Abuse_Events')) return [[{ hits: 0 }], []];
  if (q.startsWith('INSERT INTO OTP_Abuse_Events')) return [{ affectedRows: 1 }, []];
  if (q.startsWith('UPDATE Login_OTP_Challenges SET consumed_at = NOW(), otp_hash = REPEAT')) {
    const row = loginChallenges.get(params[0]);
    if (row) {
      row.consumed_at = new Date().toISOString();
      row.otp_hash = '0'.repeat(64);
    }
    return [{ affectedRows: 1 }, []];
  }
  if (q.startsWith('UPDATE Users SET email_verified = TRUE WHERE user_id = ?')) {
    user.email_verified = true;
    return [{ affectedRows: 1 }, []];
  }
  if (q.startsWith('INSERT INTO Audit_Logs')) {
    auditLogs.push({ action: params[1], outcome: params[4] });
    return [{ affectedRows: 1 }, []];
  }
  if (q.startsWith('DELETE FROM')) return [{ affectedRows: 0 }, []];

  throw new Error(`Unexpected database query: ${q}`);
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

function authHeaders(token) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

function currentToken() {
  return signToken({
    user_id: user.user_id,
    username: user.username,
    role: user.role,
    auth_version: user.auth_version,
  });
}

test('Phase 17: email change request validates email, password, conflicts, and sends a hashed OTP', async () => {
  resetFixture();
  await withServer(async (baseUrl) => {
    const token = currentToken();
    const request = (body) => fetch(`${baseUrl}/api/users/me/email-change/request`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify(body),
    });

    const malformed = await request({ email: 'not-an-email', current_password: 'correct-horse' });
    assert.equal(malformed.status, 400);
    assert.equal(sentOtpEmails.length, 0);

    const badPassword = await request({ email: 'fresh@example.test', current_password: 'wrong-password' });
    assert.equal(badPassword.status, 403);
    assert.equal(sentOtpEmails.length, 0);
    assert.ok(auditLogs.some((log) => log.action === 'email_change_request' && log.outcome === 'Denied'));

    const sameEmail = await request({ email: 'OLD@EXAMPLE.TEST', current_password: 'correct-horse' });
    assert.equal(sameEmail.status, 400);
    assert.equal(sentOtpEmails.length, 0);

    const duplicate = await request({ email: 'TAKEN@example.test', current_password: 'correct-horse' });
    assert.equal(duplicate.status, 409);
    assert.equal(sentOtpEmails.length, 0);

    const ok = await request({ email: '  Fresh@Example.Test  ', current_password: 'correct-horse' });
    assert.equal(ok.status, 202);
    const body = await ok.json();
    assert.equal(body.expires_in_seconds, OTP_TTL_SECONDS);
    assert.equal(typeof body.challenge_id, 'string');
    assert.equal(sentOtpEmails.length, 1);
    assert.equal(sentOtpEmails[0].to, 'fresh@example.test');

    const challenge = challenges.get(body.challenge_id);
    assert.ok(challenge, 'challenge must be persisted');
    assert.equal(challenge.new_normalized_email, 'fresh@example.test');
    assert.equal(challenge.auth_version, user.auth_version);
    assert.equal(challenge.otp_hash, keyedHash(sentOtpEmails[0].code, 'otp'));
    assert.notEqual(challenge.otp_hash, sentOtpEmails[0].code);

    // Requesting a new code invalidates the previous unconsumed challenge for this user.
    const second = await request({ email: 'another@example.test', current_password: 'correct-horse' });
    assert.equal(second.status, 202);
    assert.equal(challenges.has(body.challenge_id), false);
    assert.equal(sentOtpEmails.length, 2);
  });
});

test('Phase 17: email change confirm enforces attempt/expiry/version/conflict limits and replaces sessions', async () => {
  resetFixture();
  await withServer(async (baseUrl) => {
    const oldToken = currentToken();
    const request = (body) => fetch(`${baseUrl}/api/users/me/email-change/request`, {
      method: 'POST',
      headers: authHeaders(oldToken),
      body: JSON.stringify(body),
    });
    const confirm = (body, token = oldToken) => fetch(`${baseUrl}/api/users/me/email-change/confirm`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify(body),
    });

    const start = await request({ email: 'new@example.test', current_password: 'correct-horse' });
    assert.equal(start.status, 202);
    const { challenge_id: challengeId } = await start.json();
    const code = sentOtpEmails[sentOtpEmails.length - 1].code;

    const badCode = await confirm({ challenge_id: challengeId, code: '000000' });
    assert.equal(badCode.status, 400);
    assert.equal(challenges.get(challengeId).attempts, 1);
    assert.equal(user.email, 'old@example.test');

    // Exhaust remaining attempts, then hit the 429 attempt cap.
    for (let i = 1; i < MAX_ATTEMPTS; i += 1) {
      const res = await confirm({ challenge_id: challengeId, code: '111111' });
      assert.equal(res.status, 400);
    }
    const exhausted = await confirm({ challenge_id: challengeId, code });
    assert.equal(exhausted.status, 429);

    // Expired challenge is rejected without changing the account.
    const expiredId = 'expired-challenge-id';
    challenges.set(expiredId, {
      ...challenges.get(challengeId),
      challenge_id: expiredId,
      attempts: 0,
      otp_hash: keyedHash(code, 'otp'),
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    const expired = await confirm({ challenge_id: expiredId, code });
    assert.equal(expired.status, 400);

    // Stale auth_version challenge is rejected.
    const staleId = 'stale-version-challenge-id';
    challenges.set(staleId, {
      ...challenges.get(challengeId),
      challenge_id: staleId,
      attempts: 0,
      otp_hash: keyedHash(code, 'otp'),
      auth_version: user.auth_version - 1,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const stale = await confirm({ challenge_id: staleId, code });
    assert.equal(stale.status, 400);

    // Seed a pre-existing password reset token and a stale login OTP challenge for the old address.
    resetTokens.push({ user_id: user.user_id, token_hash: 'a'.repeat(64), consumed_at: null });
    loginChallenges.set('stale-login-challenge', {
      user_id: user.user_id,
      normalized_email: 'old@example.test',
      otp_hash: otpKeyedHash('123456'),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      attempts: 0,
      consumed_at: null,
    });

    const success = await request({ email: 'new@example.test', current_password: 'correct-horse' });
    assert.equal(success.status, 202);
    const freshId = (await success.json()).challenge_id;
    const freshCode = sentOtpEmails[sentOtpEmails.length - 1].code;

    const done = await confirm({ challenge_id: freshId, code: freshCode });
    assert.equal(done.status, 200);
    const doneBody = await done.json();
    assert.equal(doneBody.profile.email, 'new@example.test');
    assert.equal(doneBody.user.email_verified, true);
    assert.equal(user.auth_version, 4);
    assert.equal(user.email_verified, true);
    assert.equal(verifyPassword('correct-horse', user.password_hash), true);
    assert.equal(resetTokens.every((t) => t.consumed_at !== null), true, 'all pending reset tokens must be consumed');
    assert.equal(challenges.get(freshId).consumed_at !== null, true);

    const newToken = doneBody.token;
    const profile = await fetch(`${baseUrl}/api/users/me/profile`, { headers: authHeaders(newToken) });
    assert.equal(profile.status, 200);
    assert.equal((await profile.json()).profile.email, 'new@example.test');

    // Old session is invalidated by auth_version bump.
    const staleSession = await fetch(`${baseUrl}/api/users/me/profile`, { headers: authHeaders(oldToken) });
    assert.equal(staleSession.status, 401);

    // Replay of the consumed challenge fails.
    assert.equal((await confirm({ challenge_id: freshId, code: freshCode }, newToken)).status, 400);

    // Stale login OTP bound to the old email cannot authenticate after the change.
    await assert.rejects(
      () => verifyLoginCode({ challengeId: 'stale-login-challenge', code: '123456' }),
      (err) => err.statusCode === 401
    );

    // Password reset for the old address is generic and creates no token.
    const resetCount = resetTokens.length;
    const oldReset = await fetch(`${baseUrl}/api/auth/password-reset/request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'old@example.test' }),
    });
    assert.equal(oldReset.status, 202);
    assert.equal(resetTokens.length, resetCount);
    assert.equal((await oldReset.json()).message, 'If an eligible account matches that address, password reset instructions will be sent.');
  });
});

test('Phase 17: email change handles late address conflicts and email delivery failure without mutating the account', async () => {
  resetFixture();
  await withServer(async (baseUrl) => {
    const token = currentToken();
    const request = (body) => fetch(`${baseUrl}/api/users/me/email-change/request`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify(body),
    });

    const start = await request({ email: 'raced@example.test', current_password: 'correct-horse' });
    assert.equal(start.status, 202);
    const { challenge_id: challengeId } = await start.json();
    const code = sentOtpEmails[sentOtpEmails.length - 1].code;

    // Another account claims the address before the OTP is confirmed.
    otherUser.email = 'raced@example.test';
    const conflict = await fetch(`${baseUrl}/api/users/me/email-change/confirm`, {
      method: 'POST',
      headers: authHeaders(token),
      body: JSON.stringify({ challenge_id: challengeId, code }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(user.email, 'old@example.test');
    assert.equal(user.auth_version, 3);

    const originalSender = mailer.sendEmailChangeOtp;
    mailer.sendEmailChangeOtp = async () => {
      throw new Error('simulated delivery failure');
    };
    try {
      const failedDelivery = await request({ email: 'undeliverable@example.test', current_password: 'correct-horse' });
      assert.equal(failedDelivery.status, 503);
      assert.equal(challenges.size, 0, 'failed delivery must leave no challenge behind');
      assert.equal(sentOtpEmails.length, 1);
    } finally {
      mailer.sendEmailChangeOtp = originalSender;
    }
  });
});
