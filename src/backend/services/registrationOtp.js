const crypto = require('crypto');
const db = require('../config/db');
const { getAuthSecret, hashPassword, signToken } = require('../middleware/auth');
const mailer = require('./mailer');

const OTP_TTL_MS = 10 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
const MAX_RESENDS = 3;
const RATE_WINDOW_MINUTES = 15;

function keyedHash(value, purpose = 'otp') {
  return crypto.createHmac('sha256', getAuthSecret()).update(`${purpose}:${String(value)}`).digest('hex');
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function getClientIpHash(ip) {
  return keyedHash(ip || 'unknown', 'registration-ip');
}

function isAllowedRegistrationRole(role) {
  return role === 'Listener' || role === 'Creator';
}

async function logAbuseEvent(eventType, emailHash, ipHash) {
  await db.query(
    `INSERT INTO OTP_Abuse_Events (event_type, email_hash, ip_hash) VALUES (?, ?, ?)`,
    [eventType, emailHash, ipHash]
  );
  // Opportunistic retention; only coarse event metadata and keyed hashes are stored.
  if (Math.random() < 0.02) {
    db.query(`DELETE FROM OTP_Abuse_Events WHERE created_at < DATE_SUB(NOW(), INTERVAL 30 DAY)`).catch(() => {});
  }
}

async function countRecentEvents(column, hash) {
  if (!['ip_hash', 'email_hash'].includes(column)) throw new TypeError('Invalid OTP rate-limit key');
  const rows = await db.query(
    `SELECT COUNT(*) AS hits FROM OTP_Abuse_Events
     WHERE ${column} = ? AND created_at >= DATE_SUB(NOW(), INTERVAL ${RATE_WINDOW_MINUTES} MINUTE)`,
    [hash]
  );
  return Number(rows[0]?.hits || 0);
}

function createOtpCode() {
  return String(crypto.randomInt(100000, 1000000));
}

async function sendCodeOrRemoveChallenge({ challengeId, email, code }) {
  try {
    await mailer.sendRegistrationOtp({ to: email, code });
    return true;
  } catch (error) {
    await db.query(`DELETE FROM Registration_OTP_Challenges WHERE challenge_id = ? AND consumed_at IS NULL`, [challengeId]).catch(() => {});
    throw error;
  }
}

async function startRegistration({ username, email, password, ip = 'unknown' }) {
  const normalizedEmail = normalizeEmail(email);
  const cleanUsername = String(username || '').trim();
  const ipHash = getClientIpHash(ip);
  const emailHash = keyedHash(normalizedEmail, 'registration-email');
  const [ipHits, emailHits] = await Promise.all([
    countRecentEvents('ip_hash', ipHash),
    countRecentEvents('email_hash', emailHash),
  ]);
  if (ipHits >= 10 || emailHits >= 3) {
    await logAbuseEvent('start', emailHash, ipHash).catch(() => {});
    const error = new Error('Too many registration attempts. Please wait before trying again.');
    error.statusCode = 429;
    throw error;
  }
  await logAbuseEvent('start', emailHash, ipHash);

  const existing = await db.query(
    `SELECT user_id FROM Users WHERE email = ? OR username = ? LIMIT 1`,
    [normalizedEmail, cleanUsername]
  );
  if (existing.length) {
    // Same response shape avoids revealing whether the email or username exists.
    return { verification_required: true, challenge_id: crypto.randomUUID(), accepted: true };
  }

  const code = createOtpCode();
  const challengeId = crypto.randomUUID();
  const passwordHash = hashPassword(String(password));
  await db.query(
    `DELETE FROM Registration_OTP_Challenges
     WHERE normalized_email = ? AND consumed_at IS NULL`,
    [normalizedEmail]
  );
  await db.query(
    `INSERT INTO Registration_OTP_Challenges
       (challenge_id, normalized_email, username, password_hash, otp_hash, expires_at, last_sent_at, ip_hash)
     VALUES (?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE), NOW(), ?)`,
    [challengeId, normalizedEmail, cleanUsername, passwordHash, keyedHash(code), ipHash]
  );
  try {
    await sendCodeOrRemoveChallenge({ challengeId, email: normalizedEmail, code });
    await logAbuseEvent('sent', emailHash, ipHash);
  } catch {
    await logAbuseEvent('send_failed', emailHash, ipHash).catch(() => {});
    const error = new Error('Verification email could not be sent. Check the email address or try again later.');
    error.statusCode = 503;
    throw error;
  }
  return { verification_required: true, challenge_id: challengeId, accepted: true };
}

async function startLoginCode({ user, ip = 'unknown' }) {
  const normalizedEmail = normalizeEmail(user?.email);
  if (!Number.isInteger(Number(user?.user_id)) || !normalizedEmail) {
    throw new TypeError('An active user is required to start a sign-in code challenge');
  }

  const ipHash = getClientIpHash(ip);
  const emailHash = keyedHash(normalizedEmail, 'registration-email');
  const [ipHits, emailHits] = await Promise.all([
    countRecentEvents('ip_hash', ipHash),
    countRecentEvents('email_hash', emailHash),
  ]);
  if (ipHits >= 10 || emailHits >= 3) {
    await logAbuseEvent('start', emailHash, ipHash).catch(() => {});
    const error = new Error('Too many sign-in attempts. Please wait before trying again.');
    error.statusCode = 429;
    throw error;
  }
  await logAbuseEvent('start', emailHash, ipHash);

  const challengeId = crypto.randomUUID();
  const code = createOtpCode();
  await db.query(
    `DELETE FROM Login_OTP_Challenges WHERE user_id = ? AND consumed_at IS NULL`,
    [user.user_id]
  );
  await db.query(
    `INSERT INTO Login_OTP_Challenges
       (challenge_id, user_id, normalized_email, otp_hash, expires_at, last_sent_at, ip_hash)
     VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE), NOW(), ?)`,
    [challengeId, user.user_id, normalizedEmail, keyedHash(code), ipHash]
  );

  try {
    await mailer.sendLoginOtp({ to: normalizedEmail, code });
    await logAbuseEvent('sent', emailHash, ipHash);
  } catch {
    await db.query(
      `DELETE FROM Login_OTP_Challenges WHERE challenge_id = ? AND consumed_at IS NULL`,
      [challengeId]
    ).catch(() => {});
    await logAbuseEvent('send_failed', emailHash, ipHash).catch(() => {});
    const error = new Error('Sign-in email code could not be sent. Please try again later.');
    error.statusCode = 503;
    throw error;
  }

  return { verification_required: true, challenge_id: challengeId, accepted: true };
}

async function resendOtpCode({ challengeId, ip = 'unknown', table, context }) {
  if (!['Registration_OTP_Challenges', 'Login_OTP_Challenges'].includes(table)) {
    throw new TypeError('Invalid OTP challenge table');
  }
  const ipHash = getClientIpHash(ip);
  const pool = db.getPool();
  const connection = await pool.getConnection();
  let challenge;
  let code;
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT challenge_id, normalized_email, otp_hash, expires_at, attempts, resend_count, last_sent_at, consumed_at
       FROM ${table} WHERE challenge_id = ? FOR UPDATE`,
      [String(challengeId || '')]
    );
    challenge = rows[0];
    if (!challenge || challenge.consumed_at || new Date(challenge.expires_at).getTime() <= Date.now()) {
      await connection.rollback();
      return { accepted: true };
    }
    const emailHash = keyedHash(challenge.normalized_email, 'registration-email');
    const [ipHits, emailHits] = await Promise.all([
      countRecentEvents('ip_hash', ipHash),
      countRecentEvents('email_hash', emailHash),
    ]);
    const waitMs = RESEND_COOLDOWN_MS - (Date.now() - new Date(challenge.last_sent_at).getTime());
    if (waitMs > 0) {
      await connection.rollback();
      const error = new Error('Please wait before requesting another code.');
      error.statusCode = 429;
      error.retryAfterSeconds = Math.ceil(waitMs / 1000);
      await logAbuseEvent('resend_limited', emailHash, ipHash).catch(() => {});
      throw error;
    }
    if (challenge.resend_count >= MAX_RESENDS || ipHits >= 12 || emailHits >= 6) {
      await connection.rollback();
      await logAbuseEvent('resend_limited', emailHash, ipHash).catch(() => {});
      const error = new Error(`Too many code requests. Start ${context} again later.`);
      error.statusCode = 429;
      throw error;
    }
    code = createOtpCode();
    await connection.execute(
      `UPDATE ${table}
       SET otp_hash = ?, expires_at = DATE_ADD(NOW(), INTERVAL 10 MINUTE),
           last_sent_at = NOW(), resend_count = resend_count + 1
       WHERE challenge_id = ? AND consumed_at IS NULL`,
      [keyedHash(code), challenge.challenge_id]
    );
    await connection.commit();
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }

  const emailHash = keyedHash(challenge.normalized_email, 'registration-email');
  try {
    if (table === 'Login_OTP_Challenges') {
      await mailer.sendLoginOtp({ to: challenge.normalized_email, code });
    } else {
      await mailer.sendRegistrationOtp({ to: challenge.normalized_email, code });
    }
    await logAbuseEvent('sent', emailHash, ipHash);
  } catch {
    await logAbuseEvent('send_failed', emailHash, ipHash).catch(() => {});
    const error = new Error('Verification email could not be sent. Please try again later.');
    error.statusCode = 503;
    throw error;
  }
  return { accepted: true };
}

function resendRegistrationCode(options) {
  return resendOtpCode({
    ...options,
    table: 'Registration_OTP_Challenges',
    context: 'registration',
  });
}

function resendLoginCode(options) {
  return resendOtpCode({
    ...options,
    table: 'Login_OTP_Challenges',
    context: 'sign in',
  });
}

function safeCompareHash(actual, expected) {
  const a = Buffer.from(String(actual || ''), 'hex');
  const b = Buffer.from(String(expected || ''), 'hex');
  return a.length === b.length && a.length === 32 && crypto.timingSafeEqual(a, b);
}

async function verifyRegistrationCode({ challengeId, code, ip = 'unknown' }) {
  const ipHash = getClientIpHash(ip);
  const pool = db.getPool();
  const connection = await pool.getConnection();
  let emailHash = keyedHash('unknown', 'registration-email');
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT challenge_id, normalized_email, username, password_hash, otp_hash,
              expires_at, attempts, ip_hash, consumed_at
       FROM Registration_OTP_Challenges WHERE challenge_id = ? FOR UPDATE`,
      [String(challengeId || '')]
    );
    const challenge = rows[0];
    if (!challenge || challenge.consumed_at || new Date(challenge.expires_at).getTime() <= Date.now()) {
      await connection.rollback();
      const error = new Error('This verification request is invalid or expired. Start registration again.');
      error.statusCode = 400;
      throw error;
    }
    emailHash = keyedHash(challenge.normalized_email, 'registration-email');
    const ipHits = await countRecentEvents('ip_hash', ipHash);
    if (ipHits >= 30) {
      await connection.rollback();
      await logAbuseEvent('verify_limited', emailHash, ipHash).catch(() => {});
      const error = new Error('Too many verification attempts. Please wait and try again.');
      error.statusCode = 429;
      throw error;
    }
    if (challenge.attempts >= MAX_ATTEMPTS) {
      await connection.rollback();
      await logAbuseEvent('verify_limited', emailHash, ipHash).catch(() => {});
      const error = new Error('Too many incorrect codes. Request a new code or start again.');
      error.statusCode = 429;
      throw error;
    }

    const matches = safeCompareHash(keyedHash(String(code || '').trim()), challenge.otp_hash);
    if (!matches) {
      await connection.execute(
        `UPDATE Registration_OTP_Challenges SET attempts = attempts + 1 WHERE challenge_id = ?`,
        [challenge.challenge_id]
      );
      await connection.commit();
      await logAbuseEvent('verify_failed', emailHash, ipHash).catch(() => {});
      const error = new Error('The code is incorrect or expired. Check it and try again.');
      error.statusCode = 400;
      throw error;
    }

    const [insertResult] = await connection.execute(
      `INSERT INTO Users (username, email, password_hash, role, email_verified)
       VALUES (?, ?, ?, 'Listener', TRUE)`,
      [challenge.username, challenge.normalized_email, challenge.password_hash]
    );
    await connection.execute(
      `UPDATE Registration_OTP_Challenges SET consumed_at = NOW(), otp_hash = REPEAT('0', 64)
       WHERE challenge_id = ? AND consumed_at IS NULL`,
      [challenge.challenge_id]
    );
    await connection.commit();
    await logAbuseEvent('verify_succeeded', emailHash, ipHash).catch(() => {});
    const user = {
      user_id: insertResult.insertId,
      username: challenge.username,
      email: challenge.normalized_email,
      role: 'Listener',
    };
    return { user, token: signToken(user) };
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.code === 'ER_DUP_ENTRY') {
      const duplicateError = new Error('Registration could not be completed. Sign in or choose another username.');
      duplicateError.statusCode = 409;
      throw duplicateError;
    }
    throw error;
  } finally {
    connection.release();
  }
}

async function verifyLoginCode({ challengeId, code, ip = 'unknown' }) {
  const ipHash = getClientIpHash(ip);
  const pool = db.getPool();
  const connection = await pool.getConnection();
  let emailHash = keyedHash('unknown', 'registration-email');
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT challenge_id, user_id, normalized_email, otp_hash, expires_at, attempts, consumed_at
       FROM Login_OTP_Challenges WHERE challenge_id = ? FOR UPDATE`,
      [String(challengeId || '')]
    );
    const challenge = rows[0];
    if (!challenge || challenge.consumed_at || new Date(challenge.expires_at).getTime() <= Date.now()) {
      await connection.rollback();
      const error = new Error('This sign-in request is invalid or expired. Sign in again.');
      error.statusCode = 400;
      throw error;
    }

    emailHash = keyedHash(challenge.normalized_email, 'registration-email');
    const ipHits = await countRecentEvents('ip_hash', ipHash);
    if (ipHits >= 30) {
      await connection.rollback();
      await logAbuseEvent('verify_limited', emailHash, ipHash).catch(() => {});
      const error = new Error('Too many verification attempts. Please wait and try again.');
      error.statusCode = 429;
      throw error;
    }
    if (challenge.attempts >= MAX_ATTEMPTS) {
      await connection.rollback();
      await logAbuseEvent('verify_limited', emailHash, ipHash).catch(() => {});
      const error = new Error('Too many incorrect codes. Request a new code or sign in again.');
      error.statusCode = 429;
      throw error;
    }

    if (!safeCompareHash(keyedHash(String(code || '').trim()), challenge.otp_hash)) {
      await connection.execute(
        `UPDATE Login_OTP_Challenges SET attempts = attempts + 1 WHERE challenge_id = ?`,
        [challenge.challenge_id]
      );
      await connection.commit();
      await logAbuseEvent('verify_failed', emailHash, ipHash).catch(() => {});
      const error = new Error('The code is incorrect or expired. Check it and try again.');
      error.statusCode = 400;
      throw error;
    }

    const [userRows] = await connection.execute(
      `SELECT user_id, username, email, role, account_status, auth_version
       FROM Users WHERE user_id = ? FOR UPDATE`,
      [challenge.user_id]
    );
    const user = userRows[0];
    if (
      !user ||
      user.account_status !== 'Active' ||
      normalizeEmail(challenge.normalized_email) !== normalizeEmail(user.email)
    ) {
      await connection.rollback();
      const error = new Error('This sign-in request is invalid or expired. Sign in again.');
      error.statusCode = 401;
      throw error;
    }

    await connection.execute(
      `UPDATE Users SET email_verified = TRUE WHERE user_id = ?`,
      [user.user_id]
    );
    await connection.execute(
      `UPDATE Login_OTP_Challenges SET consumed_at = NOW(), otp_hash = REPEAT('0', 64)
       WHERE challenge_id = ? AND consumed_at IS NULL`,
      [challenge.challenge_id]
    );
    await connection.commit();
    await logAbuseEvent('verify_succeeded', emailHash, ipHash).catch(() => {});

    const authenticatedUser = {
      user_id: user.user_id,
      username: user.username,
      email: user.email,
      role: user.role,
      email_verified: true,
    };
    return {
      user: authenticatedUser,
      token: signToken({
        user_id: user.user_id,
        username: user.username,
        role: user.role,
        auth_version: Number(user.auth_version || 0),
      }),
    };
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = {
  startRegistration,
  startLoginCode,
  resendRegistrationCode,
  resendLoginCode,
  verifyRegistrationCode,
  verifyLoginCode,
  keyedHash,
  normalizeEmail,
  isAllowedRegistrationRole,
  OTP_TTL_MS,
  MAX_ATTEMPTS,
  MAX_RESENDS,
};
