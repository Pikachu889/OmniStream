const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const { chooseCanonicalGenre, normalizeCanonicalGenre } = require('../../src/backend/providers/baseAdapter');
const {
  enrichTrackGenre,
  lookupMusicBrainzGenre,
} = require('../../src/backend/services/musicBrainzService');
const discogsService = require('../../src/backend/services/discogsService');
const { parseCliArgs, fetchEligibleBatch } = require('../../scripts/backfill-track-genres');

test('provider genre normalization rejects generic values and canonicalizes known aliases', () => {
  assert.equal(normalizeCanonicalGenre(' hip hop '), 'Hip-Hop');
  assert.equal(normalizeCanonicalGenre('K-Pop'), 'K-Pop');
  assert.equal(normalizeCanonicalGenre('music'), null);
  assert.equal(normalizeCanonicalGenre('https://example.test/genre'), null);
  assert.equal(chooseCanonicalGenre([
    { name: 'Rock', count: 100 },
    { name: 'Indie Rock', count: 1, official: true },
  ]), 'Indie Rock', 'official provider genres take precedence over generic tag frequency');
});

test('MusicBrainz genre lookup is disabled without a configured contact', async () => {
  const previousContact = process.env.MUSICBRAINZ_CONTACT;
  const previousFetch = global.fetch;
  let databaseCalls = 0;
  delete process.env.MUSICBRAINZ_CONTACT;
  global.fetch = async () => {
    throw new Error('MusicBrainz must not be called without a contact');
  };
  setMockPoolWithActiveUsers(db, {
    execute: async () => {
      databaseCalls += 1;
      return [[], []];
    },
  });

  try {
    const result = await lookupMusicBrainzGenre({
      title: 'No Contact Cache Test',
      artists: ['Test Artist'],
    });
    assert.equal(result, null);
    assert.equal(databaseCalls, 0);
  } finally {
    if (previousContact === undefined) delete process.env.MUSICBRAINZ_CONTACT;
    else process.env.MUSICBRAINZ_CONTACT = previousContact;
    global.fetch = previousFetch;
  }
});

test('confident MusicBrainz match replaces an unknown stored genre and records provenance', async () => {
  const previousContact = process.env.MUSICBRAINZ_CONTACT;
  const previousFetch = global.fetch;
  const statements = [];
  process.env.MUSICBRAINZ_CONTACT = 'test@example.test';
  global.fetch = async (url) => {
    assert.match(String(url), /musicbrainz\.org\/ws\/2\/recording/);
    return new Response(JSON.stringify({
      recordings: [{
        id: 'musicbrainz-recording-id',
        score: 100,
        title: 'Genre Test Song',
        'artist-credit': [{ name: 'Test Artist' }],
        length: 180_000,
        genres: [{ name: 'Indie Rock', count: 8 }],
      }],
    }), { status: 200 });
  };

  const connection = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute: async (sql) => {
      const query = sql.replace(/\s+/g, ' ').trim();
      if (query.startsWith('UPDATE MusicBrainz_Rate_Limit')) return [{ affectedRows: 1 }, []];
      if (query.startsWith('SELECT GREATEST(TIMESTAMPDIFF')) return [[{ wait_microseconds: 0 }], []];
      throw new Error(`Unexpected rate-limit query: ${query}`);
    },
  };

  setMockPoolWithActiveUsers(db, {
    getConnection: async () => connection,
    execute: async (sql, params = []) => {
      const query = sql.replace(/\s+/g, ' ').trim();
      statements.push({ query, params });
      if (query.startsWith('SELECT payload_json FROM MusicBrainz_Cache')) return [[], []];
      if (query.startsWith('INSERT INTO MusicBrainz_Cache')) return [{ affectedRows: 1 }, []];
      if (query.startsWith('SELECT genre_id FROM Genres')) return [[], []];
      if (query.startsWith('INSERT IGNORE INTO Genres')) return [{ insertId: 73 }, []];
      if (query.startsWith('UPDATE Master_Tracks SET genre_id')) return [{ affectedRows: 1 }, []];
      if (query.startsWith('INSERT INTO Track_Metadata_Provenance')) return [{ insertId: 1 }, []];
      if (query.startsWith('SELECT mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name')) return [[], []];
      throw new Error(`Unexpected database query: ${query}`);
    },
  });

  try {
    const result = await enrichTrackGenre(991, {
      title: 'Genre Test Song',
      artists: ['Test Artist'],
      duration_ms: 180_000,
    });

    assert.equal(result.genre, 'Indie Rock');
    assert.ok(statements.some(({ query, params }) => (
      query.startsWith('UPDATE Master_Tracks SET genre_id')
      && params[0] === 73
      && params[1] === 991
    )));
    assert.ok(statements.some(({ query, params }) => (
      query.startsWith('INSERT INTO Track_Metadata_Provenance')
      && params[1] === 'Indie Rock'
    )));
  } finally {
    if (previousContact === undefined) delete process.env.MUSICBRAINZ_CONTACT;
    else process.env.MUSICBRAINZ_CONTACT = previousContact;
    global.fetch = previousFetch;
  }
});

test('Discogs only returns confident official release matches, caches success, and skips private uploads', async () => {
  const previousToken = process.env.DISCOGS_ACCESS_TOKEN;
  const previousContact = process.env.MUSICBRAINZ_CONTACT;
  const previousFetch = global.fetch;
  const calls = [];
  process.env.DISCOGS_ACCESS_TOKEN = 'local-test-token';
  process.env.MUSICBRAINZ_CONTACT = 'test@example.test';
  discogsService.resetDiscogsCache();
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('/database/search?')) {
      return new Response(JSON.stringify({
        results: [{ id: 12345, title: 'Mock Artist - Signal Drift', format: ['Album'] }],
      }), { status: 200 });
    }
    if (String(url) === 'https://api.discogs.com/releases/12345') {
      return new Response(JSON.stringify({
        id: 12345,
        title: 'Signal Drift',
        artists: [{ name: 'Mock Artist' }],
        genres: ['Rock'],
        styles: ['Indie Rock'],
        tracklist: [{
          type_: 'track',
          title: 'Signal Drift',
          duration: '3:00',
          artists: [{ name: 'Mock Artist' }],
        }],
      }), { status: 200 });
    }
    throw new Error(`Unexpected mocked Discogs URL: ${url}`);
  };

  try {
    const metadata = {
      title: 'Signal Drift',
      artists: ['Mock Artist'],
      albumTitle: 'Signal Drift',
      durationMs: 180000,
    };
    const matched = await discogsService.lookupDiscogsGenre(metadata);
    assert.equal(matched.genre, 'Indie Rock');
    assert.equal(matched.release_id, 12345);
    assert.equal(matched.source_recording_id, 'release:12345');
    assert.equal(matched.release_url, 'https://www.discogs.com/release/12345');
    assert.equal(calls.length, 2);
    assert.ok(calls.every(({ url }) => url.startsWith('https://api.discogs.com/')));
    assert.ok(calls.every(({ options }) => options.headers.Authorization === 'Discogs token=local-test-token'));
    assert.ok(calls.every(({ url }) => !url.includes('local-test-token')));

    assert.deepEqual(await discogsService.lookupDiscogsGenre(metadata), matched);
    assert.equal(calls.length, 2, 'successful exact metadata results are cached');
    assert.equal(await discogsService.lookupDiscogsGenre({ ...metadata, isPrivateUpload: true }), null);
    assert.equal(calls.length, 2, 'private uploads never trigger Discogs requests');
  } finally {
    global.fetch = previousFetch;
    discogsService.resetDiscogsCache();
    if (previousToken === undefined) delete process.env.DISCOGS_ACCESS_TOKEN;
    else process.env.DISCOGS_ACCESS_TOKEN = previousToken;
    if (previousContact === undefined) delete process.env.MUSICBRAINZ_CONTACT;
    else process.env.MUSICBRAINZ_CONTACT = previousContact;
  }
});

test('Discogs transient failure is not negative-cached and the genre backfill dry-run remains read-only', async () => {
  const previousToken = process.env.DISCOGS_ACCESS_TOKEN;
  const previousFetch = global.fetch;
  process.env.DISCOGS_ACCESS_TOKEN = 'local-test-token';
  discogsService.resetDiscogsCache();
  let searchCalls = 0;
  global.fetch = async (url) => {
    if (String(url).includes('/database/search?')) {
      searchCalls += 1;
      if (searchCalls === 1) return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({
        results: [{ id: 54321, title: 'Mock Artist - Another Signal' }],
      }), { status: 200 });
    }
    if (String(url) === 'https://api.discogs.com/releases/54321') {
      return new Response(JSON.stringify({
        id: 54321,
        title: 'Another Signal',
        artists: [{ name: 'Mock Artist' }],
        genres: ['Electronic'],
        tracklist: [{ type_: 'track', title: 'Another Signal', duration: '2:30' }],
      }), { status: 200 });
    }
    throw new Error(`Unexpected mocked Discogs URL: ${url}`);
  };

  try {
    const metadata = { title: 'Another Signal', artists: ['Mock Artist'], durationMs: 150000 };
    assert.equal(await discogsService.lookupDiscogsGenre(metadata), null);
    const retry = await discogsService.lookupDiscogsGenre(metadata);
    assert.equal(retry.genre, 'Electronic');
    assert.equal(searchCalls, 2, 'a transient 503 must not suppress a later successful lookup');
  } finally {
    global.fetch = previousFetch;
    discogsService.resetDiscogsCache();
    if (previousToken === undefined) delete process.env.DISCOGS_ACCESS_TOKEN;
    else process.env.DISCOGS_ACCESS_TOKEN = previousToken;
  }

  assert.deepEqual(parseCliArgs(['--dry-run', '--after-id=12', '--limit=20', '--batch-size=5']), {
    apply: false, afterId: 12, limit: 20, batchSize: 5,
  });
  assert.throws(() => parseCliArgs(['--limit=0']), /between 1 and 500/);
  assert.throws(() => parseCliArgs(['--unknown']), /Unknown flag/);

  const originalPool = db.getPool();
  const queries = [];
  db.setPool({
    execute: async (sql, params) => {
      queries.push({ sql: String(sql), params });
      return [[{ master_track_id: 18 }], []];
    },
  });
  try {
    assert.deepEqual(await fetchEligibleBatch(12, 5), [{ master_track_id: 18 }]);
    assert.deepEqual(queries[0].params, [12, 5]);
    assert.match(queries[0].sql, /genre_source = 'unknown'/);
    assert.match(queries[0].sql, /NOT EXISTS[\s\S]*Local_Uploads/);
    assert.match(queries[0].sql, /Platform_Sources[\s\S]*is_available = TRUE/);
  } finally {
    db.setPool(originalPool || null);
  }

  const migration = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '../../db/21_track_genre_provider.sql'),
    'utf8'
  );
  const backfillSource = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '../../scripts/backfill-track-genres.js'),
    'utf8'
  );
  const dryRunBranch = backfillSource.indexOf('if (!opts.apply) {');
  const enrichmentCall = backfillSource.indexOf('await enrichTrackGenre(trackId,');
  assert.ok(dryRunBranch >= 0 && enrichmentCall > dryRunBranch);
  assert.match(backfillSource.slice(dryRunBranch, enrichmentCall), /continue;/,
    'dry-run exits the candidate loop before lookup/enrichment and therefore cannot mutate the database');
  assert.match(migration, /information_schema\.columns/);
  assert.match(migration, /column_type LIKE '%''provider''%'/);
  assert.match(migration, /MODIFY COLUMN genre_source ENUM/);
});
