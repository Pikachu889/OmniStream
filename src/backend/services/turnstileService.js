const crypto = require('crypto');

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const KNOWN_TEST_SECRETS = new Set([
  '1x0000000000000000000000000000000AA',
  '2x0000000000000000000000000000000AA',
]);
const recentTokens = new Map();
const TOKEN_RETENTION_MS = 5 * 60 * 1000;

class TurnstileError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'TurnstileError';
    this.statusCode = statusCode;
  }
}

function cleanExpiredTokens(now = Date.now()) {
  for (const [digest, expiresAt] of recentTokens.entries()) {
    if (expiresAt <= now) recentTokens.delete(digest);
  }
}

async function verifyTurnstile(token, {
  action,
  remoteIp,
  env = process.env,
  fetchImpl = global.fetch,
  allowedHostnames,
} = {}) {
  const secret = String(env.TURNSTILE_SECRET_KEY || '').trim();
  if (!secret) throw new TurnstileError('Bot verification is not configured.', 503);
  if (env.NODE_ENV === 'production' && KNOWN_TEST_SECRETS.has(secret)) {
    throw new TurnstileError('Production bot verification is misconfigured.', 503);
  }
  if (typeof token !== 'string' || token.trim().length < 10 || token.length > 4096) {
    throw new TurnstileError('Complete the security check and try again.');
  }
  if (typeof fetchImpl !== 'function') throw new TurnstileError('Bot verification is unavailable.', 503);

  const digest = crypto.createHash('sha256').update(token).digest('hex');
  const now = Date.now();
  cleanExpiredTokens(now);
  if (recentTokens.has(digest)) throw new TurnstileError('Security check expired. Please try again.');

  let response;
  try {
    response = await fetchImpl(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        secret,
        response: token,
        ...(remoteIp ? { remoteip: remoteIp } : {}),
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new TurnstileError('Security check could not be verified. Please retry.', 503);
  }

  if (!response.ok) throw new TurnstileError('Security check could not be verified. Please retry.', 503);
  let result;
  try {
    result = await response.json();
  } catch {
    throw new TurnstileError('Security check could not be verified. Please retry.', 503);
  }
  if (result?.success !== true) throw new TurnstileError('Security check failed. Please retry.');

  const hosts = allowedHostnames || String(env.TURNSTILE_ALLOWED_HOSTNAMES || 'omni-stream.live')
    .split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (!hosts.includes(String(result.hostname || '').toLowerCase())) {
    throw new TurnstileError('Security check hostname did not match. Check the Cloudflare allowed hostnames and TURNSTILE_ALLOWED_HOSTNAMES.');
  }
  if (action && result.action !== action) {
    throw new TurnstileError('Security check action did not match. Please retry.');
  }
  if (!result.challenge_ts || !Number.isFinite(Date.parse(result.challenge_ts))) {
    throw new TurnstileError('Security check response was invalid. Please retry.');
  }
  const challengeAge = now - Date.parse(result.challenge_ts);
  if (challengeAge < -30_000 || challengeAge > TOKEN_RETENTION_MS) {
    throw new TurnstileError('Security check expired. Please try again.');
  }

  recentTokens.set(digest, now + TOKEN_RETENTION_MS);
  return { hostname: result.hostname, action: result.action };
}

module.exports = { TurnstileError, verifyTurnstile, VERIFY_URL, KNOWN_TEST_SECRETS };
