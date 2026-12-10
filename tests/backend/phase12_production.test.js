const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { assertPersistentStorageConfigured } = require('../../src/backend/services/mediaStorage');

test('Phase 12: CORS allow-list, security headers, health checks, rate limit, and Vercel storage guard', async () => {
  const prevOrigins = process.env.ALLOWED_ORIGINS;
  const prevRate = process.env.RATE_LIMIT_MAX;
  process.env.ALLOWED_ORIGINS = 'https://omnistream.vercel.app';
  process.env.RATE_LIMIT_MAX = '3';

  let dbHealthy = true;
  db.setPool({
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
