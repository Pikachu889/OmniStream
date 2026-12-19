const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyTurnstile } = require('../../src/backend/services/turnstileService');

test('reports the allowed-host configuration when Turnstile returns a different hostname', async () => {
  await assert.rejects(
    verifyTurnstile('valid-turnstile-token', {
      action: 'register',
      env: {
        TURNSTILE_SECRET_KEY: 'test-secret',
        TURNSTILE_ALLOWED_HOSTNAMES: 'omni-stream.live',
      },
      fetchImpl: async () => new Response(JSON.stringify({
        success: true,
        hostname: 'www.omni-stream.live',
        action: 'register',
        challenge_ts: new Date().toISOString(),
      }), { status: 200 }),
    }),
    /Cloudflare allowed hostnames and TURNSTILE_ALLOWED_HOSTNAMES/
  );
});
