const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.AUTH_SECRET = 'phase17-fallback-tests-only';
process.env.SPOTIFY_CLIENT_ID = 'sp_fallback_id';
process.env.SPOTIFY_CLIENT_SECRET = 'sp_fallback_secret';
process.env.SPOTIFY_REDIRECT_URI = 'http://localhost:3001/api/auth/Spotify/callback';
process.env.YOUTUBE_API_KEY = 'yt_fallback_key';

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { resetDsaRegistry } = require('../../src/backend/services/dsaRegistry');
const { scorePlaybackCandidate, findBestPlaybackMatch } = require('../../src/backend/services/trackMatcher');

const TARGET = {
  title: 'Neon Boulevard',
  artists: 'Neon Horizon',
  duration_ms: 214000,
  isrc: 'USAAA1700001',
};

function spotifyCandidate(overrides = {}) {
  return {
    provider: 'Spotify',
    external_id: 'AbCdEfGhIjKlMnOpQrStUv',
    title: 'Neon Boulevard',
    artists: ['Neon Horizon'],
    duration_ms: 214000,
    isrc: 'USAAA1700001',
    playable: true,
    ...overrides,
  };
}

test('Phase 17: cross-provider matching scores title, artist, duration, and version tags', () => {
  const exact = scorePlaybackCandidate(TARGET, spotifyCandidate());
  assert.equal(exact.eligible, true);
  assert.equal(exact.score, 100);
  assert.equal(exact.isrcAgreed, true);

  const withinTolerance = scorePlaybackCandidate(TARGET, spotifyCandidate({
    isrc: null,
    duration_ms: 219000,
  }));
  assert.equal(withinTolerance.eligible, true);
  assert.equal(withinTolerance.score, 97);
  assert.equal(withinTolerance.reason, 'scored');

  const durationMismatch = scorePlaybackCandidate(TARGET, spotifyCandidate({ duration_ms: 240000 }));
  assert.equal(durationMismatch.eligible, false);
  assert.equal(durationMismatch.reason, 'duration_mismatch');

  const titleMismatch = scorePlaybackCandidate(TARGET, spotifyCandidate({ title: 'Some Other Song' }));
  assert.equal(titleMismatch.eligible, false);
  assert.equal(titleMismatch.reason, 'title_mismatch');

  const artistMismatch = scorePlaybackCandidate(TARGET, spotifyCandidate({ artists: ['Unrelated Artist'] }));
  assert.equal(artistMismatch.eligible, false);
  assert.equal(artistMismatch.reason, 'artist_mismatch');

  const liveMismatch = scorePlaybackCandidate(TARGET, spotifyCandidate({ title: 'Neon Boulevard (Live)' }));
  assert.equal(liveMismatch.eligible, false);
  assert.equal(liveMismatch.reason, 'version_mismatch');

  const remixMismatch = scorePlaybackCandidate(TARGET, spotifyCandidate({ title: 'Neon Boulevard (Remix)' }));
  assert.equal(remixMismatch.eligible, false);
  assert.equal(remixMismatch.reason, 'version_mismatch');

  const liveTarget = { ...TARGET, title: 'Neon Boulevard (Live)' };
  const liveMatch = scorePlaybackCandidate(liveTarget, spotifyCandidate({
    title: 'Neon Boulevard (Live at the Dome)',
    isrc: null,
  }));
  assert.equal(liveMatch.eligible, true);
  assert.equal(liveMatch.score, 100);

  const youtubeSplit = scorePlaybackCandidate(TARGET, {
    provider: 'YouTube',
    external_id: 'dQw4w9WgXcQ',
    title: 'Neon Horizon - Neon Boulevard (Official Video)',
    artists: ['Neon HorizonVEVO'],
    duration_ms: 214000,
    playable: true,
  });
  assert.equal(youtubeSplit.eligible, true);
  assert.ok(youtubeSplit.score >= 85, `YouTube split title should qualify, got ${youtubeSplit.score}`);

  const lowConfidence = findBestPlaybackMatch(TARGET, [spotifyCandidate({ artists: ['Other Band'], isrc: null })]);
  assert.equal(lowConfidence.matched, false);
  assert.equal(lowConfidence.reason, 'no_qualified_match');

  const ambiguousTarget = { ...TARGET, artists: 'Neon Horizon, Ada Lovelace' };
  const ambiguous = findBestPlaybackMatch(ambiguousTarget, [
    spotifyCandidate({ external_id: 'AaaAaaAaaAaaAaaAaaAaaAa', isrc: null, duration_ms: 220000, artists: ['Neon Horizon', 'Ada Lovelace', 'Guest'] }),
    spotifyCandidate({ external_id: 'BbbBbbBbbBbbBbbBbbBbbBbB', isrc: null, duration_ms: 220000, artists: ['Neon Horizon', 'Ada Lovelace', 'Guest'] }),
  ]);
  assert.equal(ambiguous.matched, false);
  assert.equal(ambiguous.reason, 'ambiguous_tie');
});

function createFallbackFixture({ master = null, sources = [] } = {}) {
  const queries = [];
  let activeMaster = master;
  let activeSources = sources;

  db.setPool({
    execute: async (sql, params = []) => runSql(sql, params),
  });

  function runSql(sql, params = []) {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    queries.push({ q, params });
    if (q.startsWith('SELECT user_id, role, account_status, auth_version FROM Users WHERE user_id = ? LIMIT 1')) {
      return [[{ user_id: Number(params[0]), role: 'Listener', account_status: 'Active', auth_version: 0 }], []];
    }
    if (q.startsWith('SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.status, mt.is_demo')) {
      return [[activeMaster ? { ...activeMaster } : undefined].filter(Boolean), []];
    }
    if (q.startsWith('SELECT platform_name FROM Connected_Accounts WHERE user_id = ?')) {
      return [[], []];
    }
    if (q.startsWith('SELECT source_id FROM Platform_Sources WHERE master_track_id = ? AND platform = ?')) {
      const match = activeSources.find((s) => s.platform === params[1]);
      return [[match ? { source_id: match.source_id } : undefined].filter(Boolean), []];
    }
    if (q.startsWith('SELECT backup_source_id, priority_rank, match_confidence FROM Track_Fallbacks')) {
      return [[], []];
    }
    if (q.startsWith('SELECT ps.source_id, ps.master_track_id, ps.platform, ps.external_track_id, ps.stream_uri')) {
      return [[...activeSources], []];
    }
    if (q.startsWith('INSERT INTO Audit_Logs') || q.startsWith('DELETE FROM')) return [{ affectedRows: 1 }, []];
    throw new Error(`Unexpected database query: ${q}`);
  }

  return {
    queries,
    setMaster(nextMaster) { activeMaster = nextMaster; },
    setSources(nextSources) { activeSources = nextSources; },
  };
}

function installFetch(handler) {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, opts) => {
    const text = String(url);
    if (text.startsWith('http://127.0.0.1:')) return originalFetch(url, opts);
    calls.push({ url: text, method: (opts?.method || 'GET').toUpperCase() });
    return handler(text, opts);
  };
  return {
    calls,
    restore: () => { global.fetch = originalFetch; },
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function defaultProviderFetch(spotifyItems = [], youtubeItems = []) {
  return (url) => {
    if (url === 'https://accounts.spotify.com/api/token') {
      return json({ access_token: 'sp_app_token', token_type: 'Bearer', expires_in: 3600 });
    }
    if (url.startsWith('https://api.spotify.com/v1/search?')) {
      return json({ tracks: { items: spotifyItems } });
    }
    if (url.startsWith('https://api.spotify.com/v1/tracks/')) {
      const id = url.split('/').pop();
      return json({ id, is_playable: true, external_urls: { spotify: `https://open.spotify.com/track/${id}` } });
    }
    if (url.startsWith('https://www.googleapis.com/youtube/v3/search?')) {
      return json({ items: youtubeItems });
    }
    if (url.startsWith('https://www.googleapis.com/youtube/v3/videos?')) {
      const id = new URL(url).searchParams.get('id');
      return json({ items: [{ id, status: { embeddable: true, privacyStatus: 'public' } }] });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
}

async function withServer(fn) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function fallbackRequest(baseUrl, body, userId = 7) {
  return fetch(`${baseUrl}/api/tracks/playback/fallback`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${signToken({ user_id: userId, username: 'ali_dev', role: 'Listener', auth_version: 0 })}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

test('Phase 17: fallback route serves same-master cross-provider sources, caches results, and respects exclusions', async () => {
  resetDsaRegistry();
  const fixture = createFallbackFixture({
    master: {
      master_track_id: 1,
      title: 'Neon Boulevard',
      duration_seconds: 214,
      isrc_code: 'USAAA1700001',
      status: 'Active',
      is_demo: 0,
      artists: 'Neon Horizon',
      local_upload_owner_id: null,
    },
    sources: [
      { source_id: 11, master_track_id: 1, platform: 'Spotify', external_track_id: 'AbCdEfGhIjKlMnOpQrStUv', stream_uri: 'https://open.spotify.com/track/AbCdEfGhIjKlMnOpQrStUv', origin_type: 'import', local_upload_owner_id: null },
      { source_id: 22, master_track_id: 1, platform: 'YouTube', external_track_id: 'dQw4w9WgXcQ', stream_uri: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', origin_type: 'import', local_upload_owner_id: null },
    ],
  });
  const mocked = installFetch(defaultProviderFetch());

  try {
    await withServer(async (baseUrl) => {
      const body = {
        master_track_id: 1,
        failed_platform: 'Spotify',
        failed_external_track_id: 'AbCdEfGhIjKlMnOpQrStUv',
        reason: 'embed_error',
      };
      const first = await fallbackRequest(baseUrl, body);
      assert.equal(first.status, 200);
      const result = await first.json();
      assert.equal(result.platform, 'YouTube');
      assert.equal(result.external_track_id, 'dQw4w9WgXcQ');
      assert.equal(result.source_id, 22);
      assert.equal(result.requested_source_id, 11);
      assert.equal(result.fallback_from_platform, 'Spotify');
      assert.equal(result.cached, false);
      assert.ok(fixture.queries.some((q) => q.q.includes('SELECT source_id FROM Platform_Sources WHERE master_track_id = ? AND platform = ?')));

      const sourceLookupsBefore = fixture.queries.filter((q) => q.q.startsWith('SELECT ps.source_id')).length;
      const second = await fallbackRequest(baseUrl, body);
      assert.equal(second.status, 200);
      const cached = await second.json();
      assert.equal(cached.cached, true);
      assert.equal(cached.platform, 'YouTube');
      assert.equal(fixture.queries.filter((q) => q.q.startsWith('SELECT ps.source_id')).length, sourceLookupsBefore, 'cached fallback must not re-read sources');

      // Excluded platform must bypass the cached YouTube result.
      const excluded = await fallbackRequest(baseUrl, { ...body, excluded_platforms: ['YouTube'] });
      assert.equal(excluded.status, 404);
      assert.equal((await excluded.json()).code, 'NO_PLAYBACK_FALLBACK');
    });
  } finally {
    mocked.restore();
    resetDsaRegistry();
  }
});

test('Phase 17: Auto/null failed_platform resolves saved masters by cross-provider search and skips primary lookup', async () => {
  resetDsaRegistry();
  const fixture = createFallbackFixture({
    master: {
      master_track_id: 1,
      title: 'Neon Boulevard',
      duration_seconds: 214,
      isrc_code: null,
      status: 'Active',
      is_demo: 0,
      artists: 'Neon Horizon',
      local_upload_owner_id: null,
    },
    sources: [],
  });
  const mocked = installFetch(defaultProviderFetch([{
    id: 'AbCdEfGhIjKlMnOpQrStUv',
    name: 'Neon Boulevard',
    artists: [{ name: 'Neon Horizon' }],
    duration_ms: 214000,
    is_playable: true,
    external_urls: { spotify: 'https://open.spotify.com/track/AbCdEfGhIjKlMnOpQrStUv' },
  }]));

  try {
    await withServer(async (baseUrl) => {
      const autoBody = { master_track_id: 1, failed_platform: null, reason: 'source_unavailable' };
      const ok = await fallbackRequest(baseUrl, autoBody);
      assert.equal(ok.status, 200);
      const result = await ok.json();
      assert.equal(result.platform, 'Spotify');
      assert.equal(result.external_track_id, 'AbCdEfGhIjKlMnOpQrStUv');
      assert.equal(result.fallback_from_platform, null);
      assert.equal(result.requested_source_id, null);
      const omitted = await fallbackRequest(baseUrl, { master_track_id: 1, reason: 'source_unavailable' });
      assert.equal(omitted.status, 200);
      assert.equal((await omitted.json()).fallback_from_platform, null);
      assert.ok(
        !fixture.queries.some((q) => q.q.includes('SELECT source_id FROM Platform_Sources WHERE master_track_id = ? AND platform = ?')),
        'null failed_platform must skip the primary source lookup'
      );

      const liveNull = await fallbackRequest(baseUrl, {
        track: { title: 'Neon Boulevard', artists: 'Neon Horizon', duration_ms: 214000 },
        failed_platform: null,
        reason: 'load_timeout',
      });
      assert.equal(liveNull.status, 400);

      const missingPlatform = await fallbackRequest(baseUrl, { master_track_id: 1, reason: 'load_timeout' });
      assert.equal(missingPlatform.status, 400);

      const unknownPlatform = await fallbackRequest(baseUrl, { master_track_id: 1, failed_platform: 'Tidal', reason: 'load_timeout' });
      assert.equal(unknownPlatform.status, 400);
    });
  } finally {
    mocked.restore();
    resetDsaRegistry();
  }
});

test('Phase 17: fallback returns 404 for empty or version-mismatched search results and never leaks private uploads', async () => {
  resetDsaRegistry();
  const master = {
    master_track_id: 1,
    title: 'Neon Boulevard',
    duration_seconds: 214,
    isrc_code: 'USAAA1700001',
    status: 'Active',
    is_demo: 0,
    artists: 'Neon Horizon',
    local_upload_owner_id: 7,
  };
  const fixture = createFallbackFixture({ master, sources: [] });
  const mocked = installFetch(defaultProviderFetch());

  try {
    await withServer(async (baseUrl) => {
      const autoBody = { master_track_id: 1, failed_platform: null, reason: 'source_unavailable' };
      const privateUpload = await fallbackRequest(baseUrl, autoBody, 7);
      assert.equal(privateUpload.status, 404);
      assert.equal((await privateUpload.json()).code, 'NO_PLAYBACK_FALLBACK');
      assert.equal(mocked.calls.length, 0, 'private local upload metadata must never reach an external provider');

      fixture.setMaster({ ...master, local_upload_owner_id: null });
      const empty = await fallbackRequest(baseUrl, autoBody);
      assert.equal(empty.status, 404);
      assert.ok(mocked.calls.some((c) => c.url.startsWith('https://api.spotify.com/v1/search?')));
      assert.ok(mocked.calls.some((c) => c.url.startsWith('https://www.googleapis.com/youtube/v3/search?')));
      resetDsaRegistry();

      mocked.restore();
      const mismatched = installFetch(defaultProviderFetch([{
        id: 'AbCdEfGhIjKlMnOpQrStUv',
        name: 'Neon Boulevard (Live)',
        artists: [{ name: 'Neon Horizon' }],
        duration_ms: 214000,
        is_playable: true,
        external_urls: { spotify: 'https://open.spotify.com/track/AbCdEfGhIjKlMnOpQrStUv' },
      }]));
      const liveResult = await fallbackRequest(baseUrl, autoBody);
      assert.equal(liveResult.status, 404, 'live version must not substitute for the studio master');
      mocked.restore = mismatched.restore;
    });
  } finally {
    mocked.restore();
    resetDsaRegistry();
  }
});
