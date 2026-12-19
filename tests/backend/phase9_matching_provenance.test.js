const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const {
  normalizeText,
  findBestCandidateMatch,
} = require('../../src/backend/services/trackMatcher');

test('Phase 9: trackMatcher normalizes titles, detects auto_match vs ambiguous, and ignores demo fixtures', () => {
  assert.equal(normalizeText('Midnight Drive (Official Audio)'), 'midnight drive');

  const candidates = [
    { master_track_id: 1, title: 'Midnight Drive', duration_seconds: 210, artists: 'Kavinsky', is_demo: 1 },
    { master_track_id: 51, title: 'Midnight Drive', duration_seconds: 210, artists: 'Kavinsky', is_demo: 0 },
  ];

  // Exact normalized title + artist + duration within 3s -> auto_match on non-demo track 51
  const exact = findBestCandidateMatch(
    { title: 'Midnight Drive (Remastered)', artists: ['Kavinsky'], duration_ms: 211000 },
    candidates
  );
  assert.equal(exact.outcome, 'auto_match');
  assert.equal(exact.master_track_id, 51);

  // Same title, different artist, slightly off duration -> ambiguous (60..89) -> review queue
  const ambiguous = findBestCandidateMatch(
    { title: 'Midnight Drive', artists: ['Cover Band'], duration_ms: 215000 },
    candidates
  );
  assert.equal(ambiguous.outcome, 'ambiguous');
  assert.equal(ambiguous.master_track_id, 51);
});

test('Phase 9: POST /api/catalog/save records Source_Provenance and deduplicates', async () => {
  const provenanceRows = [];
  const savedTracks = [];
  const artistLinks = [];
  let insertedTrackParams = null;
  let nextArtistId = 500;
  let nextTrackId = 300;
  let nextSourceId = 400;

  const mockConn = {
    execute: async (sql, params = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('SELECT master_track_id FROM Platform_Sources')) {
        return [[], []];
      }
      if (q.includes('SELECT master_track_id FROM Master_Tracks WHERE isrc_code')) {
        return [[], []];
      }
      if (q.includes("SELECT genre_id FROM Genres WHERE genre_name = 'Unclassified'")) {
        return [[{ genre_id: 9 }], []];
      }
      if (q.includes('SELECT artist_id FROM Artists')) {
        return [[], []];
      }
      if (q.includes('WHERE mt.status = \'Active\' AND mt.is_demo = FALSE')) {
        return [[], []];
      }
      if (q.startsWith('INSERT INTO Master_Tracks')) {
        insertedTrackParams = params;
        return [{ insertId: nextTrackId++ }, []];
      }
      if (q.startsWith('INSERT INTO Artists')) {
        return [{ insertId: nextArtistId++ }, []];
      }
      if (q.startsWith('INSERT IGNORE INTO Track_Artists')) {
        artistLinks.push(params);
        return [{ affectedRows: 1 }, []];
      }
      if (q.startsWith('INSERT INTO Platform_Sources')) {
        return [{ insertId: nextSourceId++ }, []];
      }
      if (q.startsWith('INSERT INTO Source_Provenance')) {
        provenanceRows.push(params);
        return [{ insertId: provenanceRows.length }, []];
      }
      if (q.startsWith('INSERT IGNORE INTO User_Saved_Tracks')) {
        savedTracks.push(params);
        return [{ affectedRows: 1 }, []];
      }
      return [[], []];
    },
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };

  setMockPoolWithActiveUsers(db, { getConnection: async () => mockConn });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const token = signToken({ user_id: 7, username: 'ali_dev', role: 'Creator' });

  try {
    const res = await fetch(`${baseUrl}/api/catalog/save`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'Spotify',
        external_id: '4uLU6hMCjMI75M1A2tKUQC',
        title: 'Never Gonna Give You Up',
        artists: ['Rick Astley'],
        duration_ms: 213573,
        isrc: 'GBARL9300135',
        artwork_url: 'https://i.scdn.co/image/rick-astley.jpg',
        canonical_url: 'https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC',
        playable: true,
      }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.saved, true);
    assert.equal(body.master_track_id, 300);
    assert.equal(provenanceRows.length, 1);
    assert.equal(provenanceRows[0][2], 'Spotify');
    assert.equal(savedTracks.length, 1);
    assert.equal(insertedTrackParams[0], 9);
    assert.equal(insertedTrackParams[4], 'https://i.scdn.co/image/rick-astley.jpg');
    assert.deepEqual(artistLinks, [[300, 500, 'Primary']]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
