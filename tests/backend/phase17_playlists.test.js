const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

process.env.AUTH_SECRET = 'phase17-playlists-tests-only';

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');

const TRACKS = new Map([
  [10, 200],
  [20, 200],
  [30, 185],
]);

let playlists;
let collaborators;
let auditLogs;
let insertParams;
let insertSql;

function resetFixture() {
  playlists = new Map([
    [101, { playlist_id: 101, owner_id: 7, title: 'Standard Mix', playlist_type: 'Standard', is_public: true, track_count: 2, total_duration_seconds: 400, tracks: [10, 20] }],
    [102, { playlist_id: 102, owner_id: 7, title: 'Shared Blend', playlist_type: 'Blend', is_public: false, track_count: 2, total_duration_seconds: 400, tracks: [10, 20] }],
    [103, { playlist_id: 103, owner_id: 7, title: 'Viewer Standard', playlist_type: 'Standard', is_public: false, track_count: 1, total_duration_seconds: 200, tracks: [30] }],
  ]);
  collaborators = [
    { playlist_id: 102, user_id: 8, permission_level: 'Editor' },
    { playlist_id: 103, user_id: 9, permission_level: 'Viewer' },
  ];
  auditLogs = [];
  insertParams = [];
  insertSql = '';
  db.setPool({
    execute: async (sql, params = []) => runSql(sql, params),
    getConnection: async () => ({
      execute: async (sql, params = []) => runSql(sql, params),
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
    }),
  });
}

function runSql(sql, params = []) {
  const q = String(sql).replace(/\s+/g, ' ').trim();

  if (q.startsWith('SELECT user_id, role, account_status, auth_version FROM Users WHERE user_id = ? LIMIT 1')) {
    const userId = Number(params[0]);
    if (![7, 8, 9, 10].includes(userId)) return [[], []];
    return [[{ user_id: userId, role: 'Listener', account_status: 'Active', auth_version: 0 }], []];
  }
  if (q.startsWith('SELECT username FROM Users WHERE user_id = ? LIMIT 1')) {
    return [[{ username: Number(params[0]) === 7 ? 'ali_dev' : 'other_dev' }], []];
  }
  if (q.startsWith('INSERT INTO Playlists (owner_id, title, description, playlist_type, is_public)')) {
    insertParams.push([...params]);
    insertSql = q;
    const [ownerId, title, description, playlistType, isPublic] = params;
    const playlistId = 200 + playlists.size;
    playlists.set(playlistId, {
      playlist_id: playlistId,
      owner_id: Number(ownerId),
      title,
      description,
      playlist_type: playlistType,
      is_public: Boolean(isPublic),
      track_count: 0,
      total_duration_seconds: 0,
      tracks: [],
    });
    return [{ insertId: playlistId }, []];
  }
  if (q.startsWith('SELECT playlist_id, owner_id, track_count, total_duration_seconds FROM Playlists WHERE playlist_id = ? FOR UPDATE')) {
    const row = playlists.get(Number(params[0]));
    return [[row ? { ...row } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('SELECT 1 FROM Playlist_Collaborators WHERE playlist_id = ? AND user_id = ? AND permission_level = \'Editor\' LIMIT 1')) {
    const match = collaborators.some(
      (c) => c.playlist_id === Number(params[0]) && c.user_id === Number(params[1]) && c.permission_level === 'Editor'
    );
    return [[match ? { 1: 1 } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('DELETE FROM Playlist_Tracks WHERE playlist_id = ? AND master_track_id = ?')) {
    const playlist = playlists.get(Number(params[0]));
    if (!playlist) return [{ affectedRows: 0 }, []];
    const index = playlist.tracks.indexOf(Number(params[1]));
    // Simulate the DB AFTER DELETE trigger that recalculates playlist aggregates.
    if (index === -1) return [{ affectedRows: 0 }, []];
    playlist.tracks.splice(index, 1);
    playlist.track_count = playlist.tracks.length;
    playlist.total_duration_seconds = playlist.tracks.reduce((sum, id) => sum + (TRACKS.get(id) || 0), 0);
    return [{ affectedRows: 1 }, []];
  }
  if (q.startsWith('SELECT track_count, total_duration_seconds FROM Playlists WHERE playlist_id = ? LIMIT 1')) {
    const playlist = playlists.get(Number(params[0]));
    return [[playlist ? { track_count: playlist.track_count, total_duration_seconds: playlist.total_duration_seconds } : undefined].filter(Boolean), []];
  }
  if (q.startsWith('INSERT INTO Audit_Logs')) {
    auditLogs.push({ user_id: params[0], action: params[1], outcome: params[4] });
    return [{ affectedRows: 1 }, []];
  }
  throw new Error(`Unexpected database query: ${q}`);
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

function tokenFor(userId) {
  return signToken({ user_id: userId, username: 'tester', role: 'Listener', auth_version: 0 });
}

function headers(userId) {
  return { Authorization: `Bearer ${tokenFor(userId)}`, 'Content-Type': 'application/json' };
}

test('Phase 17: Standard playlist creation validates input and persists owner/default metadata', async () => {
  resetFixture();
  await withServer(async (baseUrl) => {
    const create = (body) => fetch(`${baseUrl}/api/playlists`, {
      method: 'POST',
      headers: headers(7),
      body: JSON.stringify(body),
    });

    assert.equal((await create({})).status, 400);
    assert.equal((await create({ title: '   ' })).status, 400);
    assert.equal((await create({ title: 'x'.repeat(151) })).status, 400);
    assert.equal((await create({ title: 'Valid', description: 123 })).status, 400);
    assert.equal((await create({ title: 'Valid', description: 'x'.repeat(2001) })).status, 400);
    assert.equal((await create({ title: 'Valid', is_public: 'true' })).status, 400);
    assert.equal(insertParams.length, 0);

    const res = await create({ title: '  Focus Flow  ', description: '  late night  ', is_public: false });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.playlist.playlist_type, 'Standard');
    assert.equal(body.playlist.title, 'Focus Flow');
    assert.equal(body.playlist.description, 'late night');
    assert.equal(body.playlist.is_public, false);
    assert.equal(body.playlist.owner_id, 7);
    assert.equal(body.playlist.owner_username, 'ali_dev');
    assert.equal(body.playlist.user_permission, 'Owner');
    assert.equal(body.playlist.track_count, 0);
    assert.equal(body.playlist.total_duration_seconds, 0);
    assert.ok(insertSql.includes("'Standard'"), 'created playlists must be typed Standard');
    assert.deepEqual(insertParams[0], [7, 'Focus Flow', 'late night', false]);
    assert.ok(auditLogs.some((log) => log.action === 'create_playlist' && log.outcome === 'Success'));

    const defaultPublic = await create({ title: 'Public Standard' });
    assert.equal(defaultPublic.status, 201);
    assert.equal((await defaultPublic.json()).playlist.is_public, true);
    assert.equal(insertParams[1][3], true);
  });
});

test('Phase 17: removing tracks from Standard and Blend playlists enforces permissions, counts, and idempotency', async () => {
  resetFixture();
  await withServer(async (baseUrl) => {
    const remove = (playlistId, trackId, userId) => fetch(
      `${baseUrl}/api/playlists/${playlistId}/tracks/${trackId}`,
      { method: 'DELETE', headers: headers(userId) }
    );

    assert.equal((await remove('abc', 10, 7)).status, 400);
    assert.equal((await remove(101, 'xyz', 7)).status, 400);
    assert.equal((await remove(999, 10, 7)).status, 404);

    // Outsider and Viewer cannot edit a Standard playlist.
    assert.equal((await remove(101, 10, 10)).status, 403);
    assert.equal((await remove(103, 30, 9)).status, 403);
    assert.ok(auditLogs.some((log) => log.action === 'remove_track_from_playlist' && log.outcome === 'Denied'));
    assert.deepEqual(playlists.get(101).tracks, [10, 20]);
    assert.deepEqual(playlists.get(103).tracks, [30]);

    // Owner removes one Standard track, then repeats the removal idempotently.
    const first = await remove(101, 10, 7);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), {
      playlist_id: 101,
      master_track_id: 10,
      removed: true,
      track_count: 1,
      total_duration_seconds: 200,
    });
    const repeat = await remove(101, 10, 7);
    assert.equal(repeat.status, 200);
    assert.deepEqual(await repeat.json(), {
      playlist_id: 101,
      master_track_id: 10,
      removed: false,
      track_count: 1,
      total_duration_seconds: 200,
    });

    // Blend collaborator with Editor permission can remove tracks; last removal resets aggregates to zero.
    const blendFirst = await remove(102, 10, 8);
    assert.equal(blendFirst.status, 200);
    assert.deepEqual(await blendFirst.json(), {
      playlist_id: 102,
      master_track_id: 10,
      removed: true,
      track_count: 1,
      total_duration_seconds: 200,
    });
    assert.equal((await remove(102, 20, 10)).status, 403, 'outsider cannot edit Blend playlist');
    const blendLast = await remove(102, 20, 7);
    assert.equal(blendLast.status, 200);
    assert.deepEqual(await blendLast.json(), {
      playlist_id: 102,
      master_track_id: 20,
      removed: true,
      track_count: 0,
      total_duration_seconds: 0,
    });
    const blendRepeat = await remove(102, 20, 8);
    assert.equal(blendRepeat.status, 200);
    assert.equal((await blendRepeat.json()).removed, false);
  });
});
