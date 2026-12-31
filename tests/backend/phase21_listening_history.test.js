const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.AUTH_SECRET = 'phase21-tests-only';
process.env.SPOTIFY_CLIENT_ID = 'phase21_spotify_id';
process.env.SPOTIFY_CLIENT_SECRET = 'phase21_spotify_secret';
process.env.SPOTIFY_REDIRECT_URI = 'http://localhost:3001/api/auth/Spotify/callback';

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { encryptToken, decryptToken } = require('../../src/backend/services/tokenCrypto');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const spotifyAdapter = require('../../src/backend/providers/spotifyAdapter');
const listening = require('../../src/backend/services/listeningHistoryService');
const { getFencedValidAccessToken } = require('../../src/backend/services/providerSyncService');

const USER_ID = 7;
const SPOTIFY_ID_A = 'AbCdEfGhIjKlMnOpQrStUv';
const SPOTIFY_ID_B = 'ZyXwVuTsRqPoNmLkJiHgFe';
const SPOTIFY_SCOPE = 'user-read-recently-played';
const ISO = '2026-01-15T12:00:00.000000Z';

function withEnv(patch, fn) {
  const previous = {};
  for (const key of Object.keys(patch)) previous[key] = process.env[key];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function restoreDb(fn) {
  return Promise.resolve().then(fn).finally(() => db.setPool(null));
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

function makeConnection(handler) {
  const log = [];
  let commits = 0;
  let rollbacks = 0;
  return {
    log,
    get commits() { return commits; },
    get rollbacks() { return rollbacks; },
    beginTransaction: async () => {},
    commit: async () => { commits += 1; },
    rollback: async () => { rollbacks += 1; },
    release: () => {},
    execute: async (sql, params = []) => {
      const q = String(sql).replace(/\s+/g, ' ').trim();
      log.push({ q, params });
      return [await handler(q, params), []];
    },
  };
}

function extendedRow(overrides = {}) {
  return {
    ts: ISO,
    ms_played: 45000,
    spotify_track_uri: `spotify:track:${SPOTIFY_ID_A}`,
    master_metadata_track_name: 'Signal Drift',
    master_metadata_album_artist_name: 'Neon Horizon',
    ...overrides,
  };
}

function createHistoryStore({ linkByExternalId = new Map(), appRows = [] } = {}) {
  const queries = [];
  const observations = [];
  const listens = [];
  let nextListenId = 100;
  let nextObservationId = 500;

  const connection = makeConnection(async (q, params) => {
    if (q.startsWith('SELECT user_id, account_status FROM Users WHERE user_id = ? FOR UPDATE')) {
      return [{ user_id: Number(params[0]), account_status: 'Active' }];
    }
    if (q.startsWith('SELECT LOWER(h.occurrence_id) AS source_key')) {
      const verifiedYouTube = params[1] === true;
      return appRows.filter((row) => row.provider !== 'YouTube'
        || row.master_track_id != null || verifiedYouTube);
    }
    if (q.startsWith('SELECT source_key FROM User_Listen_Observations')) {
      const [userId, kind, ...keys] = params;
      return observations.filter((o) => o.user_id === Number(userId)
        && o.source_kind === kind && keys.includes(o.source_key))
        .map((o) => ({ source_key: o.source_key }));
    }
    if (q.startsWith('SELECT ps.external_track_id, mt.master_track_id FROM Platform_Sources ps')) {
      return params.slice(0, -1)
        .filter((id) => linkByExternalId.has(id))
        .map((id) => ({ external_track_id: id, master_track_id: linkByExternalId.get(id) }));
    }
    if (q.startsWith('SELECT incoming.input_index AS position')) {
      return [];
    }
    if (q.startsWith('INSERT INTO User_Listens')) {
      const count = (q.match(/\(\?/g) || []).length;
      for (let index = 0; index < count; index += 1) {
        const offset = index * 8;
        listens.push({
          listen_id: String(nextListenId++),
          user_id: Number(params[offset]),
          provider: params[offset + 1],
          master_track_id: params[offset + 2],
          external_id: params[offset + 3],
          played_at: params[offset + 4],
          listened_ms: params[offset + 5],
          title: params[offset + 6],
          artists: JSON.parse(params[offset + 7]),
        });
      }
      return { affectedRows: count };
    }
    if (q.startsWith('SELECT CAST(listen_id AS CHAR) AS id FROM User_Listens')) {
      return listens.slice(-Number(params[params.length - 1])).map((row) => ({ id: row.listen_id }));
    }
    if (q.startsWith('INSERT INTO User_Listen_Observations')) {
      const count = (q.match(/\(\?/g) || []).length;
      for (let index = 0; index < count; index += 1) {
        const offset = index * 12;
        observations.push({
          observation_id: nextObservationId++,
          user_id: Number(params[offset]),
          listen_id: String(params[offset + 1]),
          source_kind: params[offset + 2],
          source_key: params[offset + 3],
          connection_id: params[offset + 4],
          provider: params[offset + 5],
          master_track_id: params[offset + 6],
          external_id: params[offset + 7],
          observed_at: params[offset + 8],
          listened_ms: params[offset + 9],
          title: params[offset + 10],
          artists: JSON.parse(params[offset + 11]),
        });
      }
      return { affectedRows: count };
    }
    if (q.startsWith('DELETE l FROM User_Listens') || q.startsWith('UPDATE User_Listens l')) {
      return { affectedRows: 0 };
    }
    throw new Error(`Unexpected transaction SQL: ${q}`);
  });

  const pool = {
    execute: async (sql, params = []) => {
      const q = String(sql).replace(/\s+/g, ' ').trim();
      queries.push({ q, params });
      return [await connection.executeRaw(q, params), []];
    },
    getConnection: async () => connection,
  };
  connection.executeRaw = async (q, params) => connection.execute(q, params).then(([rows]) => rows);
  return { pool, connection, queries, observations, listens };
}

function createPool(handler) {
  return {
    execute: async (sql, params = []) => [
      await handler(String(sql).replace(/\s+/g, ' ').trim(), params),
      [],
    ],
    getConnection: async () => ({
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
      execute: async (sql, params = []) => [
        await handler(String(sql).replace(/\s+/g, ' ').trim(), params),
        [],
      ],
    }),
  };
}

test('Phase 21: /api/history/summary requires auth, sets private no-store, and reports canonical per-provider and total stats', async () => {
  const sqlLog = [];
  setMockPoolWithActiveUsers(db, createPool(async (q, params) => {
    sqlLog.push({ q, params });
    if (q.startsWith('SELECT LOWER(h.occurrence_id) AS source_key')) return [];
    if (q.startsWith('SELECT l.provider, COUNT(*) AS plays')) {
      return [
        {
          provider: 'Spotify', plays: 5, distinct_songs: 3, listened_ms: 310000, plays_with_known_time: 4,
        },
        {
          provider: 'YouTube', plays: 2, distinct_songs: 2, listened_ms: 210000, plays_with_known_time: 2,
        },
        {
          provider: null, plays: 7, distinct_songs: 5, listened_ms: 520000, plays_with_known_time: 6,
        },
      ];
    }
    if (q.startsWith('SELECT ca.connection_id, ca.granted_scopes, s.enabled')) {
      return [{
        connection_id: 11, granted_scopes: `user-library-read ${SPOTIFY_SCOPE}`,
        enabled: true, status: 'active', coverage_gap: 0, last_error: null,
        coverage_started_at: '2026-01-01T00:00:00.000000Z',
        last_success_at: ISO, next_poll_at: ISO,
      }];
    }
    return [];
  }));

  await restoreDb(async () => {
    await withServer(async (baseUrl) => {
      const anonymous = await fetch(`${baseUrl}/api/history/summary`);
      assert.equal(anonymous.status, 401);
      assert.match(anonymous.headers.get('cache-control') || '', /private, no-store/);

      const token = signToken({ user_id: USER_ID, role: 'Listener' });
      const res = await fetch(`${baseUrl}/api/history/summary`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('cache-control') || '', /private, no-store/);
      const body = await res.json();
      assert.deepEqual(body.total, {
        plays: 7, distinct_songs: 5, listened_ms: 520000, plays_with_known_time: 6,
      });
      assert.deepEqual(body.providers.map((p) => p.provider), ['Spotify', 'YouTube']);
      assert.equal(body.providers[0].distinct_songs, 3);
      assert.equal(body.providers[1].listened_ms, 210000);
      assert.equal(body.spotify_sync.has_required_scope, true);
      assert.equal(body.spotify_sync.connected, true);
      assert.match(body.source_coverage.youtube, /does not expose watch history/i);
      assert.match(body.source_coverage.youtube, /strictly from verified OmniStream listening occurrences/i);

      const summarySql = sqlLog.find(({ q }) => q.startsWith('SELECT l.provider, COUNT(*) AS plays'));
      assert.match(summarySql.q, /COUNT\(DISTINCT CONVERT\(CASE WHEN l\.master_track_id IS NOT NULL/);
      assert.match(summarySql.q, /COALESCE\(SUM\(l\.listened_ms\), 0\) AS listened_ms/);
      assert.match(summarySql.q, /COUNT\(l\.listened_ms\) AS plays_with_known_time/);
      assert.match(summarySql.q, /GROUP BY l\.provider WITH ROLLUP/);
      assert.match(summarySql.q, /visible_track\.status = 'Active' AND visible_track\.is_demo = FALSE/);
    });
  });
});

test('Phase 21: Spotify Extended JSON import bounds parsing, deduplicates exact replays, and maps canonical aliases', async () => {
  const store = createHistoryStore({
    linkByExternalId: new Map([[SPOTIFY_ID_A, 41], [SPOTIFY_ID_B, 41]]),
  });
  const rows = [
    extendedRow(),
    extendedRow(),
    extendedRow({ ms_played: 60000 }),
    extendedRow({ spotify_track_uri: `spotify:track:${SPOTIFY_ID_B}`, master_metadata_track_name: 'Signal Drift (Alias)' }),
    extendedRow({ ms_played: null }),
    extendedRow({ ms_played: 29999 }),
    extendedRow({ ms_played: 0 }),
    extendedRow({ spotify_track_uri: 'spotify:episode:1111111111111111111111', episode_name: 'Talk' }),
    extendedRow({ spotify_track_uri: 'spotify:local:1:2:3:track' }),
    extendedRow({ spotify_track_uri: 'spotify:track:short' }),
    extendedRow({ ts: '2026-13-40T99:00:00Z' }),
  ];
  const payload = Buffer.from(JSON.stringify(rows), 'utf8');

  await restoreDb(async () => {
    db.setPool(store.pool);
    const first = await listening.importExtended(USER_ID, payload);
    assert.equal(first.rows_received, rows.length);
    assert.equal(first.accepted, 4);
    assert.equal(first.inserted, 3);
    assert.equal(first.duplicates, 1);
    assert.equal(first.merged, 0);
    assert.equal(first.threshold_ms, 30000);
    assert.deepEqual(first.skipped, {
      episodes: 1, local_files: 1, invalid_uri: 1, invalid_timestamp: 1,
      invalid_duration: 1, zero_duration: 1, below_threshold: 1,
    });
    assert.deepEqual(store.observations.map((o) => o.source_key).sort(), [
      `v1:${SPOTIFY_ID_A}:${ISO}:45000`,
      `v1:${SPOTIFY_ID_A}:${ISO}:60000`,
      `v1:${SPOTIFY_ID_B}:${ISO}:45000`,
    ].sort());
    const priorQuery = store.connection.log.find((entry) => entry.q.startsWith('SELECT source_key FROM User_Listen_Observations'));
    assert.ok(priorQuery, 'dedup checks persisted source keys before insert');
    assert.equal(priorQuery.params[0], USER_ID);
    assert.equal(priorQuery.params[1], 'spotify_extended');
    assert.ok(store.observations.every((o) => o.master_track_id === 41),
      'verified Spotify aliases resolve to one canonical master track');

    const replay = await listening.importExtended(USER_ID, payload);
    assert.equal(replay.rows_received, rows.length);
    assert.equal(replay.accepted, 4);
    assert.equal(replay.inserted, 0);
    assert.equal(replay.duplicates, 4);
    assert.equal(replay.merged, 0);
    assert.equal(store.observations.length, 3, 'same-file replay leaves observations unchanged');
    assert.equal(store.listens.length, 3, 'same-file replay leaves canonical listens unchanged');
    assert.equal(store.connection.commits, 4, 'backfillApp and importExtended each commit once per call');
    assert.equal(store.connection.rollbacks, 0);
  });
});

test('Phase 21: Extended JSON import rejects ZIP archives, invalid UTF-8/JSON, empty or oversized files', async () => {
  const pool = createPool(async () => []);
  await restoreDb(async () => {
    setMockPoolWithActiveUsers(db, pool);
    await assert.rejects(() => listening.importExtended(USER_ID, Buffer.alloc(0)),
      (err) => err.statusCode === 400);
    await assert.rejects(() => listening.importExtended(USER_ID, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00])),
      (err) => err.statusCode === 400 && /ZIP/i.test(err.message));
    await assert.rejects(() => listening.importExtended(USER_ID, Buffer.from([0xff, 0xfe, 0xfd])),
      (err) => err.statusCode === 400);
    await assert.rejects(() => listening.importExtended(USER_ID, Buffer.from('{}')),
      (err) => err.statusCode === 400);
    await assert.rejects(() => listening.importExtended(USER_ID, Buffer.from('[]')),
      (err) => err.statusCode === 400);
    await assert.rejects(() => listening.importExtended(USER_ID, Buffer.from(' '.repeat(listening.MAX_IMPORT_BYTES + 1))),
      (err) => err.statusCode === 413);
    const tooManyRows = Buffer.from(JSON.stringify(Array.from({ length: 50001 }, () => extendedRow())));
    await assert.rejects(() => listening.importExtended(USER_ID, tooManyRows),
      (err) => err.statusCode === 413);

    await withServer(async (baseUrl) => {
      const token = signToken({ user_id: USER_ID, role: 'Listener' });
      const wrongType = await fetch(`${baseUrl}/api/history/import/spotify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: '[]',
      });
      assert.equal(wrongType.status, 415);
      assert.match(wrongType.headers.get('cache-control') || '', /private, no-store/);
    });
  });
});

test('Phase 21: /api/history/listens exposes null duration, provenance, and validates cursors', async () => {
  setMockPoolWithActiveUsers(db, createPool(async (q, params) => {
    if (q.startsWith('SELECT LOWER(h.occurrence_id) AS source_key')) return [];
    if (q.startsWith('SELECT CAST(l.listen_id AS CHAR) AS id, l.provider')) {
      return [{
        id: '900', provider: 'Spotify', track_key: `mt:41`, master_track_id: 41,
        external_id: SPOTIFY_ID_A, title: 'Signal Drift', artists: JSON.stringify(['Neon Horizon']),
        played_at: ISO, listened_ms: null, provenance: 'spotify_recent', playable: 1,
      }];
    }
    return [];
  }));

  await restoreDb(async () => {
    await withServer(async (baseUrl) => {
      const token = signToken({ user_id: USER_ID, role: 'Listener' });
      const res = await fetch(`${baseUrl}/api/history/listens?provenance=spotify_recent`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.tracks.length, 1);
      assert.equal(body.tracks[0].listened_ms, null);
      assert.deepEqual(body.tracks[0].provenance, ['spotify_recent']);
      assert.deepEqual(body.tracks[0].artists, ['Neon Horizon']);
      assert.equal(body.next_cursor, null);

      const badCursor = await fetch(`${baseUrl}/api/history/listens?cursor=not-valid`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(badCursor.status, 400);
      const badProvenance = await fetch(`${baseUrl}/api/history/listens?provenance=youtube`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(badProvenance.status, 400);
    });
  });
});

test('Phase 21: Spotify OAuth authorization requests recently-played scope and opt-in enforces feature/connection/scope gates', async () => {
  const url = new URL(spotifyAdapter.getAuthorizationUrl('state-token', { action: 'export' }));
  assert.match(url.searchParams.get('scope') || '', /user-read-recently-played/);
  assert.equal(listening.hasSpotifyScope('user-library-read user-read-recently-played'), true);
  assert.equal(listening.hasSpotifyScope('user-library-read user-read-recently-played-extra'), false);

  const sqlLog = [];
  let connectionRow = null;
  setMockPoolWithActiveUsers(db, createPool(async (q, params) => {
    sqlLog.push({ q, params });
    if (q.startsWith('INSERT INTO Spotify_History_Sync') && connectionRow) {
      connectionRow.enabled = true;
    }
    if (q.startsWith('SELECT LOWER(h.occurrence_id) AS source_key')) return [];
    if (q.startsWith('SELECT connection_id FROM Connected_Accounts WHERE user_id = ? AND platform_name = \'Spotify\' FOR UPDATE')) {
      return connectionRow ? [connectionRow] : [];
    }
    if (q.startsWith('SELECT ca.connection_id, ca.granted_scopes, s.enabled')) {
      return connectionRow ? [{
        ...connectionRow, granted_scopes: connectionRow.scopes,
        enabled: Boolean(connectionRow.enabled),
        status: connectionRow.enabled ? 'active' : 'disabled',
        coverage_gap: 0, last_error: null,
        coverage_started_at: null, last_success_at: null, next_poll_at: null,
      }] : [];
    }
    return [];
  }));

  await restoreDb(async () => {
    await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'false' }, async () => {
      await withServer(async (baseUrl) => {
        const token = signToken({ user_id: USER_ID, role: 'Listener' });
        const put = (enabled) => fetch(`${baseUrl}/api/history/spotify-sync`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled }),
        });
        const disabled = await put(true);
        assert.equal(disabled.status, 403);
        assert.equal((await disabled.json()).code, 'POLLING_FEATURE_DISABLED');
      });
    });

    await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true' }, async () => {
      await withServer(async (baseUrl) => {
        const token = signToken({ user_id: USER_ID, role: 'Listener' });
        const put = (enabled) => fetch(`${baseUrl}/api/history/spotify-sync`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled }),
        });
        const notConnected = await put(true);
        assert.equal(notConnected.status, 404);
        assert.equal((await notConnected.json()).code, 'NOT_CONNECTED');

        connectionRow = {
          connection_id: 14, external_user_id: 'spotify-user-1', subject_generation: 2,
          scopes: 'user-library-read',
        };
        const missingScope = await put(true);
        assert.equal(missingScope.status, 409);
        assert.equal((await missingScope.json()).code, 'MISSING_SCOPE');

        connectionRow.scopes = `user-library-read ${SPOTIFY_SCOPE}`;
        const enabled = await put(true);
        assert.equal(enabled.status, 200);
        const body = await enabled.json();
        assert.equal(body.spotify_sync.enabled, true);
        assert.equal(body.spotify_sync.has_required_scope, true);
        assert.equal(sqlLog.some(({ q }) => q.includes('INSERT INTO Spotify_History_Sync')
          && q.includes('subject_generation')), true);
      });
    });
  });
});

test('Phase 21: fenced Spotify token access rejects subject changes and missing scope, and refreshes on forced retry', async () => {
  const fence = {
    connectionId: 14, expectedExternalUserId: 'spotify-user-1', expectedSubjectGeneration: 2,
  };
  let conn = {
    external_user_id: 'spotify-user-1', subject_generation: 2,
    access_token: encryptToken('old-access'), refresh_token: encryptToken('refresh-token'),
    token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
    granted_scopes: `user-library-read ${SPOTIFY_SCOPE}`,
  };
  let refreshCalls = 0;
  const refresh = spotifyAdapter.refreshAccessToken;
  spotifyAdapter.refreshAccessToken = async () => {
    refreshCalls += 1;
    return { access_token: 'fresh-access', refresh_token: 'refresh-token', expires_in: 3600, scope: conn.granted_scopes };
  };
  const updateLog = [];
  db.setPool(createPool(async (q, params) => {
    if (q.startsWith('SELECT connection_id, external_user_id')) return [conn];
    if (q.startsWith('UPDATE Connected_Accounts')) {
      updateLog.push(params);
      conn = { ...conn, access_token: params[0] };
      return { affectedRows: 1 };
    }
    return [];
  }));

  try {
    await assert.rejects(
      () => getFencedValidAccessToken(USER_ID, { ...fence, expectedSubjectGeneration: 3 }),
      (err) => err.code === 'STALE_CONNECTION'
    );
    const savedScopes = conn.granted_scopes;
    conn.granted_scopes = 'user-library-read';
    await assert.rejects(
      () => getFencedValidAccessToken(USER_ID, fence),
      (err) => err.code === 'MISSING_SCOPE'
    );
    conn.granted_scopes = savedScopes;

    assert.equal(await getFencedValidAccessToken(USER_ID, fence), 'old-access');
    assert.equal(refreshCalls, 0);
    assert.equal(await getFencedValidAccessToken(USER_ID, { ...fence, forceRefresh: true }), 'fresh-access');
    assert.equal(refreshCalls, 1);
    assert.equal(updateLog.length, 1);
    assert.equal(decryptToken(updateLog[0][0]), 'fresh-access');
    assert.equal(decryptToken(updateLog[0].at(-1)), 'old-access');
  } finally {
    spotifyAdapter.refreshAccessToken = refresh;
    db.setPool(null);
  }
});

test('Phase 21: YouTube observations stay honest app-only and unverified YouTube history is not imported', async () => {
  assert.match(listening.visibleListen('l'), /visible_track\.status = 'Active' AND visible_track\.is_demo = FALSE/);
  const coverageSource = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '../../src/backend/services/listeningHistoryService.js'), 'utf8'
  );
  assert.match(coverageSource, /youtube: 'YouTube Data API v3 does not expose watch history/);

  const appFixture = [{
    source_key: '11111111-2222-4333-8444-555555555555',
    provider: 'YouTube',
    master_track_id: null,
    external_id: 'dQw4w9WgXcQ',
    observed_at: '2026-01-15 12:00:00.000000',
    listened_ms: 120000,
    title: 'Unverified Video',
    snapshot_artists: 'Unknown Channel',
    catalog_artists: null,
  }];
  const store = createHistoryStore({ appRows: appFixture });
  await restoreDb(async () => {
    db.setPool(store.pool);
    await listening.syncAppOccurrence(USER_ID, appFixture[0].source_key, { verifiedYouTube: false });
    assert.equal(store.observations.length, 0, 'unverified YouTube app rows without a catalog master must not create observations');
    const appQuery = store.connection.log.find((entry) => entry.q.startsWith('SELECT LOWER(h.occurrence_id) AS source_key'));
    assert.match(appQuery.q, /\(h\.source_used <> 'YouTube' OR mt\.master_track_id IS NOT NULL OR \?\)/);
    assert.equal(appQuery.params[0], USER_ID);
    assert.equal(appQuery.params[1], false);

    await listening.syncAppOccurrence(USER_ID, appFixture[0].source_key, { verifiedYouTube: true });
    assert.equal(store.observations.length, 1);
    assert.equal(store.observations[0].source_kind, 'app');
    assert.equal(store.observations[0].listened_ms, 120000);
  });

  await withServer(async (baseUrl) => {
    const token = signToken({ user_id: USER_ID, role: 'Listener' });
    const unsupported = await fetch(`${baseUrl}/api/history/import/youtube`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
      body: '[]',
    });
    assert.equal(unsupported.status, 404, 'no YouTube watch-history import endpoint exists');
  });
});

test('Phase 21: disconnecting Spotify purges recent observations and disables polling in one transaction', async () => {
  const sqlLog = [];
  const purgeIds = [{ id: '900' }];
  const connection = makeConnection(async (q, params) => {
    sqlLog.push({ q, params });
    if (q.startsWith('SELECT user_id, account_status FROM Users WHERE user_id = ? FOR UPDATE')) {
      return [{ user_id: Number(params[0]), account_status: 'Active' }];
    }
    if (q.startsWith('SELECT connection_id FROM Connected_Accounts')) return [{ connection_id: 14 }];
    if (q.startsWith('SELECT DISTINCT CAST(listen_id AS CHAR) AS id FROM User_Listen_Observations')) {
      return purgeIds.length ? [purgeIds.shift()] : [];
    }
    return { affectedRows: 1 };
  });
  setMockPoolWithActiveUsers(db, {
    execute: async (sql, params = []) => [
      await connection.handler(String(sql).replace(/\s+/g, ' ').trim(), params), [],
    ],
    getConnection: async () => connection,
  });

  await restoreDb(async () => {
    await withServer(async (baseUrl) => {
      const token = signToken({ user_id: USER_ID, role: 'Listener' });
      const res = await fetch(`${baseUrl}/api/auth/Spotify`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { disconnected: true, platform: 'Spotify' });
    });
    assert.equal(connection.commits, 1);
    assert.equal(connection.rollbacks, 0);
    assert.ok(sqlLog.some(({ q }) => q.includes('UPDATE Spotify_History_Sync SET enabled = FALSE')));
    assert.ok(sqlLog.some(({ q, params }) => q.startsWith('DELETE FROM User_Listen_Observations')
      && params.includes('spotify_recent')));
    assert.ok(sqlLog.some(({ q }) => q.startsWith('DELETE FROM Connected_Accounts WHERE connection_id = ? AND user_id = ?')));
  });
});
