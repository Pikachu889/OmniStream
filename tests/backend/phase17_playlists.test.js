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

function assertPrivacySafeBlendMembers(members, expected) {
  assert.ok(Array.isArray(members), 'blend_members must be an array');
  assert.ok(members.length <= 8, 'blend_members must be bounded to MAX_BLEND_MEMBERS (8)');
  const forbiddenKeys = [
    'avatar_url',
    'avatar_storage_key',
    'email',
    'password_hash',
    'role',
    'account_status',
    'auth_version',
    'playlist_id',
    'permission_level',
    'joined_at',
  ];
  for (const member of members) {
    assert.deepEqual(
      Object.keys(member).sort(),
      ['user_id', 'username'],
      'blend_members entries must contain strictly user_id and username'
    );
    for (const key of forbiddenKeys) {
      assert.equal(Object.prototype.hasOwnProperty.call(member, key), false);
    }
  }
  assert.deepEqual(members, expected);
}

test('Phase 17: GET /api/playlists attaches bounded, privacy-safe blend_members on Blend rows via one bulk query', async () => {
  const users = new Map([
    [7, { user_id: 7, username: 'ali_dev', email: 'ali@omni.test', password_hash: 'hash7', role: 'Creator', account_status: 'Active', auth_version: 0, avatar_url: 'https://cdn.example/7.png', avatar_storage_key: 'avatars/7.png' }],
    [8, { user_id: 8, username: 'sara_dev', email: 'sara@omni.test', password_hash: 'hash8', role: 'Listener', account_status: 'Active', auth_version: 0, avatar_url: 'https://cdn.example/8.png', avatar_storage_key: 'avatars/8.png' }],
    [9, { user_id: 9, username: 'zara_dev', email: 'zara@omni.test', password_hash: 'hash9', role: 'Listener', account_status: 'Active', auth_version: 0, avatar_url: 'https://cdn.example/9.png', avatar_storage_key: 'avatars/9.png' }],
    [10, { user_id: 10, username: 'outsider', email: 'out@omni.test', password_hash: 'hash10', role: 'Listener', account_status: 'Active', auth_version: 0, avatar_url: 'https://cdn.example/10.png', avatar_storage_key: 'avatars/10.png' }],
  ]);
  for (let id = 11; id <= 19; id += 1) {
    users.set(id, {
      user_id: id,
      username: `collab_${id}`,
      email: `collab_${id}@omni.test`,
      password_hash: `hash${id}`,
      role: 'Listener',
      account_status: 'Active',
      auth_version: 0,
      avatar_url: `https://cdn.example/${id}.png`,
      avatar_storage_key: `avatars/${id}.png`,
    });
  }

  const listPlaylists = [
    { playlist_id: 101, owner_id: 7, owner_username: 'ali_dev', title: 'Public Standard', description: null, playlist_type: 'Standard', is_public: 1, track_count: 2, total_duration_seconds: 400, last_exported_at: null, cover_art_url: null },
    { playlist_id: 102, owner_id: 7, owner_username: 'ali_dev', title: 'Public Imported', description: null, playlist_type: 'Imported', is_public: 1, track_count: 1, total_duration_seconds: 180, last_exported_at: null, cover_art_url: null },
    { playlist_id: 103, owner_id: 7, owner_username: '  ali_dev  ', title: 'Big Shared Blend', description: null, playlist_type: 'Blend', is_public: 0, track_count: 3, total_duration_seconds: 600, last_exported_at: null, cover_art_url: null },
    { playlist_id: 104, owner_id: 8, owner_username: 'sara_dev', title: 'Second Shared Blend', description: null, playlist_type: 'Blend', is_public: 0, track_count: 2, total_duration_seconds: 350, last_exported_at: null, cover_art_url: null },
    { playlist_id: 105, owner_id: 9, owner_username: 'zara_dev', title: 'Unauthorized Private Blend', description: null, playlist_type: 'Blend', is_public: 0, track_count: 2, total_duration_seconds: 320, last_exported_at: null, cover_art_url: null },
  ];

  const listCollabs = [
    // Blend 103: collaborator 8, duplicate owner 7, plus 9 more collaborators (11..19) -> must deduplicate & cap at 8
    { playlist_id: 103, user_id: 8, permission_level: 'Editor', joined_at: '2026-01-01T00:01:00Z' },
    { playlist_id: 103, user_id: 7, permission_level: 'Editor', joined_at: '2026-01-01T00:02:00Z' },
    ...Array.from({ length: 9 }, (_, i) => ({
      playlist_id: 103,
      user_id: 11 + i,
      permission_level: 'Viewer',
      joined_at: `2026-01-01T00:${String(3 + i).padStart(2, '0')}:00Z`,
    })),
    // Blend 104: owned by 8, collaborator 7
    { playlist_id: 104, user_id: 7, permission_level: 'Editor', joined_at: '2026-01-02T00:00:00Z' },
    // Blend 105: private to 9 & 19 (unauthorized for 7, 8, 10, anonymous)
    { playlist_id: 105, user_id: 19, permission_level: 'Editor', joined_at: '2026-01-03T00:00:00Z' },
  ];

  let bulkMemberQueries = [];
  db.setPool({
    execute: async (sql, params = []) => {
      const q = String(sql).replace(/\s+/g, ' ').trim();
      if (q.startsWith('SELECT user_id, role, account_status, auth_version FROM Users WHERE user_id = ? LIMIT 1')) {
        const u = users.get(Number(params[0]));
        return [[u ? { user_id: u.user_id, role: u.role, account_status: u.account_status, auth_version: u.auth_version } : undefined].filter(Boolean), []];
      }
      if (q.includes('FROM Playlists p') && q.includes('WHERE p.is_public = TRUE OR p.owner_id = ? OR pc.user_id IS NOT NULL')) {
        const reqUserId = Number(params[0]);
        const visible = listPlaylists
          .filter((p) => {
            if (p.is_public) return true;
            if (reqUserId && p.owner_id === reqUserId) return true;
            return reqUserId > 0 && listCollabs.some((c) => c.playlist_id === p.playlist_id && c.user_id === reqUserId);
          })
          .map((p) => {
            const collab = listCollabs.find((c) => c.playlist_id === p.playlist_id && c.user_id === reqUserId);
            return {
              ...p,
              user_permission: p.owner_id === reqUserId ? 'Owner' : collab?.permission_level === 'Editor' ? 'Editor' : 'Viewer',
            };
          });
        return [visible, []];
      }
      if (q.includes('FROM Playlist_Collaborators pc') && q.includes('WHERE pc.playlist_id IN (')) {
        bulkMemberQueries.push({ sql: q, params: [...params] });
        const idSet = new Set(params.map(Number));
        const rows = listCollabs
          .filter((c) => idSet.has(c.playlist_id))
          .sort((a, b) => a.playlist_id - b.playlist_id || a.joined_at.localeCompare(b.joined_at) || a.user_id - b.user_id)
          .map((c) => {
            const u = users.get(c.user_id);
            // Intentionally include extra sensitive columns in mock rows to verify DTO stripping
            return {
              playlist_id: c.playlist_id,
              user_id: u.user_id,
              username: u.username,
              avatar_url: u.avatar_url,
              avatar_storage_key: u.avatar_storage_key,
              email: u.email,
              password_hash: u.password_hash,
              role: u.role,
              account_status: u.account_status,
              auth_version: u.auth_version,
            };
          });
        // Include malformed rows to prove strict normalization ignores them cleanly
        rows.push({ playlist_id: 103, permission_level: 'Editor' });
        rows.push({ playlist_id: 103, user_id: -5, username: 'invalid_id' });
        rows.push({ playlist_id: 103, user_id: 99, username: '   ' });
        return [rows, []];
      }
      throw new Error(`Unexpected database query in list test: ${q}`);
    },
  });

  const expected103 = [
    { user_id: 7, username: 'ali_dev' },
    { user_id: 8, username: 'sara_dev' },
    { user_id: 11, username: 'collab_11' },
    { user_id: 12, username: 'collab_12' },
    { user_id: 13, username: 'collab_13' },
    { user_id: 14, username: 'collab_14' },
    { user_id: 15, username: 'collab_15' },
    { user_id: 16, username: 'collab_16' },
  ];
  const expected104 = [
    { user_id: 8, username: 'sara_dev' },
    { user_id: 7, username: 'ali_dev' },
  ];

  await withServer(async (baseUrl) => {
    // 1. Authorized owner (user 7) sees 2 Blends -> exactly ONE bulk query scoped strictly to [103, 104]
    bulkMemberQueries = [];
    const ownerRes = await fetch(`${baseUrl}/api/playlists`, { headers: headers(7) });
    assert.equal(ownerRes.status, 200);
    const ownerBody = await ownerRes.json();
    assert.deepEqual(ownerBody.playlists.map((p) => p.playlist_id), [101, 102, 103, 104]);
    assert.equal(bulkMemberQueries.length, 1, 'multiple Blends must use a single bulk collaborator lookup (no N+1)');
    assert.deepEqual(bulkMemberQueries[0].params, [103, 104], 'bulk query must only include authorized Blend IDs');

    const stdRow = ownerBody.playlists.find((p) => p.playlist_id === 101);
    const impRow = ownerBody.playlists.find((p) => p.playlist_id === 102);
    const blend103 = ownerBody.playlists.find((p) => p.playlist_id === 103);
    const blend104 = ownerBody.playlists.find((p) => p.playlist_id === 104);
    assert.equal(Object.prototype.hasOwnProperty.call(stdRow, 'blend_members'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(impRow, 'blend_members'), false);
    assertPrivacySafeBlendMembers(blend103.blend_members, expected103);
    assertPrivacySafeBlendMembers(blend104.blend_members, expected104);

    // 2. Authorized collaborator (user 8) receives identical privacy-safe blend_members and never leaks 105
    bulkMemberQueries = [];
    const collabRes = await fetch(`${baseUrl}/api/playlists`, { headers: headers(8) });
    assert.equal(collabRes.status, 200);
    const collabBody = await collabRes.json();
    assert.deepEqual(collabBody.playlists.map((p) => p.playlist_id), [101, 102, 103, 104]);
    assert.equal(bulkMemberQueries.length, 1);
    assert.deepEqual(bulkMemberQueries[0].params, [103, 104]);
    assertPrivacySafeBlendMembers(collabBody.playlists.find((p) => p.playlist_id === 103).blend_members, expected103);
    assertPrivacySafeBlendMembers(collabBody.playlists.find((p) => p.playlist_id === 104).blend_members, expected104);

    // 3. Anonymous caller sees only public non-Blends and triggers ZERO extra member queries
    bulkMemberQueries = [];
    const anonRes = await fetch(`${baseUrl}/api/playlists`);
    assert.equal(anonRes.status, 200);
    const anonBody = await anonRes.json();
    assert.deepEqual(anonBody.playlists.map((p) => p.playlist_id), [101, 102]);
    assert.equal(bulkMemberQueries.length, 0, 'zero Blends visible must trigger zero extra member queries');
    for (const p of anonBody.playlists) {
      assert.equal(Object.prototype.hasOwnProperty.call(p, 'blend_members'), false);
    }

    // 4. Outsider (user 10) sees no private Blends and triggers ZERO extra member queries
    bulkMemberQueries = [];
    const outsiderRes = await fetch(`${baseUrl}/api/playlists`, { headers: headers(10) });
    assert.equal(outsiderRes.status, 200);
    const outsiderBody = await outsiderRes.json();
    assert.deepEqual(outsiderBody.playlists.map((p) => p.playlist_id), [101, 102]);
    assert.equal(bulkMemberQueries.length, 0);
  });
});

test('Phase 17: GET /api/playlists/:id checks ACL before blend_members lookup and preserves error/non-Blend DTOs', async () => {
  const users = new Map([
    [7, { user_id: 7, username: 'ali_dev', email: 'ali@omni.test', password_hash: 'h7', role: 'Creator', account_status: 'Active', auth_version: 0, avatar_url: 'https://cdn.example/7.png', avatar_storage_key: 'avatars/7.png' }],
    [8, { user_id: 8, username: 'sara_dev', email: 'sara@omni.test', password_hash: 'h8', role: 'Listener', account_status: 'Active', auth_version: 0, avatar_url: 'https://cdn.example/8.png', avatar_storage_key: 'avatars/8.png' }],
    [10, { user_id: 10, username: 'outsider', email: 'out@omni.test', password_hash: 'h10', role: 'Listener', account_status: 'Active', auth_version: 0, avatar_url: 'https://cdn.example/10.png', avatar_storage_key: 'avatars/10.png' }],
  ]);
  for (let id = 11; id <= 19; id += 1) {
    users.set(id, {
      user_id: id,
      username: `collab_${id}`,
      email: `collab_${id}@omni.test`,
      password_hash: `h${id}`,
      role: 'Listener',
      account_status: 'Active',
      auth_version: 0,
      avatar_url: `https://cdn.example/${id}.png`,
      avatar_storage_key: `avatars/${id}.png`,
    });
  }

  const detailPlaylists = new Map([
    [101, { playlist_id: 101, owner_id: 7, title: 'Public Standard', description: null, playlist_type: 'Standard', is_public: 1, track_count: 1, total_duration_seconds: 200, last_exported_at: null }],
    [102, { playlist_id: 102, owner_id: 7, title: 'Public Imported', description: null, playlist_type: 'Imported', is_public: 1, track_count: 1, total_duration_seconds: 200, last_exported_at: null }],
    [103, { playlist_id: 103, owner_id: 7, title: 'Private Blend', description: null, playlist_type: 'Blend', is_public: 0, track_count: 1, total_duration_seconds: 200, last_exported_at: null }],
  ]);

  const blend103Collabs = [
    { user_id: 8, permission_level: 'Editor', joined_at: '2026-01-01T00:01:00Z' },
    { user_id: 7, permission_level: 'Editor', joined_at: '2026-01-01T00:02:00Z' },
    ...Array.from({ length: 9 }, (_, i) => ({
      user_id: 11 + i,
      permission_level: 'Viewer',
      joined_at: `2026-01-01T00:${String(3 + i).padStart(2, '0')}:00Z`,
    })),
  ];

  let memberQueries = [];
  let trackQueries = [];
  let deniedAudits = [];

  db.setPool({
    execute: async (sql, params = []) => {
      const q = String(sql).replace(/\s+/g, ' ').trim();
      if (q.startsWith('SELECT user_id, role, account_status, auth_version FROM Users WHERE user_id = ? LIMIT 1')) {
        const u = users.get(Number(params[0]));
        return [[u ? { user_id: u.user_id, role: u.role, account_status: u.account_status, auth_version: u.auth_version } : undefined].filter(Boolean), []];
      }
      if (q.startsWith('SELECT playlist_id, owner_id, title, description, playlist_type, is_public, track_count, total_duration_seconds, last_exported_at FROM Playlists WHERE playlist_id = ? LIMIT 1')) {
        const p = detailPlaylists.get(Number(params[0]));
        return [[p ? { ...p } : undefined].filter(Boolean), []];
      }
      if (q.startsWith('SELECT permission_level FROM Playlist_Collaborators WHERE playlist_id = ? AND user_id = ? LIMIT 1')) {
        if (Number(params[0]) !== 103) return [[], []];
        const match = blend103Collabs.find((c) => c.user_id === Number(params[1]));
        return [[match ? { permission_level: match.permission_level } : undefined].filter(Boolean), []];
      }
      if (q.startsWith('SELECT member.user_id, member.username FROM (')) {
        memberQueries.push({ sql: q, params: [...params] });
        const owner = users.get(Number(params[0]));
        const ordered = [
          {
            user_id: owner.user_id,
            username: ` ${owner.username} `,
            avatar_url: owner.avatar_url,
            avatar_storage_key: owner.avatar_storage_key,
            email: owner.email,
            password_hash: owner.password_hash,
            role: owner.role,
            account_status: owner.account_status,
            auth_version: owner.auth_version,
          },
          // Malformed mock rows must be safely ignored without throwing
          { permission_level: 'Editor' },
          { user_id: 0, username: 'zero_user' },
          { user_id: 99, username: '   ' },
          ...blend103Collabs.map((c) => {
            const u = users.get(c.user_id);
            return {
              user_id: u.user_id,
              username: u.username,
              avatar_url: u.avatar_url,
              email: u.email,
              password_hash: u.password_hash,
              role: u.role,
            };
          }),
        ];
        return [ordered.slice(0, 16), []];
      }
      if (q.includes('FROM Playlist_Tracks pt') && q.includes('WHERE pt.playlist_id = ?')) {
        trackQueries.push({ sql: q, params: [...params] });
        return [[{
          order_index: 1,
          master_track_id: 10,
          title: 'Track 10',
          duration_seconds: 200,
          genre_name: 'Synthwave',
          album_title: 'Album A',
          cover_art_url: 'https://img.example/a.jpg',
          artist_image_url: null,
          primary_artist_name: 'Artist A',
          artists: 'Artist A',
        }], []];
      }
      if (q.startsWith('INSERT INTO Audit_Logs')) {
        deniedAudits.push({ user_id: params[0], action: params[1], resource_id: params[3], outcome: params[4] });
        return [{ affectedRows: 1 }, []];
      }
      throw new Error(`Unexpected database query in detail test: ${q}`);
    },
  });

  const expected103 = [
    { user_id: 7, username: 'ali_dev' },
    { user_id: 8, username: 'sara_dev' },
    { user_id: 11, username: 'collab_11' },
    { user_id: 12, username: 'collab_12' },
    { user_id: 13, username: 'collab_13' },
    { user_id: 14, username: 'collab_14' },
    { user_id: 15, username: 'collab_15' },
    { user_id: 16, username: 'collab_16' },
  ];

  await withServer(async (baseUrl) => {
    // 1. Existing 400 and 404 paths preserved without member/track queries
    memberQueries = [];
    trackQueries = [];
    assert.equal((await fetch(`${baseUrl}/api/playlists/abc`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/playlists/0`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/playlists/999`)).status, 404);
    assert.equal(memberQueries.length, 0);
    assert.equal(trackQueries.length, 0);

    // 2. Anonymous requesting private Blend gets 403 before member/track queries + denied audit log
    memberQueries = [];
    trackQueries = [];
    deniedAudits = [];
    const anonDenied = await fetch(`${baseUrl}/api/playlists/103`);
    assert.equal(anonDenied.status, 403);
    assert.equal(memberQueries.length, 0, 'ACL denial must execute zero member-lookup queries');
    assert.equal(trackQueries.length, 0, 'ACL denial must execute zero track queries');
    assert.ok(deniedAudits.some((log) => log.user_id === null && log.action === 'read_private_playlist' && log.resource_id === '103' && log.outcome === 'Denied'));

    // 3. Outsider requesting private Blend gets 403 before member/track queries + denied audit log
    memberQueries = [];
    trackQueries = [];
    deniedAudits = [];
    const outsiderDenied = await fetch(`${baseUrl}/api/playlists/103`, { headers: headers(10) });
    assert.equal(outsiderDenied.status, 403);
    assert.equal(memberQueries.length, 0, 'outsider 403 must execute zero member-lookup queries');
    assert.equal(trackQueries.length, 0, 'outsider 403 must execute zero track queries');
    assert.ok(deniedAudits.some((log) => log.user_id === 10 && log.action === 'read_private_playlist' && log.resource_id === '103' && log.outcome === 'Denied'));

    // 4. Owner gets 200 with exact privacy-safe blend_members (owner first, deduplicated, <= 8)
    memberQueries = [];
    trackQueries = [];
    const ownerRes = await fetch(`${baseUrl}/api/playlists/103`, { headers: headers(7) });
    assert.equal(ownerRes.status, 200);
    const ownerBody = await ownerRes.json();
    assert.equal(ownerBody.user_permission, 'Owner');
    assert.equal(memberQueries.length, 1);
    assert.deepEqual(memberQueries[0].params, [7, 103]);
    assert.equal(trackQueries.length, 1);
    assertPrivacySafeBlendMembers(ownerBody.blend_members, expected103);

    // 5. Collaborator gets 200 with exact privacy-safe blend_members
    memberQueries = [];
    trackQueries = [];
    const collabRes = await fetch(`${baseUrl}/api/playlists/103`, { headers: headers(8) });
    assert.equal(collabRes.status, 200);
    const collabBody = await collabRes.json();
    assert.equal(collabBody.user_permission, 'Editor');
    assert.equal(memberQueries.length, 1);
    assertPrivacySafeBlendMembers(collabBody.blend_members, expected103);

    // 6. Standard and Imported playlists omit blend_members and run zero member queries
    for (const nonBlendId of [101, 102]) {
      memberQueries = [];
      trackQueries = [];
      const res = await fetch(`${baseUrl}/api/playlists/${nonBlendId}`, { headers: headers(7) });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(Object.prototype.hasOwnProperty.call(body, 'blend_members'), false);
      assert.equal(memberQueries.length, 0, 'non-Blend detail must run zero member queries');
      assert.equal(trackQueries.length, 1);
    }
  });
});

test('Phase 17: POST /api/playlists/blend returns privacy-safe blend_members with zero extra SQL queries', async () => {
  const executedQueries = [];
  const handleQuery = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    executedQueries.push(q);
    if (q.startsWith('SELECT user_id, role, account_status, auth_version FROM Users WHERE user_id = ? LIMIT 1')) {
      return [[{ user_id: Number(params[0]), role: 'Listener', account_status: 'Active', auth_version: 0 }], []];
    }
    if (q.includes('WHERE user_id IN (?, ?) AND account_status')) {
      return [[
        { user_id: params[0], username: 'ali_dev', avatar_url: 'https://cdn.example/7.png', email: 'ali@omni.test' },
        { user_id: params[1], username: 'sara_dev', avatar_url: 'https://cdn.example/8.png', email: 'sara@omni.test' },
      ], []];
    }
    if (q.includes('FROM Listening_History') && q.includes('UNION ALL')) {
      return [[
        { user_id: 7, trackId: 10, weight: 2 },
        { user_id: 8, trackId: 10, weight: 3 },
      ], []];
    }
    if (q.includes('mt.master_track_id AS trackId, mt.genre_id AS genreId')) {
      return [[{ trackId: 10, genreId: 1 }], []];
    }
    if (q.startsWith('INSERT INTO Playlists')) {
      return [{ insertId: 501 }, []];
    }
    if (q.startsWith('INSERT INTO Playlist_Collaborators') || q.startsWith('INSERT INTO Playlist_Tracks')) {
      return [{ affectedRows: 1 }, []];
    }
    if (q.includes('FROM Playlist_Tracks pt') && q.includes('WHERE pt.playlist_id = ?')) {
      return [[{ order_index: 1, master_track_id: 10, title: 'Track 10', duration_seconds: 200 }], []];
    }
    return [[], []];
  };

  db.setPool({
    execute: handleQuery,
    query: handleQuery,
    getConnection: async () => ({
      execute: handleQuery,
      query: handleQuery,
      beginTransaction: async () => {},
      commit: async () => {},
      rollback: async () => {},
      release: () => {},
    }),
  });

  await withServer(async (baseUrl) => {
    const res = await fetch(`${baseUrl}/api/playlists/blend`, {
      method: 'POST',
      headers: headers(7),
      body: JSON.stringify({ userIds: [7, 8], limit: 5 }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.playlist_id, 501);
    assert.equal(body.playlist_type, 'Blend');
    assertPrivacySafeBlendMembers(body.blend_members, [
      { user_id: 7, username: 'ali_dev' },
      { user_id: 8, username: 'sara_dev' },
    ]);
    assert.equal(
      executedQueries.some(
        (q) =>
          q.includes('SELECT member.user_id, member.username') ||
          q.includes('SELECT pc.playlist_id, u.user_id, u.username')
      ),
      false,
      'POST /api/playlists/blend must not run extra blend-member SELECT queries'
    );
  });
});
