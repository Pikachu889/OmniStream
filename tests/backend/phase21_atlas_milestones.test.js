const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.AUTH_SECRET = 'phase21-tests-only';

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const listening = require('../../src/backend/services/listeningHistoryService');
const milestones = require('../../src/backend/services/milestoneService');
const { getAtlas } = require('../../src/backend/services/atlasService');

const USER_ID = 7;
const AS_OF = '2026-01-02T03:04:05.123456Z';

function normalize(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function createPool(handler) {
  const log = [];
  let commits = 0;
  let rollbacks = 0;
  const connection = {
    beginTransaction: async () => {},
    commit: async () => { commits += 1; },
    rollback: async () => { rollbacks += 1; },
    release: () => {},
    execute: async (sql, params = []) => {
      const q = normalize(sql);
      log.push({ q, params });
      return [await handler(q, params), []];
    },
  };
  return {
    log,
    get commits() { return commits; },
    get rollbacks() { return rollbacks; },
    pool: {
      execute: connection.execute,
      getConnection: async () => connection,
    },
  };
}

function withPool(pool, fn) {
  db.setPool(pool);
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

const MILESTONE_PROGRESS = {
  first_steps: 1,
  artist_discovery: 5,
  genre_exploration: 3,
  playlist_craft: 3,
  across_the_dial: 1,
  library_in_transit: 1,
  shared_signal: 1,
  local_signal: 1,
};

function progressAtBoundary(multiplier) {
  return {
    first_steps: multiplier ? 1 : 0,
    artist_discovery: multiplier ? 5 : 4,
    genre_exploration: multiplier ? 3 : 2,
    playlist_craft: multiplier ? 3 : 2,
    across_the_dial: multiplier ? 1 : 0,
    library_in_transit: multiplier ? 1 : 0,
    shared_signal: multiplier ? 1 : 0,
    local_signal: multiplier ? 1 : 0,
  };
}

function createMilestonePool({ progress = progressAtBoundary(true), initialUnlocked = [] } = {}) {
  const state = { next_sequence: '1', unlocked: [...initialUnlocked] };
  const unlockInserts = [];
  const sequenceUpdates = [];

  const store = createPool(async (q, params) => {
    if (q.startsWith('INSERT IGNORE INTO User_Milestone_State')) return { affectedRows: 1 };
    if (q.startsWith('SELECT CAST(next_sequence AS CHAR) AS next_sequence')) {
      return [{ next_sequence: state.next_sequence }];
    }
    if (q.startsWith('WITH viewer AS')) return [progress];
    if (q.startsWith('INSERT INTO User_Milestone_Unlocks')) {
      const rows = [];
      for (let index = 0; index < params.length; index += 9) {
        const p = params.slice(index, index + 9);
        rows.push({
          key: p[1], sequence: p[2], family: p[3], display_name: p[4],
          goal_snapshot: p[5], progress_snapshot: p[6], reward_snapshot: p[7], xp_snapshot: p[8],
          unlocked_at: '2026-01-02 03:04:05.123456',
        });
      }
      state.unlocked.push(...rows);
      unlockInserts.push(params);
      return { affectedRows: rows.length };
    }
    if (q.startsWith('UPDATE User_Milestone_State SET next_sequence = ?')) {
      state.next_sequence = params[0];
      sequenceUpdates.push(params);
      return { affectedRows: 1 };
    }
    if (q.startsWith('SELECT milestone_key AS `key`')) {
      if (q.includes('AND sequence >=')) {
        const minimum = BigInt(params[1]);
        return state.unlocked
          .filter((award) => BigInt(award.sequence) >= minimum)
          .sort((a, b) => {
            const left = BigInt(a.sequence);
            const right = BigInt(b.sequence);
            return left < right ? -1 : left > right ? 1 : 0;
          });
      }
      if (q.includes('ORDER BY')) {
        const hasCursor = q.includes('AND sequence <');
        const cursor = hasCursor ? params[1] : null;
        const limit = Number(params[params.length - 1]);
        return [...state.unlocked]
          .filter((award) => !cursor || BigInt(award.sequence) < BigInt(cursor))
          .sort((a, b) => {
            const left = BigInt(a.sequence);
            const right = BigInt(b.sequence);
            return left > right ? -1 : left < right ? 1 : 0;
          })
          .slice(0, limit);
      }
      return [...state.unlocked];
    }
    throw new Error(`Unexpected milestone SQL: ${q}`);
  });

  return {
    pool: store.pool,
    log: store.log,
    get commits() { return store.commits; },
    get rollbacks() { return store.rollbacks; },
    state,
    unlockInserts,
    sequenceUpdates,
  };
}

function atlasTrack(overrides = {}) {
  return {
    track_key: 'mt:41', master_track_id: 41, external_id: 'AbCdEfGhIjKlMnOpQrStUv',
    title: 'Signal Drift', snapshot_artists: '["Neon Horizon"]',
    genre_id: null, genre_name: null,
    saved_at: '2026-01-01 10:00:00.000000', last_played_at: '2026-01-02 11:00:00.000000',
    sort_at: '2026-01-02 11:00:00.000000', plays: 3, recent_plays: 2,
    sort_iso: '2026-01-02T11:00:00.000000Z', saved_iso: '2026-01-01T10:00:00.000000Z',
    played_iso: '2026-01-02T11:00:00.000000Z',
    artists: JSON.stringify([
      { artist_id: 2, name: 'Beta Artist' },
      { artist_id: 1, name: 'Alpha Artist' },
    ]),
    sources: JSON.stringify([
      { provider: 'YouTube', external_id: 'dQw4w9WgXcQ', relationship: 'listened' },
      { provider: 'Spotify', external_id: 'ZyXwVuTsRqPoNmLkJiHgFe', relationship: 'available' },
      { provider: 'Spotify', external_id: 'AbCdEfGhIjKlMnOpQrStUv', relationship: 'available' },
    ]),
    ...overrides,
  };
}

function createAtlasPool(responses) {
  let active = responses[0];
  let responseIndex = 0;
  return createPool(async (q) => {
    if (q.startsWith('SELECT user_id, account_status FROM Users WHERE user_id = ? FOR UPDATE')) {
      return [{ user_id: USER_ID, account_status: 'Active' }];
    }
    if (q.startsWith('SELECT LOWER(h.occurrence_id) AS source_key')) return [];
    if (q.startsWith('SELECT DATE_FORMAT(UTC_TIMESTAMP(6)')) return [{ as_of: AS_OF }];
    if (q.includes(', page AS (')) {
      active = responses[Math.min(responseIndex, responses.length - 1)];
      responseIndex += 1;
      return active.page;
    }
    if (q.includes('SELECT s.provider, COUNT(DISTINCT f.track_key) AS track_count')) return active.providers;
    if (q.includes('SELECT genre_id AS id, COALESCE(genre_name')) return active.genres;
    throw new Error(`Unexpected Atlas SQL: ${q}`);
  });
}

test('Phase 21: milestones unlock only at exact proof boundaries with deterministic server timestamps and sequence', async () => {
  const below = createMilestonePool({ progress: progressAtBoundary(false) });
  await withPool(below.pool, async () => {
    const result = await milestones.getMilestones(USER_ID, '10');
    assert.equal(result.definitions.length, 26);
    assert.ok(result.definitions.every((item) => item.unlocked === false));
    assert.equal(result.definitions.find((item) => item.key === 'artist_discovery').progress, 4);
    assert.equal(result.definitions.find((item) => item.key === 'genre_exploration').progress, 2);
    assert.equal(result.definitions.find((item) => item.key === 'playlist_craft').progress, 2);
    assert.equal(result.history.length, 0);
    assert.equal(result.level.total_xp, 0);
    assert.equal(below.unlockInserts.length, 0, 'goal-minus-one progress must not unlock a milestone');
    assert.equal(below.commits, 1);
    assert.equal(below.rollbacks, 0);
  });

  const exact = createMilestonePool({ progress: progressAtBoundary(true) });
  await withPool(exact.pool, async () => {
    const first = await milestones.getMilestones(USER_ID, '10');
    assert.equal(first.awards, undefined, 'GET response exposes history/definitions, not a transient award list');
    assert.equal(exact.unlockInserts.length, 1);
    assert.equal(exact.unlockInserts[0].length, 8 * 9);
    assert.deepEqual(
      exact.unlockInserts[0].filter((_, index) => index % 9 === 2),
      ['1', '2', '3', '4', '5', '6', '7', '8'],
      'sequences are allocated once in definition order under the user state lock'
    );
    assert.equal(exact.sequenceUpdates[0][0], '9');
    const insertSql = exact.log.find(({ q }) => q.startsWith('INSERT INTO User_Milestone_Unlocks')).q;
    assert.match(insertSql, /UTC_TIMESTAMP\(6\)/, 'unlock timestamps come from the database clock, not the client');
    assert.ok(!exact.unlockInserts[0].some((value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)),
      'no client-controlled timestamp is bound into milestone unlocks');

    assert.equal(first.history.length, 8);
    assert.deepEqual(first.history.map((award) => award.sequence), ['8', '7', '6', '5', '4', '3', '2', '1']);
    const firstSteps = first.history.find((award) => award.key === 'first_steps');
    assert.equal(firstSteps.goal_snapshot, 1);
    assert.equal(firstSteps.progress_snapshot, 1);
    assert.equal(firstSteps.reward_snapshot, 'Signal Tuner badge');
    assert.equal(firstSteps.xp_snapshot, 25);
    assert.deepEqual(first.level, {
      number: 5,
      xp: 0,
      total_xp: 400,
      next_level_xp: 100,
      level_xp_span: 100,
      level_start_xp: 400,
      next_level_total_xp: 500,
      progress_percent: 0,
      title: 'Patchbay Engineer',
      studio_title: 'Patchbay Engineer',
      next_studio_title: 'Broadcast Selector',
      next_studio_title_level: 6,
    });
    assert.deepEqual(first.summary, {
      earned_count: 8,
      total_count: 26,
      total_xp: 400,
      studio_title: 'Patchbay Engineer',
    });
    const phase21Keys = new Set(Object.keys(MILESTONE_PROGRESS));
    assert.ok(
      first.definitions
        .filter((item) => phase21Keys.has(item.key))
        .every((item) => item.unlocked && item.sequence !== null)
    );

    const evidenceSql = exact.log.find(({ q }) => q.startsWith('WITH viewer AS')).q;
    assert.match(evidenceSql, /COUNT\(DISTINCT ta\.artist_id\)/, 'artist discovery counts distinct catalog artists');
    assert.match(evidenceSql, /COUNT\(DISTINCT s\.genre_id\)/, 'genre exploration counts distinct classified genres');
    assert.match(evidenceSql, /COUNT\(DISTINCT pt\.master_track_id\)/, 'playlist craft counts distinct genuine tracks');
    assert.match(evidenceSql, /HAVING COUNT\(DISTINCT ps\.platform\) >= 2/, 'cross-provider proof requires two verified providers');
    assert.match(evidenceSql, /j\.status = 'Completed'/, 'library transit requires a completed provider import');
    assert.match(evidenceSql, /pc\.permission_level = 'Editor'/, 'shared signal requires an editor collaboration');
    assert.match(evidenceSql, /lu\.rights_confirmed = TRUE/, 'local signal requires confirmed rights');
    assert.match(evidenceSql, /private_upload\.owner_id <> v\.id/, 'private uploads belonging to other users are excluded');

    const second = await milestones.getMilestones(USER_ID, '10');
    assert.equal(exact.unlockInserts.length, 1, 're-evaluating fulfilled milestones is idempotent');
    assert.equal(exact.sequenceUpdates.length, 1, 'next_sequence advances only when new awards are inserted');
    assert.equal(second.history.length, 8);
    assert.equal(exact.commits, 2);
    assert.equal(exact.rollbacks, 0);
  });
});

test('Phase 21: milestone evaluation locks state in a transaction and rolls back without partial awards', async () => {
  const failing = createPool(async (q) => {
    if (q.startsWith('INSERT IGNORE INTO User_Milestone_State')) return { affectedRows: 1 };
    if (q.startsWith('SELECT CAST(next_sequence AS CHAR) AS next_sequence')) return [{ next_sequence: '1' }];
    if (q.startsWith('WITH viewer AS')) throw new Error('synthetic evidence failure');
    throw new Error(`Unexpected milestone SQL: ${q}`);
  });

  await withPool(failing.pool, async () => {
    await assert.rejects(() => milestones.getMilestones(USER_ID, '10'), /synthetic evidence failure/);
    assert.deepEqual(await milestones.newMilestones(USER_ID), [], 'post-commit milestone refresh must not fail the originating mutation');
    assert.equal(failing.commits, 0);
    assert.equal(failing.rollbacks, 2);
    assert.ok(failing.log.some(({ q }) => q.startsWith('SELECT CAST(next_sequence AS CHAR)') && q.includes('FOR UPDATE')),
      'milestone sequence allocation is serialized by a row lock');
    assert.ok(!failing.log.some(({ q }) => q.startsWith('INSERT INTO User_Milestone_Unlocks')),
      'a failed evaluation cannot leave partial unlock rows');
  });
});

test('Phase 21: Atlas returns scoped graph/list facets with deterministic cursor time and unsorted genre identity', async () => {
  const row = atlasTrack();
  const empty = { page: [], providers: [], genres: [] };
  const pool = createAtlasPool([
    {
      page: [row, atlasTrack({ track_key: 'mt:42', master_track_id: 42, title: 'Second Signal' })],
      providers: [{ provider: 'Spotify', track_count: 2, saved_count: 1, listened_count: 1 }],
      genres: [{ id: null, name: 'Unsorted', track_count: 2 }],
    },
    empty,
    empty,
  ]);

  await withPool(pool.pool, async () => {
    const combined = await getAtlas(USER_ID, { scope: 'combined', limit: '1', recent_days: '30' });
    assert.equal(combined.scope, 'combined');
    assert.equal(combined.recent_window_days, 30);
    assert.equal(combined.tracks.length, 1);
    assert.equal(combined.tracks[0].key, 'mt:41');
    assert.equal(combined.tracks[0].genre, null, 'missing genre stays null so the client can label it Unsorted');
    assert.deepEqual(combined.tracks[0].artists.map((artist) => artist.artist_id), [1, 2], 'graph artists are deterministic by catalog id');
    assert.deepEqual(combined.tracks[0].sources.map((source) => `${source.provider}:${source.relationship}`), [
      'Spotify:available', 'Spotify:available', 'YouTube:listened',
    ], 'ledger sources keep provider then relationship order');
    assert.equal(combined.facets.genres[0].id, 'unsorted');
    assert.equal(combined.facets.providers[0].provider, 'Spotify');
    assert.equal(typeof combined.next_cursor, 'string');

    const cursor = JSON.parse(Buffer.from(combined.next_cursor, 'base64url').toString('utf8'));
    assert.deepEqual(cursor, { key: 'mt:41', sort_at: row.sort_iso, as_of: AS_OF });

    const pageQueries = () => pool.log.filter(({ q }) => q.includes(', page AS ('));
    const combinedSql = pageQueries()[0].q;
    assert.match(combinedSql, /recent_plays > 0/);
    assert.doesNotMatch(combinedSql, /AND FALSE/);

    const saved = await getAtlas(USER_ID, {
      scope: 'saved', provider: 'Spotify', genre_id: 'unsorted', q: '  Neon  ',
      cursor: combined.next_cursor, limit: '30', recent_days: '30',
    });
    assert.equal(saved.scope, 'saved');
    const savedSql = pageQueries()[1].q;
    assert.match(savedSql, /AND FALSE/, 'saved scope excludes listen-only tracks');
    assert.match(savedSql, /d\.genre_id IS NULL/, 'unsorted is a first-class genre filter');
    assert.match(savedSql, /src\.provider = \?/);
    assert.equal((savedSql.match(/LOCATE\(LOWER\(\?\)/g) || []).length, 3, 'search covers title, catalog artist, and snapshot artist');
    const savedParams = pageQueries()[1].params;
    assert.deepEqual(savedParams.slice(0, 3), [USER_ID, 30, listening.sqlTime(AS_OF)]);
    assert.ok(savedParams.includes('Spotify'));
    assert.equal(savedParams.filter((value) => value === 'Neon').length, 3);
    assert.ok(savedParams.includes('mt:41'), 'cursor key is bound for the stable sort tie-break');
    assert.equal(savedParams.at(-1), 31, 'service fetches limit + 1 to detect another page');

    const recent = await getAtlas(USER_ID, { scope: 'recent', cursor: combined.next_cursor, limit: '30' });
    assert.equal(recent.scope, 'recent');
    const recentSql = pageQueries()[2].q;
    assert.match(recentSql, /WHERE FALSE/, 'recent scope excludes saved-only tracks');
    assert.match(recentSql, /recent_plays > 0/);
    assert.equal(pool.log.filter(({ q }) => q.startsWith('SELECT DATE_FORMAT(UTC_TIMESTAMP(6)')).length, 1,
      'cursor pagination reuses the original as_of instead of moving the window');
    assert.equal(pool.commits, 6, 'each Atlas read performs app backfill and snapshot transactions');
    assert.equal(pool.rollbacks, 0);
  });
});

test('Phase 21: Atlas and milestone routes require auth, stay private, and reject malformed cursors/scopes', async () => {
  const store = createPool(async () => []);
  setMockPoolWithActiveUsers(db, store.pool);
  await withPool(store.pool, async () => {
    await withServer(async (baseUrl) => {
      const token = signToken({ user_id: USER_ID, role: 'Listener' });
      const auth = { Authorization: `Bearer ${token}` };

      for (const path of ['/api/atlas', '/api/milestones']) {
        const anonymous = await fetch(`${baseUrl}${path}`);
        assert.equal(anonymous.status, 401);
        assert.match(anonymous.headers.get('cache-control') || '', /private, no-store/);
      }

      const badMilestoneCursor = await fetch(`${baseUrl}/api/milestones?cursor=not-a-sequence`, { headers: auth });
      assert.equal(badMilestoneCursor.status, 400);
      assert.match(badMilestoneCursor.headers.get('cache-control') || '', /private, no-store/);
      const badMilestoneLimit = await fetch(`${baseUrl}/api/milestones?limit=0`, { headers: auth });
      assert.equal(badMilestoneLimit.status, 400);

      const badScope = await fetch(`${baseUrl}/api/atlas?scope=everything`, { headers: auth });
      assert.equal(badScope.status, 400);
      assert.match(badScope.headers.get('cache-control') || '', /private, no-store/);
      const badProvider = await fetch(`${baseUrl}/api/atlas?provider=Deezer`, { headers: auth });
      assert.equal(badProvider.status, 400);
      const badSearch = await fetch(`${baseUrl}/api/atlas?q=${'x'.repeat(101)}`, { headers: auth });
      assert.equal(badSearch.status, 400);
    });
  });
});
