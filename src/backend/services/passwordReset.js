const crypto = require('crypto');
const db = require('../config/db');
const { getAuthSecret, hashPassword, isValidPassword } = require('../middleware/auth');
const { sendPasswordReset, assertEmailDeliveryConfigured } = require('./mailer');

const RESET_TTL_MINUTES = 30;
const RATE_WINDOW_MINUTES = 15;
const EMAIL_LIMIT = 3;
const IP_LIMIT = 15;
const GENERIC_RESPONSE = {
  message: 'If an eligible account matches that address, password reset instructions will be sent.',
};

function hashRateKey(value, purpose) {
  return crypto.createHmac('sha256', getAuthSecret())
    .update(`password-reset:${purpose}:${value}`)
    .digest('hex');
}

function getTrustedAppOrigin(env = process.env) {
  const origins = String(env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  const valid = origins.map((origin) => {
    try {
      const parsed = new URL(origin);
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
      if (env.NODE_ENV === 'production' && parsed.protocol !== 'https:') return null;
      return parsed.origin;
    } catch {
      return null;
    }
  }).filter(Boolean);
  return valid.find((origin) => origin.startsWith('https://'))
    || (env.NODE_ENV === 'production' ? null : valid[0])
    || null;
}

function makeResetUrl(token, env = process.env) {
  const origin = getTrustedAppOrigin(env);
  if (!origin) throw new Error('No trusted password reset app origin is configured');
  const url = new URL(origin);
  url.hash = new URLSearchParams({ password_reset: token }).toString();
  return url.toString();
}

async function checkRequestRateLimits(ipHash, emailHash) {
  const connection = await db.getPool().getConnection();
  try {
    await connection.beginTransaction();
    const keys = [
      { key: `e:${emailHash}`, limit: EMAIL_LIMIT },
      { key: `i:${ipHash}`, limit: IP_LIMIT },
    ];
    let limited = false;
    for (const { key, limit } of keys) {
      await connection.execute(
        `INSERT INTO Password_Reset_Rate_Limits (bucket_key, window_started_at, request_count)
         VALUES (?, NOW(), 1)
         ON DUPLICATE KEY UPDATE
           request_count = IF(window_started_at <= DATE_SUB(NOW(), INTERVAL ${RATE_WINDOW_MINUTES} MINUTE), 1, LEAST(request_count + 1, ${limit + 1})),
           window_started_at = IF(window_started_at <= DATE_SUB(NOW(), INTERVAL ${RATE_WINDOW_MINUTES} MINUTE), NOW(), window_started_at)`,
        [key]
      );
      const [rows] = await connection.execute(
        'SELECT request_count FROM Password_Reset_Rate_Limits WHERE bucket_key = ? FOR UPDATE',
        [key]
      );
      if (Number(rows[0]?.request_count || 0) > limit) limited = true;
    }
    await connection.commit();
    return limited;
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

async function requestPasswordReset({ email, ip }) {
  const normalizedEmail = String(email || '').trim().toLowerCase().slice(0, 255);
  const emailHash = hashRateKey(normalizedEmail, 'email');
  const ipHash = hashRateKey(String(ip || 'unknown'), 'ip');
  if (Math.random() < 0.01) {
    await db.query(
      'DELETE FROM Password_Reset_Rate_Limits WHERE window_started_at < DATE_SUB(NOW(), INTERVAL 1 DAY)'
    );
  }
  if (await checkRequestRateLimits(ipHash, emailHash)) {
    const error = new Error('Too many password reset requests. Please try again later.');
    error.statusCode = 429;
    throw error;
  }

  assertEmailDeliveryConfigured();
  if (!getTrustedAppOrigin()) {
    const error = new Error('No trusted password reset origin is configured');
    error.code = 'PASSWORD_RESET_ORIGIN_MISSING';
    error.statusCode = 503;
    throw error;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) return GENERIC_RESPONSE;
  const users = await db.query(
    `SELECT user_id, email FROM Users
     WHERE email = ? AND email_verified = TRUE AND account_status = 'Active'
     LIMIT 1`,
    [normalizedEmail]
  );
  const user = users[0];
  if (!user) return GENERIC_RESPONSE;

  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const connection = await db.getPool().getConnection();
  try {
    await connection.beginTransaction();
    const [lockedUsers] = await connection.execute(
      `SELECT user_id FROM Users WHERE user_id = ? AND account_status = 'Active'
       AND email_verified = TRUE AND email = ? FOR UPDATE`,
      [user.user_id, normalizedEmail]
    );
    if (!lockedUsers[0]) {
      await connection.rollback();
      return GENERIC_RESPONSE;
    }
    await connection.execute(
      `INSERT INTO Password_Reset_Tokens (user_id, token_hash, expires_at, consumed_at)
       VALUES (?, ?, DATE_ADD(NOW(), INTERVAL ${RESET_TTL_MINUTES} MINUTE), NULL)
       ON DUPLICATE KEY UPDATE token_hash = VALUES(token_hash),
         expires_at = VALUES(expires_at), consumed_at = NULL`,
      [user.user_id, tokenHash]
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }

  const resetUrl = makeResetUrl(token);
  try {
    await sendPasswordReset({ to: user.email, resetUrl });
  } catch (error) {
    const code = /^[A-Z0-9_-]{1,40}$/i.test(String(error?.code || ''))
      ? error.code
      : 'MAIL_DELIVERY_FAILED';
    console.warn('[password-reset-email-failed]', JSON.stringify({ code }));
    try {
      await db.query(
        `UPDATE Password_Reset_Tokens SET consumed_at = NOW()
         WHERE user_id = ? AND token_hash = ? AND consumed_at IS NULL`,
        [user.user_id, tokenHash]
      );
    } catch {
      console.warn('[password-reset-token-cleanup-failed]');
    }
  }
  return GENERIC_RESPONSE;
}

async function resetPassword({ token, password }) {
  const rawToken = String(token || '');
  const cleanPassword = typeof password === 'string' ? password : '';
  if (!/^[a-f0-9]{64}$/i.test(rawToken)) {
    const error = new Error('This password reset link is invalid, expired, or already used.');
    error.statusCode = 400;
    throw error;
  }
  if (!isValidPassword(cleanPassword)) {
    const error = new Error('Password must be at least 6 characters and no more than 1024 UTF-8 bytes.');
    error.statusCode = 400;
    throw error;
  }

  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const connection = await db.getPool().getConnection();
  try {
    await connection.beginTransaction();
    const [tokenRows] = await connection.execute(
      'SELECT user_id FROM Password_Reset_Tokens WHERE token_hash = ? LIMIT 1',
      [tokenHash]
    );
    if (!tokenRows[0]) {
      await connection.rollback();
      const error = new Error('This password reset link is invalid, expired, or already used.');
      error.statusCode = 400;
      throw error;
    }

    const userId = tokenRows[0].user_id;
    await connection.execute('SELECT user_id FROM Users WHERE user_id = ? FOR UPDATE', [userId]);
    const [validTokens] = await connection.execute(
      `SELECT user_id FROM Password_Reset_Tokens
       WHERE user_id = ? AND token_hash = ? AND consumed_at IS NULL AND expires_at > NOW()
       FOR UPDATE`,
      [userId, tokenHash]
    );
    if (!validTokens[0]) {
      await connection.rollback();
      const error = new Error('This password reset link is invalid, expired, or already used.');
      error.statusCode = 400;
      throw error;
    }

    await connection.execute(
      'UPDATE Users SET password_hash = ?, auth_version = auth_version + 1 WHERE user_id = ?',
      [hashPassword(cleanPassword), userId]
    );
    await connection.execute(
      'UPDATE Password_Reset_Tokens SET consumed_at = NOW() WHERE user_id = ?',
      [userId]
    );
    await connection.execute('DELETE FROM Login_OTP_Challenges WHERE user_id = ?', [userId]);
    await connection.commit();
    return { password_reset: true };
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = {
  GENERIC_RESPONSE,
  getTrustedAppOrigin,
  makeResetUrl,
  requestPasswordReset,
  resetPassword,
};
