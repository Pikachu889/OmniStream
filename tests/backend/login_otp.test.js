const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const mailer = require('../../src/backend/services/mailer');
const { hashPassword } = require('../../src/backend/middleware/auth');
const {
  startLoginCode,
  resendLoginCode,
  resendRegistrationCode,
  verifyLoginCode,
} = require('../../src/backend/services/registrationOtp');

test('sign-in OTP can be started, resent, and verified once', async () => {
  const originalSendLoginOtp = mailer.sendLoginOtp;
  const sentCodes = [];
  let challenge = null;
  const user = {
    user_id: 7,
    username: 'listener',
    email: 'listener@example.test',
    role: 'Listener',
    account_status: 'Active',
    email_verified: false,
  };

  const connection = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute: async (sql, params = []) => {
      const query = sql.replace(/\s+/g, ' ').trim();
      if (query.startsWith('SELECT challenge_id, user_id, normalized_email')) {
        return [challenge?.challenge_id === params[0] ? [{ ...challenge }] : [], []];
      }
      if (query.startsWith('SELECT challenge_id, normalized_email')) {
        return [challenge?.challenge_id === params[0] ? [{ ...challenge }] : [], []];
      }
      if (query.startsWith('UPDATE Login_OTP_Challenges SET otp_hash')) {
        challenge.otp_hash = params[0];
        challenge.expires_at = new Date(Date.now() + 10 * 60 * 1000);
        challenge.last_sent_at = new Date();
        challenge.resend_count += 1;
        return [{ affectedRows: 1 }, []];
      }
      if (query.startsWith('UPDATE Login_OTP_Challenges SET attempts')) {
        challenge.attempts += 1;
        return [{ affectedRows: 1 }, []];
      }
      if (query.startsWith('SELECT user_id, username, email, role, account_status, auth_version FROM Users')) {
        return [[{ ...user }], []];
      }
      if (query.startsWith('UPDATE Users SET email_verified')) {
        user.email_verified = true;
        return [{ affectedRows: 1 }, []];
      }
      if (query.startsWith('UPDATE Login_OTP_Challenges SET consumed_at')) {
        challenge.consumed_at = new Date();
        return [{ affectedRows: 1 }, []];
      }
      throw new Error(`Unexpected transaction query: ${query}`);
    },
  };

  setMockPoolWithActiveUsers(db, {
    getConnection: async () => connection,
    execute: async (sql, params = []) => {
      const query = sql.replace(/\s+/g, ' ').trim();
      if (query.startsWith('SELECT COUNT(*) AS hits FROM OTP_Abuse_Events')) {
        return [[{ hits: 0 }], []];
      }
      if (query.startsWith('INSERT INTO OTP_Abuse_Events')) return [{ insertId: 1 }, []];
      if (query.startsWith('DELETE FROM Login_OTP_Challenges')) {
        challenge = null;
        return [{ affectedRows: 1 }, []];
      }
      if (query.startsWith('INSERT INTO Login_OTP_Challenges')) {
        challenge = {
          challenge_id: params[0],
          user_id: params[1],
          normalized_email: params[2],
          otp_hash: params[3],
          expires_at: new Date(Date.now() + 10 * 60 * 1000),
          attempts: 0,
          resend_count: 0,
          last_sent_at: new Date(),
          consumed_at: null,
        };
        return [{ affectedRows: 1 }, []];
      }
      if (query.startsWith('DELETE FROM OTP_Abuse_Events')) return [{ affectedRows: 0 }, []];
      throw new Error(`Unexpected pool query: ${query}`);
    },
  });
  mailer.sendLoginOtp = async ({ to, code }) => {
    sentCodes.push({ to, code });
  };

  try {
    const started = await startLoginCode({ user, ip: '127.0.0.1' });
    assert.equal(started.verification_required, true);
    assert.equal(sentCodes[0].to, user.email);
    assert.match(sentCodes[0].code, /^\d{6}$/);

    challenge.last_sent_at = new Date(Date.now() - 61_000);
    await resendLoginCode({ challengeId: started.challenge_id, ip: '127.0.0.1' });
    assert.equal(sentCodes.length, 2);

    await assert.rejects(
      verifyLoginCode({ challengeId: started.challenge_id, code: sentCodes[0].code, ip: '127.0.0.1' }),
      /incorrect or expired/
    );

    const verified = await verifyLoginCode({
      challengeId: started.challenge_id,
      code: sentCodes[1].code,
      ip: '127.0.0.1',
    });
    assert.equal(verified.user.user_id, user.user_id);
    assert.equal(verified.user.email_verified, true);
    assert.ok(verified.token);
    assert.equal(user.email_verified, true);

    await assert.rejects(
      verifyLoginCode({ challengeId: started.challenge_id, code: sentCodes[1].code, ip: '127.0.0.1' }),
      /invalid or expired/
    );
  } finally {
    mailer.sendLoginOtp = originalSendLoginOtp;
  }
});

test('registration code resend continues to use the registration challenge and email', async () => {
  const originalSendRegistrationOtp = mailer.sendRegistrationOtp;
  const sentCodes = [];
  const challenge = {
    challenge_id: 'registration-challenge',
    normalized_email: 'new_listener@example.test',
    otp_hash: 'old-hash',
    expires_at: new Date(Date.now() + 10 * 60 * 1000),
    attempts: 0,
    resend_count: 0,
    last_sent_at: new Date(Date.now() - 61_000),
    consumed_at: null,
  };
  const connection = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute: async (sql, params = []) => {
      const query = sql.replace(/\s+/g, ' ').trim();
      if (query.startsWith('SELECT challenge_id, normalized_email')) {
        return [params[0] === challenge.challenge_id ? [{ ...challenge }] : [], []];
      }
      if (query.startsWith('UPDATE Registration_OTP_Challenges SET otp_hash')) {
        challenge.otp_hash = params[0];
        challenge.last_sent_at = new Date();
        return [{ affectedRows: 1 }, []];
      }
      throw new Error(`Unexpected transaction query: ${query}`);
    },
  };
  setMockPoolWithActiveUsers(db, {
    getConnection: async () => connection,
    execute: async (sql) => {
      const query = sql.replace(/\s+/g, ' ').trim();
      if (query.startsWith('SELECT COUNT(*) AS hits FROM OTP_Abuse_Events')) {
        return [[{ hits: 0 }], []];
      }
      if (query.startsWith('INSERT INTO OTP_Abuse_Events')) return [{ insertId: 1 }, []];
      if (query.startsWith('DELETE FROM OTP_Abuse_Events')) return [{ affectedRows: 0 }, []];
      throw new Error(`Unexpected pool query: ${query}`);
    },
  });
  mailer.sendRegistrationOtp = async ({ to, code }) => sentCodes.push({ to, code });

  try {
    const result = await resendRegistrationCode({ challengeId: challenge.challenge_id, ip: '127.0.0.1' });
    assert.equal(result.accepted, true);
    assert.equal(sentCodes[0].to, challenge.normalized_email);
    assert.match(sentCodes[0].code, /^\d{6}$/);
  } finally {
    mailer.sendRegistrationOtp = originalSendRegistrationOtp;
  }
});

test('login sends a code only after valid credentials and Turnstile verification', async () => {
  const originalFetch = global.fetch;
  const originalSendLoginOtp = mailer.sendLoginOtp;
  const previousSecret = process.env.TURNSTILE_SECRET_KEY;
  const previousHostnames = process.env.TURNSTILE_ALLOWED_HOSTNAMES;
  const previousNodeEnv = process.env.NODE_ENV;
  const sentCodes = [];
  const user = {
    user_id: 8,
    username: 'verified_listener',
    email: 'verified@example.test',
    password_hash: hashPassword('valid-password'),
    role: 'Listener',
    account_status: 'Active',
  };
  let insertedChallenge = null;

  process.env.TURNSTILE_SECRET_KEY = 'test-turnstile-secret';
  process.env.TURNSTILE_ALLOWED_HOSTNAMES = 'localhost';
  delete process.env.NODE_ENV;
  global.fetch = async (url, options) => {
    if (String(url).startsWith('http://127.0.0.1:')) return originalFetch(url, options);
    assert.match(String(url), /challenges\.cloudflare\.com\/turnstile\/v0\/siteverify/);
    return new Response(JSON.stringify({
      success: true,
      hostname: 'localhost',
      action: 'login',
      challenge_ts: new Date().toISOString(),
    }), { status: 200 });
  };
  mailer.sendLoginOtp = async ({ to, code }) => sentCodes.push({ to, code });
  setMockPoolWithActiveUsers(db, {
    execute: async (sql, params = []) => {
      const query = sql.replace(/\s+/g, ' ').trim();
      if (query.startsWith('SELECT user_id, username, email, password_hash, role, account_status')) {
        return [params[0] === user.email ? [{ ...user }] : [], []];
      }
      if (query.startsWith('SELECT COUNT(*) AS hits FROM OTP_Abuse_Events')) {
        return [[{ hits: 0 }], []];
      }
      if (query.startsWith('INSERT INTO OTP_Abuse_Events')) return [{ insertId: 1 }, []];
      if (query.startsWith('DELETE FROM Login_OTP_Challenges')) return [{ affectedRows: 1 }, []];
      if (query.startsWith('INSERT INTO Login_OTP_Challenges')) {
        insertedChallenge = params[0];
        return [{ affectedRows: 1 }, []];
      }
      if (query.startsWith('DELETE FROM OTP_Abuse_Events')) return [{ affectedRows: 0 }, []];
      throw new Error(`Unexpected pool query: ${query}`);
    },
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await originalFetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: user.email,
        password: 'valid-password',
        turnstile_token: 'valid-turnstile-token',
      }),
    });
    const body = await response.json();
    assert.equal(response.status, 202);
    assert.equal(body.verification_required, true);
    assert.equal(body.challenge_id, insertedChallenge);
    assert.equal(body.token, undefined);
    assert.deepEqual(sentCodes.map(({ to }) => to), [user.email]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    global.fetch = originalFetch;
    mailer.sendLoginOtp = originalSendLoginOtp;
    if (previousSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
    else process.env.TURNSTILE_SECRET_KEY = previousSecret;
    if (previousHostnames === undefined) delete process.env.TURNSTILE_ALLOWED_HOSTNAMES;
    else process.env.TURNSTILE_ALLOWED_HOSTNAMES = previousHostnames;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});
