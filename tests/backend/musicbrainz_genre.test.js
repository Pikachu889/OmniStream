const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const {
  enrichTrackGenre,
  lookupMusicBrainzGenre,
} = require('../../src/backend/services/musicBrainzService');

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
