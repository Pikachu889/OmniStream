const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTH_SECRET = 'phase21-tests-only';
process.env.SPOTIFY_CLIENT_ID = 'phase21_spotify_id';
process.env.SPOTIFY_CLIENT_SECRET = 'phase21_spotify_secret';
process.env.SPOTIFY_REDIRECT_URI = 'http://localhost:3001/api/auth/Spotify/callback';

const db = require('../../src/backend/config/db');
const spotify = require('../../src/backend/providers/spotifyAdapter');

// The poller destructures getFencedValidAccessToken at require time, so inject the
// fake through the module cache before loading the poller and restore it afterwards.
const providerSyncPath = require.resolve('../../src/backend/services/providerSyncService');
const realProviderSync = require(providerSyncPath);
let fakeGetFencedToken = async () => 'test-access-token';
require.cache[providerSyncPath].exports = {
  ...realProviderSync,
  getFencedValidAccessToken: (...args) => fakeGetFencedToken(...args),
};
const poller = require('../../src/backend/services/spotifyHistoryPoller');

const USER_ID = 7;
const CONNECTION_ID = 14;
const EXTERNAL_USER_ID = 'spotify-user-1';
const SUBJECT_GENERATION = 2;
const ID_A = 'AbCdEfGhIjKlMnOpQrStUv';
const ID_B = 'ZyXwVuTsRqPoNmLkJiHgFe';
const T1 = '2026-01-15T12:00:00.000000Z';
const T2 = '2026-01-15T11:59:00.000000Z';
const T3 = '2026-01-15T11:58:00.000000Z';

function item(trackId, playedAt, extra = {}) {
  return {
    track_id: trackId, title: 'Signal Drift', artists: ['Neon Horizon'],
    played_at: playedAt, is_local: false, is_episode: false, ...extra,
  };
}

function makeLease(overrides = {}) {
  return {
    connection_id: CONNECTION_ID, user_id: USER_ID, external_user_id: EXTERNAL_USER_ID,
    subject_generation: String(SUBJECT_GENERATION), cursor_ms: null,
    consecutive_failures: 0, last_success_at: null, ...overrides,
  };
}

function createPollerPool({
  throttleSeconds = 0,
  dueRows = [makeLease()],
  claimAffected = 1,
  cursorMs = null,
  consecutiveFailures = 0,
  lastSuccessAt = null,
  account = null,
  syncEnabled = true,
  userStatus = 'Active',
} = {}) {
  const queryLog = [];
  const transactionLog = [];
  let nextListenId = 1000;
  let throttleSet = null;

  const handle = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    queryLog.push({ q, params });
    if (q.startsWith('SELECT GREATEST(0, CEIL(TIMESTAMPDIFF')) return [{ seconds: throttleSeconds }];
    if (q.startsWith('SELECT s.connection_id, s.user_id')) return dueRows;
    if (q.startsWith('UPDATE Spotify_History_Sync SET lease_owner')) return { affectedRows: claimAffected };
    if (q.startsWith('SELECT cursor_ms, consecutive_failures')) {
      return [{
        cursor_ms: cursorMs, consecutive_failures: consecutiveFailures, last_success_at: lastSuccessAt,
      }];
    }
    if (q.startsWith('UPDATE Spotify_History_Poll_Throttle')) {
      throttleSet = params[0];
      return { affectedRows: 1 };
    }
    if (q.startsWith('SELECT user_id, account_status FROM Users WHERE user_id = ? FOR UPDATE')) {
      return [{ user_id: Number(params[0]), account_status: userStatus }];
    }
    if (q.startsWith('SELECT external_user_id, CAST(subject_generation AS CHAR)')) {
      return account === null ? [{
        external_user_id: EXTERNAL_USER_ID, subject_generation: String(SUBJECT_GENERATION),
        granted_scopes: 'user-read-recently-played',
      }] : account;
    }
    if (q.startsWith('SELECT enabled FROM Spotify_History_Sync')) {
      return syncEnabled ? [{ enabled: 1 }] : [];
    }
    if (q.startsWith('SELECT source_key FROM User_Listen_Observations')) return [];
    if (q.startsWith('SELECT ps.external_track_id, mt.master_track_id')) return [];
    if (q.startsWith('SELECT incoming.input_index AS position')) return [];
    if (q.startsWith('INSERT INTO User_Listens')) {
      const count = (q.match(/\(\?/g) || []).length;
      return { affectedRows: count };
    }
    if (q.startsWith('SELECT CAST(listen_id AS CHAR) AS id FROM User_Listens')) {
      const count = Number(params[params.length - 1]);
      return Array.from({ length: count }, () => ({ id: String(nextListenId++) }));
    }
    if (q.startsWith('INSERT INTO User_Listen_Observations')) {
      transactionLog.push({ q, params });
      return { affectedRows: (q.match(/\(\?/g) || []).length };
    }
    if (q.startsWith('UPDATE Spotify_History_Sync SET enabled = ?, status = ?')
      || q.startsWith("UPDATE Spotify_History_Sync SET status = 'active'")) {
      transactionLog.push({ q, params });
      return { affectedRows: 1 };
    }
    throw new Error(`Unexpected poller SQL: ${q}`);
  };

  return {
    queryLog,
    transactionLog,
    get throttleSet() { return throttleSet; },
    set throttleSeconds(value) { throttleSeconds = value; },
    pool: {
      query: handle,
      execute: async (sql, params) => [await handle(sql, params), []],
      getConnection: async () => ({
        beginTransaction: async () => {},
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
        execute: async (sql, params) => [await handle(sql, params), []],
      }),
    },
  };
}

function withPool(pool, fn) {
  db.setPool(pool);
  return Promise.resolve().then(fn).finally(() => db.setPool(null));
}

function withFetchPages(pages, fn) {
  const original = spotify.fetchRecentlyPlayedHistoryPage;
  let calls = 0;
  spotify.fetchRecentlyPlayedHistoryPage = async (...args) => {
    const page = pages[calls++];
    if (page instanceof Error) throw page;
    if (typeof page === 'function') return page(args);
    return page;
  };
  return Promise.resolve().then(() => fn(() => calls)).finally(() => {
    spotify.fetchRecentlyPlayedHistoryPage = original;
  });
}

function withToken(fake, fn) {
  const original = fakeGetFencedToken;
  fakeGetFencedToken = fake;
  return Promise.resolve().then(fn).finally(() => {
    fakeGetFencedToken = original;
  });
}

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

test('Phase 21: poller claims a due lease with subject fences, writes null-duration observations, and schedules the next due tick', async () => {
  const store = createPollerPool();
  const pages = [
    {
      items: [
        item(ID_A, T1),
        item(ID_B, T2),
        item(ID_A, T1, { is_local: true }),
        item(ID_A, T1, { is_episode: true }),
        item('short', T3),
        ...Array.from({ length: 45 }, () => item(ID_A, T1)),
      ],
      cursors: { before: Date.parse(T2) },
    },
    { items: [item(ID_A, T3)], cursors: { before: Date.parse(T3) } },
  ];

  await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true', SPOTIFY_HISTORY_POLL_INTERVAL_SECONDS: undefined }, async () => {
    await withPool(store.pool, async () => {
      await withToken(async () => 'valid-token', async () => {
        await withFetchPages(pages, async (fetchCount) => {
          const result = await poller.runSpotifyHistoryPoller();
          assert.deepEqual(result, { processed: 1, failed: 0 });
          assert.equal(fetchCount(), 2, 'fetches until a page has fewer than PAGE_SIZE items');
        });
      });
    });
  });

  const claim = store.queryLog.find(({ q }) => q.startsWith('UPDATE Spotify_History_Sync SET lease_owner'));
  assert.match(claim.q, /BINARY external_user_id = BINARY \? AND subject_generation = CAST\(\? AS UNSIGNED\)/);
  assert.match(claim.q, /next_poll_at <= UTC_TIMESTAMP\(6\)/);
  assert.match(claim.q, /lease_expires_at <= UTC_TIMESTAMP\(6\)/);
  assert.deepEqual(claim.params.slice(1), [CONNECTION_ID, USER_ID, EXTERNAL_USER_ID, String(SUBJECT_GENERATION)]);
  assert.match(claim.params[0], /^[0-9a-f-]{36}$/, 'claim takes a unique UUID lease owner');

  const insert = store.transactionLog.find(({ q }) => q.startsWith('INSERT INTO User_Listen_Observations'));
  assert.ok(insert, 'writes observations through the canonical writeObservations path');
  assert.equal((insert.q.match(/\(\?/g) || []).length, 3);
  assert.ok(insert.params.includes('spotify_recent'));
  for (let index = 0; index < 3; index += 1) {
    assert.equal(insert.params[4 + index * 12], CONNECTION_ID, 'observations carry the connection fence');
    assert.equal(insert.params[9 + index * 12], null, 'Spotify Recently Played has no measured duration');
  }
  const keys = insert.params.filter((value) => typeof value === 'string' && value.startsWith('v1:'));
  assert.deepEqual(keys, [
    `v1:${ID_A}:${T3}`,
    `v1:${ID_B}:${T2}`,
    `v1:${ID_A}:${T1}`,
  ]);

  const update = store.transactionLog.find(({ q }) => q.startsWith("UPDATE Spotify_History_Sync SET status = 'active'"));
  assert.ok(update);
  assert.equal(update.params[0], '2026-01-15 11:58:00.000000', 'coverage_started_at is the earliest observed play');
  assert.equal(update.params[1], Date.parse(T1), 'cursor_ms is the newest observed played timestamp');
  assert.equal(update.params[2], false, 'coverage gap is false for a continuous page scan');
  assert.ok(update.params[3] <= 1799 && update.params[3] >= 1620,
    'next_poll_at is set below 1800s so the next 30-minute tick sees this row as due');
  assert.equal(update.params[4], CONNECTION_ID);
});

test('Phase 21: poller refreshes the fenced token once on 401 before reading pages', async () => {
  const store = createPollerPool();
  const fenceCalls = [];
  const unauthorized = Object.assign(new Error('Spotify token expired'), {
    statusCode: 401, upstreamStatus: 401,
  });

  await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true' }, async () => {
    await withPool(store.pool, async () => {
      await withToken(async (userId, options) => {
        fenceCalls.push({ userId, ...options });
        return options.forceRefresh ? 'fresh-token' : 'stale-token';
      }, async () => {
        await withFetchPages([unauthorized, { items: [item(ID_A, T1)] }], async (fetchCount) => {
          const result = await poller.runSpotifyHistoryPoller();
          assert.deepEqual(result, { processed: 1, failed: 0 });
          assert.equal(fetchCount(), 2);
        });
      });
    });
  });

  assert.equal(fenceCalls.length, 2);
  assert.deepEqual(fenceCalls[0], {
    userId: USER_ID, connectionId: CONNECTION_ID,
    expectedExternalUserId: EXTERNAL_USER_ID, expectedSubjectGeneration: String(SUBJECT_GENERATION),
  });
  assert.equal(fenceCalls[1].forceRefresh, true);
  assert.equal(fenceCalls[1].connectionId, CONNECTION_ID);
});

test('Phase 21: 429 throttles all workers globally and pauses the lease without disabling it', async () => {
  const store = createPollerPool();
  const rateLimit = Object.assign(new Error('Spotify rate limit'), {
    statusCode: 429, upstreamStatus: 429, retryAfterSeconds: 7200,
  });

  await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true' }, async () => {
    await withPool(store.pool, async () => {
      await withFetchPages([rateLimit], async () => {
        assert.deepEqual(await poller.runSpotifyHistoryPoller(), { processed: 1, failed: 0 });
      });
      assert.equal(store.throttleSet, 7200);
      const pause = store.transactionLog.find(({ q }) => q.startsWith('UPDATE Spotify_History_Sync SET enabled = ?, status = ?'));
      assert.ok(pause);
      assert.equal(pause.params[0], true, 'rate limiting keeps polling enabled');
      assert.equal(pause.params[1], 'paused_rate_limit');
      assert.equal(pause.params[2], 1, 'rate-limit response counts as a failure');
      assert.equal(pause.params[4], true, 'expected coverage gap on a two-hour outage');
      assert.equal(pause.params[5], false, 'rate limiting is not a reconnect-required subject failure');
      assert.ok(pause.params[6] >= 7200 && pause.params[6] <= 7379,
        'the lease resumes only after the shared throttle window plus jitter');
      assert.equal(pause.params[7], CONNECTION_ID);

      const before = store.queryLog.length;
      store.throttleSeconds = 60;
      assert.deepEqual(await poller.runSpotifyHistoryPoller(), { processed: 0, failed: 0 });
      assert.equal(store.queryLog.length, before + 1, 'global throttle prevents due-row scan');
    });
  });
});

test('Phase 21: missing scope, expired grants, and stale connections take distinct recovery actions', async () => {
  const missingScope = Object.assign(new Error('missing scope'), { code: 'MISSING_SCOPE' });
  const storeMissing = createPollerPool();
  await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true' }, async () => {
    await withPool(storeMissing.pool, async () => {
      await withFetchPages([missingScope], async () => {
        assert.deepEqual(await poller.runSpotifyHistoryPoller(), { processed: 1, failed: 0 });
      });
    });
  });
  const reconnect = storeMissing.transactionLog.find(({ q }) => q.startsWith('UPDATE Spotify_History_Sync SET enabled = ?, status = ?'));
  assert.equal(reconnect.params[0], false, 'reconnect required disables polling');
  assert.equal(reconnect.params[1], 'reconnect_required');
  assert.equal(reconnect.params[5], true, 'reconnect clears next_poll_at');
  const accountFence = storeMissing.queryLog.find(({ q }) => q.startsWith('SELECT external_user_id, CAST(subject_generation AS CHAR)'));
  assert.ok(accountFence, 'finalize still re-checks the account fence for reconnect');

  const staleConnection = Object.assign(new Error('stale'), { code: 'STALE_CONNECTION' });
  const storeStale = createPollerPool();
  await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true' }, async () => {
    await withPool(storeStale.pool, async () => {
      await withFetchPages([staleConnection], async () => {
        assert.deepEqual(await poller.runSpotifyHistoryPoller(), { processed: 0, failed: 0 });
      });
    });
  });
  assert.equal(storeStale.transactionLog.length, 0, 'stale connection does not mutate the old lease');

  const forbidden = Object.assign(new Error('forbidden'), { upstreamStatus: 403 });
  const storeForbidden = createPollerPool();
  await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true' }, async () => {
    await withPool(storeForbidden.pool, async () => {
      await withFetchPages([forbidden], async () => {
        assert.deepEqual(await poller.runSpotifyHistoryPoller(), { processed: 1, failed: 0 });
      });
    });
  });
  assert.equal(storeForbidden.transactionLog[0].params[1], 'reconnect_required');

  const storeRace = createPollerPool({ claimAffected: 0 });
  await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true' }, async () => {
    await withPool(storeRace.pool, async () => {
      await withFetchPages([{ items: [item(ID_A, T1)] }], async (fetchCount) => {
        assert.deepEqual(await poller.runSpotifyHistoryPoller(), { processed: 0, failed: 0 });
        assert.equal(fetchCount(), 0, 'losing the lease claim never calls Spotify');
      });
    });
  });
  assert.equal(storeRace.transactionLog.length, 0);
});

test('Phase 21: unusable Spotify timestamps mark coverage_gap without dropping valid observations', async () => {
  const store = createPollerPool();
  const pages = [{
    items: [item(ID_A, T1), item(ID_B, 'not-a-time'), item(ID_A, T2)],
    cursors: { before: Date.parse(T1) },
  }];

  await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true' }, async () => {
    await withPool(store.pool, async () => {
      await withFetchPages(pages, async () => {
        assert.deepEqual(await poller.runSpotifyHistoryPoller(), { processed: 1, failed: 0 });
      });
    });
  });

  const update = store.transactionLog.find(({ q }) => q.startsWith("UPDATE Spotify_History_Sync SET status = 'active'"));
  assert.ok(update);
  assert.equal(update.params[2], true, 'an unparseable provider timestamp is reported as a coverage gap');
  const insert = store.transactionLog.find(({ q }) => q.startsWith('INSERT INTO User_Listen_Observations'));
  assert.equal((insert.q.match(/\(\?/g) || []).length, 2, 'only rows with valid provider timestamps become observations');
  const keys = insert.params.filter((value) => typeof value === 'string' && value.startsWith('v1:'));
  assert.deepEqual(keys.sort(), [`v1:${ID_A}:${T1}`, `v1:${ID_A}:${T2}`].sort());
});

test('Phase 21: a token revoked after the forced refresh takes the reconnect path', async () => {
  const store = createPollerPool();
  const fenceCalls = [];
  const unauthorized = Object.assign(new Error('Spotify token revoked'), {
    statusCode: 401, upstreamStatus: 401,
  });

  await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true' }, async () => {
    await withPool(store.pool, async () => {
      await withToken(async (userId, options) => {
        fenceCalls.push({ userId, ...options });
        return options.forceRefresh ? 'fresh-token' : 'stale-token';
      }, async () => {
        await withFetchPages([unauthorized, unauthorized], async () => {
          assert.deepEqual(await poller.runSpotifyHistoryPoller(), { processed: 1, failed: 0 });
        });
      });
    });
  });

  assert.equal(fenceCalls.length, 2, 'the poller refreshes once before treating the second 401 as revoked');
  const update = store.transactionLog.find(({ q }) => q.startsWith('UPDATE Spotify_History_Sync SET enabled = ?, status = ?'));
  assert.ok(update);
  assert.equal(update.params[0], false, 'revoked authorization disables the lease');
  assert.equal(update.params[1], 'reconnect_required');
  assert.equal(update.params[5], true, 'reconnect clears next_poll_at');
});

test('Phase 21: subject changes or sync revocation between claim and finalize drop the old lease', async () => {
  const changedSubject = createPollerPool({
    account: [{
      external_user_id: 'spotify-other-user', subject_generation: '3',
      granted_scopes: 'user-read-recently-played',
    }],
  });
  await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true' }, async () => {
    await withPool(changedSubject.pool, async () => {
      await withFetchPages([{ items: [item(ID_A, T1)] }], async () => {
        assert.deepEqual(await poller.runSpotifyHistoryPoller(), { processed: 0, failed: 0 });
      });
    });
  });
  assert.equal(changedSubject.transactionLog.length, 0, 'a changed Spotify subject never writes through the stale lease');

  const revokedSync = createPollerPool({ syncEnabled: false });
  await withEnv({ SPOTIFY_HISTORY_POLLING_ENABLED: 'true' }, async () => {
    await withPool(revokedSync.pool, async () => {
      await withFetchPages([{ items: [item(ID_A, T1)] }], async () => {
        assert.deepEqual(await poller.runSpotifyHistoryPoller(), { processed: 0, failed: 0 });
      });
    });
  });
  assert.equal(revokedSync.transactionLog.length, 0, 'a disabled or deleted sync row cannot be finalized by the old lease');
});
