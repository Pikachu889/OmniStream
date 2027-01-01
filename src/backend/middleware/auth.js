const crypto = require('crypto');
const db = require('../config/db');

let ephemeralSecret = null;

function getAuthSecret() {
  const configured = (process.env.AUTH_SECRET || '').trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('AUTH_SECRET must be configured in production');
  }
  if (!ephemeralSecret) {
    ephemeralSecret = crypto.randomBytes(32).toString('hex');
  }
  return ephemeralSecret;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function isValidPassword(password) {
  return typeof password === 'string' &&
    password.length >= 6 &&
    Buffer.byteLength(password, 'utf8') <= 1024;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const expected = Buffer.from(keyHex, 'hex');
  const actual = crypto.scryptSync(password, salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function signToken(payload, ttlSeconds = 86400) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const body = Buffer.from(JSON.stringify({ ...payload, exp })).toString('base64url');
  const signature = crypto
    .createHmac('sha256', getAuthSecret())
    .update(`${header}.${body}`)
    .digest('base64url');
  return `${header}.${body}.${signature}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', getAuthSecret())
    .update(`${header}.${body}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return null;
    }
    if (
      decoded.exp !== undefined &&
      (!Number.isFinite(Number(decoded.exp)) || Number(decoded.exp) < Math.floor(Date.now() / 1000))
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function extractBearerToken(req) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  return authHeader.slice(7).trim();
}

async function loadCurrentAccount(userId) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const rows = await db.query(
    `SELECT user_id, role, account_status, auth_version FROM Users WHERE user_id = ? LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

function isActiveAccount(account) {
  return account?.account_status === 'Active';
}

async function requireAuth(req, res, next) {
  const token = extractBearerToken(req);
  const user = verifyToken(token);
  if (!user || user.purpose) {
    return res.status(401).json({ error: 'Authentication required' });
  }

  try {
    const account = await loadCurrentAccount(user.user_id);
    if (!account) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    if (!isActiveAccount(account)) {
      return res.status(403).json({ error: `Account is ${account.account_status}` });
    }
    if (Number(user.auth_version || 0) !== Number(account.auth_version || 0)) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.user = { ...user, role: account.role, account_status: account.account_status };
    return next();
  } catch (error) {
    return next(error);
  }
}

async function optionalAuth(req, res, next) {
  const token = extractBearerToken(req);
  const user = verifyToken(token);
  if (!user || user.purpose) return next();

  try {
    const account = await loadCurrentAccount(user.user_id);
    if (
      isActiveAccount(account) &&
      Number(user.auth_version || 0) === Number(account.auth_version || 0)
    ) {
      req.user = { ...user, role: account.role, account_status: account.account_status };
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

module.exports = {
  getAuthSecret,
  hashPassword,
  isValidPassword,
  verifyPassword,
  signToken,
  verifyToken,
  requireAuth,
  optionalAuth,
  loadCurrentAccount,
  isActiveAccount,
};
