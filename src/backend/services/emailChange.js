const crypto = require('crypto');
const db = require('../config/db');
const { getAuthSecret, verifyPassword, signToken } = require('../middleware/auth');
const mailer = require('./mailer');
const { recordAuditLog } = require('./operationalSafety');

const OTP_TTL_SECONDS = 600;
const OTP_TTL_MINUTES = 10;
const MAX_ATTEMPTS = 5;
const RATE_WINDOW_MINUTES = 15;
const PASSWORD_GUESS_USER_LIMIT = 5;
const PASSWORD_GUESS_IP_LIMIT = 15;
const PASSWORD_GUESS_EMAIL_LIMIT = 5;
const SEND_USER_LIMIT = 3;
const SEND_EMAIL_LIMIT = 3;
const CONFIRM_IP_LIMIT = 30;
const MAX_EMAIL_LENGTH = 254;
const MAX_PASSWORD_BYTES = 1024;

function keyedHash(value, purpose = 'email-change') {
  return crypto
    .createHmac('sha256', getAuthSecret())
    .update(`email-change:${purpose}:${String(value)}`)
    .digest('hex');
}

function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized || normalized.length > MAX_EMAIL_LENGTH) return false;
  const atIndex = normalized.indexOf('@');
  if (atIndex <= 0 || atIndex !== normalized.lastIndexOf('@')) return false;
  const local = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);
  if (local.length > 64 || domain.length > 253) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalized);
}

function isValidCurrentPassword(password) {
  return (
    typeof password === 'string' &&
    password.length > 0 &&
    Buffer.byteLength(password, 'utf8') <= MAX_PASSWORD_BYTES
  );
}

function createOtpCode() {
  return String(crypto.randomInt(100000, 1000000));
}

function safeCompareHash(actual, expected) {
  const a = Buffer.from(String(actual || ''), 'hex');
  const b = Buffer.from(String(expected || ''), 'hex');
  return a.length === b.length && a.length === 32 && crypto.timingSafeEqual(a, b);
}

function httpError(statusCode, message, extra = {}) {
  const error = new Error(message);
  error.statusCode = statusCode;
  Object.assign(error, extra);
  return error;
}

async function consumeRateLimitBuckets(buckets) {
  const connection = await db.getPool().getConnection();
  try {
    await connection.beginTransaction();
    let limited = false;
    let maxRetryAfter = 0;
    for (const { key, limit } of buckets) {
      await connection.execute(
        `INSERT INTO Email_Change_Rate_Limits (bucket_key, window_started_at, request_count)
         VALUES (?, NOW(), 1)
         ON DUPLICATE KEY UPDATE
           request_count = IF(window_started_at <= DATE_SUB(NOW(), INTERVAL ${RATE_WINDOW_MINUTES} MINUTE), 1, LEAST(request_count + 1, ${limit + 1})),
           window_started_at = IF(window_started_at <= DATE_SUB(NOW(), INTERVAL ${RATE_WINDOW_MINUTES} MINUTE), NOW(), window_started_at)`,
        [key]
      );
      const [rows] = await connection.execute(
        `SELECT request_count, window_started_at,
                GREATEST(1, TIMESTAMPDIFF(SECOND, NOW(), DATE_ADD(window_started_at, INTERVAL ${RATE_WINDOW_MINUTES} MINUTE))) AS retry_after_seconds
         FROM Email_Change_Rate_Limits
         WHERE bucket_key = ?
         FOR UPDATE`,
        [key]
      );
      const row = rows[0];
      if (Number(row?.request_count || 0) > limit) {
        limited = true;
        const retryFromSql = Number(row?.retry_after_seconds);
        let retryAfter = Number.isFinite(retryFromSql) && retryFromSql > 0
          ? Math.ceil(retryFromSql)
          : 0;
        if (!retryAfter && row?.window_started_at) {
          const expiresAtMs = new Date(row.window_started_at).getTime() + RATE_WINDOW_MINUTES * 60_000;
          retryAfter = Math.max(1, Math.ceil((expiresAtMs - Date.now()) / 1000));
        }
        if (!retryAfter) retryAfter = RATE_WINDOW_MINUTES * 60;
        maxRetryAfter = Math.max(maxRetryAfter, retryAfter);
      }
    }
    await connection.commit();
    return { limited, retryAfterSeconds: limited ? maxRetryAfter : null };
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

async function lockEmailChangeUser(connection, userId) {
  const [rows] = await connection.execute(
    `SELECT user_id, username, email, role, account_status, auth_version, avatar_storage_key
     FROM Users
     WHERE user_id = ?
     FOR UPDATE`,
    [userId]
  );
  return rows[0];
}

async function requestEmailChange({ userId, email, currentPassword, ip = 'unknown' }) {
  const normalizedEmail = normalizeEmail(email);
  if (!isValidEmail(email)) {
    throw httpError(400, 'Enter a valid email address.');
  }
  if (!isValidCurrentPassword(currentPassword)) {
    throw httpError(400, 'Current password is required.');
  }

  const userHash = keyedHash(userId, 'user');
  const ipHash = keyedHash(ip || 'unknown', 'ip');
  const emailHash = keyedHash(normalizedEmail, 'email');

  if (Math.random() < 0.01) {
    db.query(
      'DELETE FROM Email_Change_Rate_Limits WHERE window_started_at < DATE_SUB(NOW(), INTERVAL 1 DAY)'
    ).catch(() => {});
  }

  // Throttle password guesses & requests BEFORE scrypt verification.
  const requestLimit = await consumeRateLimitBuckets([
    { key: `req:u:${userHash.slice(0, 64)}`, limit: PASSWORD_GUESS_USER_LIMIT },
    { key: `req:i:${ipHash.slice(0, 64)}`, limit: PASSWORD_GUESS_IP_LIMIT },
    { key: `req:e:${emailHash.slice(0, 64)}`, limit: PASSWORD_GUESS_EMAIL_LIMIT },
  ]);
  if (requestLimit.limited) {
    throw httpError(
      429,
      'Too many email change attempts. Please wait before trying again.',
      requestLimit.retryAfterSeconds ? { retryAfterSeconds: requestLimit.retryAfterSeconds } : {}
    );
  }

  const userRows = await db.query(
    `SELECT user_id, username, email, password_hash, role, account_status, auth_version, avatar_storage_key
     FROM Users
     WHERE user_id = ?
     LIMIT 1`,
    [userId]
  );
  const user = userRows[0];
  if (!user) {
    throw httpError(404, 'Profile not found.');
  }
  if (user.account_status !== 'Active') {
    throw httpError(403, `Account is ${user.account_status}.`);
  }

  if (normalizeEmail(user.email) === normalizedEmail) {
    throw httpError(400, 'New email address must be different from your current email.');
  }

  if (!verifyPassword(currentPassword, user.password_hash)) {
    await recordAuditLog({
      userId,
      action: 'email_change_request',
      resourceType: 'Users',
      resourceId: userId,
      outcome: 'Denied',
      detail: 'Incorrect current password',
    });
    throw httpError(403, 'Current password is incorrect.');
  }

  const duplicates = await db.query(
    `SELECT user_id FROM Users WHERE email = ? LIMIT 1`,
    [normalizedEmail]
  );
  if (duplicates.length > 0) {
    throw httpError(409, 'That email address is already registered to an account.');
  }

  // Ensure email delivery is configured before consuming send quota or creating a challenge.
  try {
    mailer.assertEmailDeliveryConfigured();
  } catch (error) {
    throw httpError(503, 'Email delivery is not configured. Please try again later.', {
      code: error.code || 'MAIL_CONFIG_MISSING',
    });
  }

  const sendLimit = await consumeRateLimitBuckets([
    { key: `snd:u:${userHash.slice(0, 64)}`, limit: SEND_USER_LIMIT },
    { key: `snd:e:${emailHash.slice(0, 64)}`, limit: SEND_EMAIL_LIMIT },
  ]);
  if (sendLimit.limited) {
    throw httpError(
      429,
      'Too many verification codes requested. Please wait before trying again.',
      sendLimit.retryAfterSeconds ? { retryAfterSeconds: sendLimit.retryAfterSeconds } : {}
    );
  }

  const challengeId = crypto.randomUUID();
  const code = createOtpCode();
  const otpHash = keyedHash(code, 'otp');

  const connection = await db.getPool().getConnection();
  try {
    await connection.beginTransaction();
    const currentUser = await lockEmailChangeUser(connection, userId);
    if (currentUser?.account_status !== 'Active' ||
        Number(currentUser.auth_version || 0) !== Number(user.auth_version || 0)) {
      throw httpError(401, 'Your account changed. Sign in again and request a new code.');
    }
    await connection.execute(
      `DELETE FROM Email_Change_Challenges WHERE user_id = ? AND consumed_at IS NULL`,
      [userId]
    );
    await connection.execute(
      `INSERT INTO Email_Change_Challenges
         (challenge_id, user_id, auth_version, new_normalized_email, otp_hash, expires_at, last_sent_at, ip_hash)
       VALUES (?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ${OTP_TTL_MINUTES} MINUTE), NOW(), ?)`,
      [challengeId, userId, Number(user.auth_version || 0), normalizedEmail, otpHash, ipHash]
    );
    await connection.commit();
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }

  try {
    await mailer.sendEmailChangeOtp({ to: normalizedEmail, code });
  } catch {
    await db
      .query(
        `DELETE FROM Email_Change_Challenges WHERE challenge_id = ? AND consumed_at IS NULL`,
        [challengeId]
      )
      .catch(() => {});
    throw httpError(503, 'Verification email could not be sent. Please try again later.');
  }

  await recordAuditLog({
    userId,
    action: 'email_change_request',
    resourceType: 'Users',
    resourceId: userId,
    outcome: 'Success',
  });

  return {
    challenge_id: challengeId,
    expires_in_seconds: OTP_TTL_SECONDS,
  };
}

async function confirmEmailChange({ userId, challengeId, code, ip = 'unknown' }) {
  const cleanChallengeId = typeof challengeId === 'string' ? challengeId.trim() : '';
  const cleanCode = typeof code === 'string' ? code.trim() : '';
  if (!cleanChallengeId || cleanChallengeId.length > 64 || !cleanCode || cleanCode.length > 32) {
    throw httpError(400, 'A valid verification challenge and code are required.');
  }

  const ipHash = keyedHash(ip || 'unknown', 'ip');
  const confirmLimit = await consumeRateLimitBuckets([
    { key: `cfm:i:${ipHash.slice(0, 64)}`, limit: CONFIRM_IP_LIMIT },
  ]);
  if (confirmLimit.limited) {
    throw httpError(
      429,
      'Too many verification attempts. Please wait and try again.',
      confirmLimit.retryAfterSeconds ? { retryAfterSeconds: confirmLimit.retryAfterSeconds } : {}
    );
  }

  const connection = await db.getPool().getConnection();
  try {
    await connection.beginTransaction();

    // Serialize email change requests and confirmations on the user row.
    const user = await lockEmailChangeUser(connection, userId);
    if (user?.account_status !== 'Active') {
      throw httpError(400, 'This email change request is invalid or expired. Start again.');
    }
    const [challengeRows] = await connection.execute(
      `SELECT challenge_id, user_id, auth_version, new_normalized_email, otp_hash,
              expires_at, attempts, consumed_at
       FROM Email_Change_Challenges
       WHERE challenge_id = ? AND user_id = ?
       FOR UPDATE`,
      [cleanChallengeId, userId]
    );
    const challenge = challengeRows[0];
    if (
      !challenge ||
      challenge.consumed_at ||
      new Date(challenge.expires_at).getTime() <= Date.now()
    ) {
      await connection.rollback();
      throw httpError(400, 'This email change request is invalid or expired. Start again.');
    }

    if (Number(challenge.attempts || 0) >= MAX_ATTEMPTS) {
      await connection.rollback();
      throw httpError(429, 'Too many incorrect codes. Request a new email change code.');
    }

    const codeMatches = safeCompareHash(keyedHash(cleanCode, 'otp'), challenge.otp_hash);
    if (!codeMatches) {
      await connection.execute(
        `UPDATE Email_Change_Challenges SET attempts = attempts + 1 WHERE challenge_id = ?`,
        [challenge.challenge_id]
      );
      await connection.commit();
      throw httpError(400, 'The verification code is incorrect or expired. Check it and try again.');
    }

    if (Number(user.auth_version || 0) !== Number(challenge.auth_version || 0)) {
      await connection.rollback();
      throw httpError(400, 'This email change request is no longer valid. Start again.');
    }

    const newEmail = normalizeEmail(challenge.new_normalized_email);
    if (normalizeEmail(user.email) === newEmail) {
      await connection.rollback();
      throw httpError(400, 'New email address must be different from your current email.');
    }

    const [duplicateRows] = await connection.execute(
      `SELECT user_id FROM Users WHERE email = ? AND user_id <> ? LIMIT 1`,
      [newEmail, userId]
    );
    if (duplicateRows.length > 0) {
      await connection.rollback();
      throw httpError(409, 'That email address is already registered to an account.');
    }

    await connection.execute(
      `UPDATE Users
       SET email = ?, email_verified = TRUE, auth_version = auth_version + 1
       WHERE user_id = ?`,
      [newEmail, userId]
    );

    await connection.execute(
      `UPDATE Email_Change_Challenges
       SET consumed_at = NOW(), otp_hash = REPEAT('0', 64)
       WHERE challenge_id = ? AND consumed_at IS NULL`,
      [challenge.challenge_id]
    );

    await connection.execute(
      `UPDATE Email_Change_Challenges
       SET consumed_at = NOW(), otp_hash = REPEAT('0', 64)
       WHERE user_id = ? AND consumed_at IS NULL AND challenge_id <> ?`,
      [userId, challenge.challenge_id]
    );

    await connection.execute(
      `UPDATE Password_Reset_Tokens
       SET consumed_at = NOW()
       WHERE user_id = ? AND consumed_at IS NULL`,
      [userId]
    );

    await connection.commit();

    await recordAuditLog({
      userId,
      action: 'email_change_confirm',
      resourceType: 'Users',
      resourceId: userId,
      outcome: 'Success',
    });

    const nextAuthVersion = Number(user.auth_version || 0) + 1;
    const token = signToken({
      user_id: user.user_id,
      username: user.username,
      role: user.role,
      auth_version: nextAuthVersion,
    });

    return {
      profile: {
        user_id: user.user_id,
        username: user.username,
        email: newEmail,
        avatar_url: user.avatar_storage_key ? '/api/users/me/avatar' : null,
      },
      user: {
        user_id: user.user_id,
        username: user.username,
        email: newEmail,
        role: user.role,
        email_verified: true,
      },
      token,
    };
  } catch (error) {
    await connection.rollback().catch(() => {});
    if (error.code === 'ER_DUP_ENTRY') {
      throw httpError(409, 'That email address is already registered to an account.');
    }
    throw error;
  } finally {
    connection.release();
  }
}

module.exports = {
  OTP_TTL_SECONDS,
  MAX_ATTEMPTS,
  normalizeEmail,
  isValidEmail,
  keyedHash,
  requestEmailChange,
  confirmEmailChange,
};
