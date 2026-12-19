const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const { buildConnectionOptions } = db;
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const soundcloudAdapter = require('../../src/backend/providers/soundcloudAdapter');

function withEnv(patch, fn) {
  const prev = {};
  for (const k of Object.keys(patch)) prev[k] = process.env[k];
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

test('Phase 13: buildConnectionOptions supports managed MySQL TLS modes', () => {
  const base = { DB_HOST: 'db.example.com', DB_PORT: '3307', DB_NAME: 'omnistream' };

  const plain = buildConnectionOptions(base);
  assert.equal(plain.host, 'db.example.com');
  assert.equal(plain.port, 3307);
  assert.equal(plain.ssl, undefined);

  const tls = buildConnectionOptions({ ...base, DB_SSL: 'true' });
  assert.deepEqual(tls.ssl, { rejectUnauthorized: true });

  const unverified = buildConnectionOptions({
    ...base,
    DB_SSL: 'true',
    DB_SSL_REJECT_UNAUTHORIZED: 'false',
  });
  assert.equal(unverified.ssl.rejectUnauthorized, false);

  // DB_SSL_CA implies TLS and loads the CA bundle from disk
  const caPath = path.join(__dirname, 'fixtures', 'test-ca.pem');
  fs.mkdirSync(path.dirname(caPath), { recursive: true });
  fs.writeFileSync(caPath, '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n');
  try {
    const withCa = buildConnectionOptions({ ...base, DB_SSL_CA: caPath });
    assert.ok(withCa.ssl);
    assert.ok(Buffer.isBuffer(withCa.ssl.ca));
    assert.equal(withCa.ssl.rejectUnauthorized, true);
  } finally {
    fs.rmSync(path.dirname(caPath), { recursive: true, force: true });
  }
});

test('Phase 13: S3 backend uses virtual-hosted AWS URLs and path-style custom endpoints', async () => {
  const {
    writeMediaFile,
    getStorageStatus,
  } = require('../../src/backend/services/mediaStorage');

  const seen = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    seen.push({ url: String(url), method: (opts.method || 'GET').toUpperCase() });
    return new Response('', { status: 200 });
  };

  try {
    // No S3_ENDPOINT -> AWS virtual-hosted style (required for post-2020 buckets)
    await withEnv(
      {
        STORAGE_BACKEND: 's3',
        S3_BUCKET: 'omni-media',
        S3_REGION: 'eu-west-1',
        S3_ENDPOINT: undefined,
        S3_ACCESS_KEY_ID: 'AKIA_TEST',
        S3_SECRET_ACCESS_KEY: 'SECRET_TEST',
      },
      async () => {
        const stored = await writeMediaFile(Buffer.from('audio'), 'audio/mpeg');
        assert.ok(
          seen[0].url.startsWith('https://omni-media.s3.eu-west-1.amazonaws.com/'),
          `unexpected URL: ${seen[0].url}`
        );
        assert.equal(seen[0].url.split('/').pop(), stored.storageKey);

        const status = getStorageStatus();
        assert.equal(status.backend, 's3');
        assert.equal(status.configured, true);
        assert.equal(status.bucket, 'omni-media');
      }
    );

    // Custom endpoint -> path-style URL for S3-compatible services
    seen.length = 0;
    await withEnv(
      {
        STORAGE_BACKEND: 's3',
        S3_BUCKET: 'omni-media',
        S3_REGION: 'auto',
        S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
        S3_ACCESS_KEY_ID: 'AKIA_TEST',
        S3_SECRET_ACCESS_KEY: 'SECRET_TEST',
      },
      async () => {
        await writeMediaFile(Buffer.from('audio'), 'audio/mpeg');
        assert.ok(
          seen[0].url.startsWith('https://acct.r2.cloudflarestorage.com/omni-media/'),
          `unexpected URL: ${seen[0].url}`
        );
      }
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('Phase 13: S3 orphan cleanup lists bucket objects and deletes only unreferenced keys', async () => {
  const { cleanupOrphanFiles } = require('../../src/backend/services/mediaStorage');

  const remoteKeys = new Set(['keep-a.mp3', 'keep-b.mp3', 'orphan-1.mp3', 'orphan-2.flac']);
  const originalFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = (opts.method || 'GET').toUpperCase();
    if (method === 'GET' && u.includes('list-type=2')) {
      const items = [...remoteKeys].map((k) => `<Contents><Key>${k}</Key></Contents>`).join('');
      return new Response(
        `<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`,
        { status: 200, headers: { 'Content-Type': 'application/xml' } }
      );
    }
    if (method === 'DELETE') {
      const key = decodeURIComponent(u.split('/').pop());
      remoteKeys.delete(key);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected S3 call: ${method} ${u}`);
  };

  try {
    await withEnv(
      {
        STORAGE_BACKEND: 's3',
        S3_BUCKET: 'omni-media',
        S3_REGION: 'us-east-1',
        S3_ENDPOINT: 'https://s3.us-east-1.amazonaws.com',
        S3_ACCESS_KEY_ID: 'AKIA_TEST',
        S3_SECRET_ACCESS_KEY: 'SECRET_TEST',
      },
      async () => {
        const removed = await cleanupOrphanFiles(new Set(['keep-a.mp3', 'keep-b.mp3']));
        assert.equal(removed, 2);
        assert.deepEqual([...remoteKeys].sort(), ['keep-a.mp3', 'keep-b.mp3']);
      }
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('Phase 13: upload stream rejects session tokens passed as URL query params', async () => {
  setMockPoolWithActiveUsers(db, { execute: async () => [[], []] });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const sessionToken = signToken({ user_id: 1, username: 'u', role: 'Listener' });

    // A real session JWT must not be accepted via the query string
    const res1 = await fetch(`${baseUrl}/api/uploads/1/stream?ticket=${encodeURIComponent(sessionToken)}`);
    assert.equal(res1.status, 401);

    // Garbage tickets are rejected too
    const res2 = await fetch(`${baseUrl}/api/uploads/1/stream?ticket=not-a-jwt`);
    assert.equal(res2.status, 401);

    // No credentials at all -> 401
    const res3 = await fetch(`${baseUrl}/api/uploads/1/stream`);
    assert.equal(res3.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Phase 13: client routes every API call including uploads through VITE_API_BASE_URL helper', () => {
  const apiSrc = fs.readFileSync(
    path.resolve(__dirname, '../../client/src/api.js'),
    'utf8'
  );
  const modalSrc = fs.readFileSync(
    path.resolve(__dirname, '../../client/src/components/UploadModal.jsx'),
    'utf8'
  );

  // api.js resolves all backend calls against VITE_API_BASE_URL
  assert.match(apiSrc, /VITE_API_BASE_URL/);
  assert.match(apiSrc, /resolveApiUrl\('\/api\/uploads'\)/);

  // UploadModal must use the shared helper, not a hardcoded relative fetch
  assert.match(modalSrc, /import\s*\{[^}]*uploadAudioFile[^}]*\}\s*from\s*'\.\.\/api'/);
  assert.doesNotMatch(modalSrc, /fetch\(\s*['"`]\/api\/uploads/);
});

test('Phase 13: SoundCloud scraping parses hydration data without credentials', async () => {
  const hydration = [
    {
      hydratable: 'sound',
      data: {
        id: 987654,
        kind: 'sound',
        title: 'Midnight Drive',
        duration: 252000,
        permalink_url: 'https://soundcloud.com/neonartist/midnight-drive',
        artwork_url: 'https://i1.sndcdn.com/artworks-1-t500x500.jpg',
        user: { username: 'neonartist' },
        streamable: true,
      },
    },
    { hydratable: 'user', data: { id: 1, kind: 'user', username: 'neonartist' } },
  ];
  const html = `<!doctype html><html><body><script>window.__sc_hydration = ${JSON.stringify(hydration)};</script></body></html>`;

  const originalFetch = global.fetch;
  const requested = [];
  global.fetch = async (url) => {
    const u = String(url);
    requested.push(u);
    if (u.startsWith('https://soundcloud.com/search')) {
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (u.startsWith('https://soundcloud.com/oembed')) {
      return new Response(
        JSON.stringify({ title: 'Midnight Drive', author_name: 'neonartist', thumbnail_url: 'https://i1.sndcdn.com/x.jpg' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  try {
    await withEnv(
      {
        SOUNDCLOUD_CLIENT_ID: undefined,
        SOUNDCLOUD_CLIENT_SECRET: undefined,
        SOUNDCLOUD_REDIRECT_URI: undefined,
        SOUNDCLOUD_SCRAPE_ENABLED: 'true',
      },
      async () => {
        assert.equal(soundcloudAdapter.isConfigured(), false);
        assert.equal(soundcloudAdapter.isSearchConfigured(), true);

        const results = await soundcloudAdapter.searchTracks('midnight drive', 5);
        assert.equal(results.length, 1);
        const t = results[0];
        assert.equal(t.provider, 'SoundCloud');
        assert.equal(t.title, 'Midnight Drive');
        assert.deepEqual(t.artists, ['neonartist']);
        assert.equal(t.duration_ms, 252000);
        assert.equal(t.canonical_url, 'https://soundcloud.com/neonartist/midnight-drive');
        assert.ok(t.embed_url.startsWith('https://w.soundcloud.com/player/?url='));
        assert.equal(t.metadata_source, 'scrape');

        // verifySource falls back to official oEmbed without credentials
        const verified = await soundcloudAdapter.verifySource(
          '987654',
          'https://soundcloud.com/neonartist/midnight-drive'
        );
        assert.equal(verified.playable, true);
        assert.ok(requested.some((u) => u.startsWith('https://soundcloud.com/oembed')));
      }
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('Phase 13: SoundCloud scraping fails honestly and respects disable flag', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('https://soundcloud.com/search')) {
      return new Response('blocked', { status: 403 });
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  try {
    await withEnv(
      {
        SOUNDCLOUD_CLIENT_ID: undefined,
        SOUNDCLOUD_CLIENT_SECRET: undefined,
        SOUNDCLOUD_REDIRECT_URI: undefined,
        SOUNDCLOUD_SCRAPE_ENABLED: 'true',
      },
      async () => {
        await assert.rejects(
          () => soundcloudAdapter.searchTracks(' techno ', 5),
          (err) => err.name === 'ProviderError' && err.code === 'SCRAPE_BLOCKED'
        );
      }
    );

    await withEnv(
      {
        SOUNDCLOUD_CLIENT_ID: undefined,
        SOUNDCLOUD_CLIENT_SECRET: undefined,
        SOUNDCLOUD_REDIRECT_URI: undefined,
        SOUNDCLOUD_SCRAPE_ENABLED: 'false',
      },
      async () => {
        assert.equal(soundcloudAdapter.isSearchConfigured(), false);
        await assert.rejects(
          () => soundcloudAdapter.searchTracks('techno', 5),
          (err) => err.code === 'NOT_CONFIGURED'
        );
      }
    );
  } finally {
    global.fetch = originalFetch;
  }
});
