const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const { assertPersistentStorageConfigured } = require('../../src/backend/services/mediaStorage');
const { createRateLimiter } = require('../../src/backend/middleware/rateLimit');

test('rate limiter uses its default for invalid configuration instead of silently disabling limits', () => {
  const previousMax = process.env.RATE_LIMIT_MAX;
  process.env.RATE_LIMIT_MAX = 'not-a-number';
  const limiter = createRateLimiter({ max: 1 });
  let nextCalls = 0;
  function makeResponse() {
    return {
      headers: {},
      setHeader(name, value) { this.headers[name] = value; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
  }
  try {
    const req = { ip: 'invalid-config-test', socket: { remoteAddress: '127.0.0.1' } };
    const first = makeResponse();
    limiter(req, first, () => { nextCalls += 1; });
    const second = makeResponse();
    limiter(req, second, () => { nextCalls += 1; });

    assert.equal(first.statusCode, undefined);
    assert.equal(second.statusCode, 429);
    assert.equal(nextCalls, 1);
  } finally {
    if (previousMax === undefined) delete process.env.RATE_LIMIT_MAX;
    else process.env.RATE_LIMIT_MAX = previousMax;
  }
});

test('Phase 12: CORS allow-list, security headers, health checks, rate limit, and Vercel storage guard', async () => {
  const prevOrigins = process.env.ALLOWED_ORIGINS;
  const prevRate = process.env.RATE_LIMIT_MAX;
  process.env.ALLOWED_ORIGINS = 'https://omnistream.vercel.app';
  process.env.RATE_LIMIT_MAX = '3';

  let dbHealthy = true;
  setMockPoolWithActiveUsers(db, {
    execute: async (sql) => {
      if (sql.includes('SELECT 1')) {
        if (!dbHealthy) throw new Error('DB down');
        return [[{ ok: 1 }], []];
      }
      return [[], []];
    },
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Liveness & deep DB health check
    const liveRes = await fetch(`${baseUrl}/api/health/live`);
    assert.equal(liveRes.status, 200);
    assert.equal(liveRes.headers.get('x-content-type-options'), 'nosniff');

    const healthOk = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://omnistream.vercel.app' },
    });
    assert.equal(healthOk.status, 200);
    assert.equal(healthOk.headers.get('access-control-allow-origin'), 'https://omnistream.vercel.app');
    const healthBody = await healthOk.json();
    assert.equal(healthBody.db, 'connected');

    // 2. Disallowed CORS origin rejected with 403
    const badCors = await fetch(`${baseUrl}/api/health/live`, {
      headers: { Origin: 'https://evil.example.com' },
    });
    assert.equal(badCors.status, 403);

    // 3. Degraded DB returns 503
    dbHealthy = false;
    const healthDown = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthDown.status, 503);

    // 4. Rate limiter triggers 429 with Retry-After after exceeding RATE_LIMIT_MAX (5)
    const r429 = await fetch(`${baseUrl}/api/health`);
    assert.equal(r429.status, 429);
    assert.ok(r429.headers.get('retry-after'));

    // 5. Ephemeral Vercel filesystem guard
    const prevVercel = process.env.VERCEL;
    const prevBackend = process.env.STORAGE_BACKEND;
    process.env.VERCEL = '1';
    process.env.STORAGE_BACKEND = 'local';
    assert.throws(() => assertPersistentStorageConfigured(), /STORAGE_BACKEND=s3/);
    if (prevVercel === undefined) delete process.env.VERCEL;
    else process.env.VERCEL = prevVercel;
    if (prevBackend === undefined) delete process.env.STORAGE_BACKEND;
    else process.env.STORAGE_BACKEND = prevBackend;
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevOrigins === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = prevOrigins;
    if (prevRate === undefined) delete process.env.RATE_LIMIT_MAX;
    else process.env.RATE_LIMIT_MAX = prevRate;
  }
});
