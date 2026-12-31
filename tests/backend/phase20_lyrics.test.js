const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseSyncedLyrics,
  isTrustedGeniusUrl,
  lookupLyrics,
  resetLyricsServiceState,
} = require('../../src/backend/services/lyricsService');

const VALID_META = {
  title: 'Mock Song',
  artists: ['Mock Artist'],
  albumTitle: 'Mock Album',
  durationMs: 200_000,
};

function withEnv(patch, fn) {
  const prev = {};
  for (const key of Object.keys(patch)) prev[key] = process.env[key];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function installFetch(handler) {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    return handler(String(url), options, calls);
  };
  return { calls, restore: () => { global.fetch = originalFetch; } };
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function lrclibRecord(overrides = {}) {
  return {
    trackName: 'Mock Song',
    artistName: 'Mock Artist',
    duration: 200,
    syncedLyrics: '[00:01.00] First line\n[00:03.50] Second line',
    plainLyrics: null,
    instrumental: false,
    ...overrides,
  };
}

test('Phase 20: synced LRC parsing handles offsets, repeated timestamps, metadata, and invalid stamps', () => {
  const lines = parseSyncedLyrics([
    '[ar:Mock Artist]',
    '[ti:Mock Song]',
    '[offset:500]',
    '[00:02.00] First [00:04.250] Chorus',
    '[01:00] Second line',
    '[00:75] Invalid seconds',
    'Unstamped note',
  ].join('\n'));
  assert.deepEqual(lines, [
    { time_ms: 1500, text: 'First  Chorus' },
    { time_ms: 3750, text: 'First  Chorus' },
    { time_ms: 59500, text: 'Second line' },
  ]);
  assert.equal(parseSyncedLyrics('[ar:Mock Artist]\n[ti:Mock Song]'), null);
  assert.equal(parseSyncedLyrics(''), null);
  assert.equal(parseSyncedLyrics(null), null);
});

test('Phase 20: Genius URL trust allowlist rejects subdomain spoofing, HTTP, and credentials', () => {
  assert.equal(isTrustedGeniusUrl('https://genius.com/Mock-Artist-mock-song-lyrics'), true);
  assert.equal(isTrustedGeniusUrl('https://www.genius.com/Mock-Artist-mock-song-lyrics'), true);
  assert.equal(isTrustedGeniusUrl('https://lyrics.genius.com/Mock-Artist-mock-song-lyrics'), false);
  assert.equal(isTrustedGeniusUrl('http://genius.com/song-lyrics'), false);
  assert.equal(isTrustedGeniusUrl('https://genius.com.evil.test/song-lyrics'), false);
  assert.equal(isTrustedGeniusUrl('https://user:pass@genius.com/song-lyrics'), false);
  assert.equal(isTrustedGeniusUrl('https://genius.com/'), false);
  assert.equal(isTrustedGeniusUrl('javascript:alert(1)'), false);
});

test('Phase 20: LRCLIB synced, plain, instrumental, positive caching, and strict match rejection', async () => {
  resetLyricsServiceState();
  let mode = 'synced';
  const fetchMock = installFetch((url) => {
    if (url.startsWith('https://lrclib.net/api/get?')) {
      const params = new URL(url).searchParams;
      if (mode === '404') return jsonResponse({}, 404);
      if (mode === 'mismatch') return jsonResponse(lrclibRecord({ artistName: 'Other Artist' }));
      return jsonResponse(lrclibRecord({
        trackName: params.get('track_name'),
        ...(mode === 'instrumental' ? { instrumental: true, syncedLyrics: null, plainLyrics: null } : {}),
      }));
    }
    if (url.startsWith('https://lrclib.net/api/search?')) {
      const params = new URL(url).searchParams;
      if (mode === '404') return jsonResponse([lrclibRecord({
        trackName: params.get('track_name'),
        syncedLyrics: null,
        plainLyrics: 'Plain lyric body',
      })]);
      return jsonResponse([]);
    }
    return jsonResponse({}, 404);
  });

  try {
    await withEnv({
      GENIUS_LYRICS_ENABLED: 'false',
      GENIUS_CLIENT_ACCESS_TOKEN: '',
      LRCLIB_APP_ID: 'synthetic-app-id',
      LRCLIB_API_KEY: 'synthetic-api-key',
      MUSICBRAINZ_CONTACT: 'lyrics-contact@example.test',
    }, async () => {
      const synced = await lookupLyrics(VALID_META);
      assert.equal(synced.status, 'synced');
      assert.equal(synced.source.provider, 'LRCLIB');
      assert.equal(synced.lines.length, 2);
      assert.equal(synced.lines[0].time_ms, 1000);
      assert.equal(
        fetchMock.calls[0].options.headers['User-Agent'],
        'OmniStream/1.0 (https://omni-stream.live)',
        'external lyric requests must use the public OmniStream identifier',
      );
      assert.equal(
        JSON.stringify(fetchMock.calls[0].options.headers).includes('lyrics-contact@example.test'),
        false,
        'MUSICBRAINZ_CONTACT must not leak into lyric provider headers',
      );
      assert.equal(fetchMock.calls[0].options.headers['Lrclib-App-Id'], 'synthetic-app-id');
      assert.equal(fetchMock.calls[0].options.headers['Lrclib-Api-Key'], 'synthetic-api-key');

      const callsAfterFirst = fetchMock.calls.length;
      const cached = await lookupLyrics(VALID_META);
      assert.deepEqual(cached, synced);
      assert.equal(fetchMock.calls.length, callsAfterFirst, 'positive lyrics must be cached');

      resetLyricsServiceState();
      mode = '404';
      const plain = await lookupLyrics({ ...VALID_META, title: 'Plain Song' });
      assert.equal(plain.status, 'plain');
      assert.equal(plain.text, 'Plain lyric body');
      assert.ok(fetchMock.calls.some((c) => c.url.startsWith('https://lrclib.net/api/search?')));

      resetLyricsServiceState();
      mode = 'instrumental';
      const instrumental = await lookupLyrics({ ...VALID_META, title: 'Instrumental Song' });
      assert.deepEqual(instrumental, { status: 'instrumental', source: { provider: 'LRCLIB', url: 'https://lrclib.net/' } });

      resetLyricsServiceState();
      mode = 'mismatch';
      const unavailable = await lookupLyrics({ ...VALID_META, title: 'Mismatch Song' });
      assert.equal(unavailable.status, 'unavailable');
      assert.equal(unavailable.reason, 'not_found');
    });
  } finally {
    fetchMock.restore();
    resetLyricsServiceState();
  }
});

test('Phase 20: LRCLIB 429 triggers cooldown and timeout is classified as provider_unavailable', async () => {
  resetLyricsServiceState();
  const originalTimeout = AbortSignal.timeout;
  const timeouts = [];
  AbortSignal.timeout = (ms) => {
    timeouts.push(ms);
    return originalTimeout.call(AbortSignal, ms);
  };
  const fetchMock = installFetch((url) => {
    if (url.startsWith('https://lrclib.net/api/get?')) {
      return jsonResponse({}, 429, { 'Retry-After': '120' });
    }
    return jsonResponse({}, 404);
  });

  try {
    await withEnv({ GENIUS_LYRICS_ENABLED: 'false', GENIUS_CLIENT_ACCESS_TOKEN: '' }, async () => {
      const first = await lookupLyrics(VALID_META);
      assert.equal(first.status, 'unavailable');
      assert.equal(first.reason, 'rate_limited');
      assert.ok(timeouts.includes(5000));

      const callsBeforeCooldown = fetchMock.calls.length;
      const second = await lookupLyrics({ ...VALID_META, title: 'Cooldown Song' });
      assert.equal(second.reason, 'rate_limited');
      assert.equal(fetchMock.calls.length, callsBeforeCooldown, 'LRCLIB cooldown must suppress repeat requests');
    });

    resetLyricsServiceState();
    fetchMock.restore();
    global.fetch = async () => { throw new Error('synthetic abort'); };
    const timedOut = await lookupLyrics(VALID_META);
    assert.equal(timedOut.status, 'unavailable');
    assert.equal(timedOut.reason, 'provider_unavailable');
  } finally {
    AbortSignal.timeout = originalTimeout;
    fetchMock.restore();
    resetLyricsServiceState();
  }
});

test('Phase 20: Genius opt-in wrapper and official link-only API fallback accept only trusted links', async () => {
  resetLyricsServiceState();
  const geniusPath = require.resolve('genius-lyrics');
  const previousModule = require.cache[geniusPath];
  let mode = 'untrusted';
  require.cache[geniusPath] = {
    id: geniusPath,
    filename: geniusPath,
    loaded: true,
    exports: {
      Client: class FakeGeniusClient {
        constructor() {
          this.songs = {
            search: async () => [{
              title: 'Mock Song',
              artist: { name: 'Mock Artist' },
              url: mode === 'trusted' ? 'https://genius.com/Mock-Artist-mock-song-lyrics' : 'https://genius.com.evil.test/fake-lyrics',
              lyrics: async () => 'Fetched Genius lyric body',
            }],
          };
        }
      },
    },
  };
  const fetchMock = installFetch((url) => {
    if (url.startsWith('https://api.genius.com/search?')) {
      return jsonResponse({
        response: {
          hits: [
            {
              type: 'song',
              result: {
                title: 'Mock Song',
                primary_artist: { name: 'Mock Artist' },
                url: 'https://www.genius.com/Mock-Artist-mock-song-lyrics',
              },
            },
          ],
        },
      });
    }
    return jsonResponse({}, 404);
  });

  try {
    await withEnv({
      GENIUS_LYRICS_ENABLED: 'true',
      GENIUS_CLIENT_ACCESS_TOKEN: 'synthetic-genius-token',
      MUSICBRAINZ_CONTACT: 'lyrics-contact@example.test',
    }, async () => {
      const linkOnly = await lookupLyrics(VALID_META);
      assert.equal(linkOnly.status, 'link_only');
      assert.equal(linkOnly.source.provider, 'Genius');
      assert.equal(linkOnly.source.url, 'https://www.genius.com/Mock-Artist-mock-song-lyrics');
      assert.equal(linkOnly.text, undefined);
      const apiCall = fetchMock.calls.find((c) => c.url.startsWith('https://api.genius.com/search?'));
      assert.equal(apiCall.options.headers.Authorization, 'Bearer synthetic-genius-token');
      assert.equal(apiCall.options.headers['User-Agent'], 'OmniStream/1.0 (https://omni-stream.live)');
      assert.equal(JSON.stringify(apiCall.options.headers).includes('lyrics-contact@example.test'), false);
      assert.equal(JSON.stringify(linkOnly).includes('synthetic-genius-token'), false);

      resetLyricsServiceState();
      mode = 'trusted';
      const scraped = await lookupLyrics(VALID_META);
      assert.equal(scraped.status, 'plain');
      assert.equal(scraped.text, 'Fetched Genius lyric body');
      assert.equal(scraped.source.url, 'https://genius.com/Mock-Artist-mock-song-lyrics');
    });
  } finally {
    if (previousModule) require.cache[geniusPath] = previousModule;
    else delete require.cache[geniusPath];
    fetchMock.restore();
    resetLyricsServiceState();
  }
});

test('Phase 20: private uploads and missing identity never reach external lyric providers', async () => {
  resetLyricsServiceState();
  const fetchMock = installFetch(() => {
    throw new Error('external fetch must not be called');
  });
  try {
    assert.deepEqual(await lookupLyrics({ ...VALID_META, isPrivateUpload: true }), {
      status: 'unavailable',
      reason: 'private_upload',
    });
    assert.deepEqual(await lookupLyrics({ title: '', artists: [] }), {
      status: 'unavailable',
      reason: 'not_found',
    });
    assert.equal(fetchMock.calls.length, 0);
  } finally {
    fetchMock.restore();
    resetLyricsServiceState();
  }
});
