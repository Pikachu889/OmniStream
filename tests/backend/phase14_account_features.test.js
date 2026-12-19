const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');

test('Phase 14: listening history ownership, recent stats, and account deletion confirmation', async () => {
  const statements = [];
  const connection = {
    execute: async (sql, params = []) => {
      const query = sql.replace(/\s+/g, ' ').trim();
      statements.push({ query, params });
      if (query.startsWith('SELECT 1 FROM Platform_Sources')) {
        return [params[2] === 7 && params[0] === 12 ? [{ 1: 1 }] : [], []];
      }
      if (query.startsWith('INSERT INTO Listening_History')) return [{ insertId: 55 }, []];
      if (query.startsWith('SELECT upload_id, source_id, storage_key FROM Local_Uploads')) return [[], []];
      if (query.startsWith('DELETE FROM Users')) return [{ affectedRows: 1 }, []];
      if (query.startsWith('DELETE')) return [{ affectedRows: 2 }, []];
      return [[], []];
    },
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };

  setMockPoolWithActiveUsers(db, {
    getConnection: async () => connection,
    execute: async (sql, params = []) => {
      const query = sql.replace(/\s+/g, ' ').trim();
      statements.push({ query, params });
      if (query.startsWith('SELECT 1 FROM Platform_Sources')) {
        return [params[2] === 7 && params[0] === 12 ? [{ 1: 1 }] : [], []];
      }
      if (query.startsWith('INSERT INTO Listening_History')) return [{ insertId: 55 }, []];
      if (query.includes('FROM Listening_History lh') && query.includes('GROUP BY lh.history_id')) {
        return [[{
          history_id: 55,
          master_track_id: 12,
          source_used: 'Spotify',
          duration_listened_seconds: 24,
          title: 'Verified Track',
          artists: 'Example Artist',
          played_at: new Date().toISOString(),
        }], []];
      }
      if (query.includes('COUNT(*) AS total_plays')) return [[{ total_plays: 1, total_minutes: 0 }], []];
      if (query.includes('AS top_genre')) return [[{ top_genre: 'Electronic' }], []];
      return [[], []];
    },
    query: async () => [[], []],
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const token = signToken({ user_id: 7, username: 'test_user', role: 'Listener' });
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  try {
    const denied = await fetch(`${baseUrl}/api/history`, {
      method: 'POST', headers, body: JSON.stringify({
        master_track_id: 99, source_used: 'Spotify', duration_listened_seconds: 20,
      }),
    });
    assert.equal(denied.status, 404, 'history must not be recorded for a source outside the user-owned library');

    const recorded = await fetch(`${baseUrl}/api/history`, {
      method: 'POST', headers, body: JSON.stringify({
        master_track_id: 12, source_used: 'Spotify', duration_listened_seconds: 24,
      }),
    });
    assert.equal(recorded.status, 201);
    assert.equal((await recorded.json()).history_id, 55);
    assert.ok(statements.some(({ query }) => query.startsWith('INSERT INTO Listening_History')));

    const recent = await fetch(`${baseUrl}/api/history/recent?limit=10`, { headers });
    assert.equal(recent.status, 200);
    const recentBody = await recent.json();
    assert.equal(recentBody.tracks[0].title, 'Verified Track');
    assert.equal(recentBody.stats.total_plays, 1);
    assert.equal(recentBody.stats.top_genre, 'Electronic');

    const unconfirmed = await fetch(`${baseUrl}/api/auth/me`, { method: 'DELETE', headers });
    assert.equal(unconfirmed.status, 400);
    assert.equal(statements.some(({ query }) => query.startsWith('DELETE FROM Users')), false);

    const deleted = await fetch(`${baseUrl}/api/auth/me`, {
      method: 'DELETE', headers, body: JSON.stringify({ confirm: true }),
    });
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json()).account_deleted, true);
    assert.ok(statements.some(({ query, params }) => query === 'DELETE FROM Match_Review_Queue WHERE user_id = ?' && params[0] === 7));
    assert.ok(statements.some(({ query, params }) => query === 'DELETE FROM Import_Jobs WHERE user_id = ?' && params[0] === 7));
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
