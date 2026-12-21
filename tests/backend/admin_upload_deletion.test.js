const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');

test('admin can remove a user upload; non-admins cannot and the action is audited', async () => {
  const mediaDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omnistream-admin-upload-'));
  const previousMediaDir = process.env.MEDIA_STORAGE_DIR;
  const previousStorageBackend = process.env.STORAGE_BACKEND;
  process.env.MEDIA_STORAGE_DIR = mediaDir;
  process.env.STORAGE_BACKEND = 'local';

  const upload = {
    upload_id: 21,
    owner_id: 7,
    master_track_id: 81,
    storage_key: 'user-uploads/track.mp3',
  };
  const auditRecords = [];
  const connection = {
    execute: async (sql, params = []) => {
      const query = String(sql).replace(/\s+/g, ' ').trim();
      if (query.startsWith('SELECT upload_id, owner_id, master_track_id, storage_key FROM Local_Uploads')) {
        return [upload && upload.upload_id === Number(params[0]) ? [{ ...upload }] : [], []];
      }
      if (query.startsWith('DELETE FROM Master_Tracks WHERE master_track_id = ?')) {
        assert.equal(params[0], upload.master_track_id);
        upload.deleted = true;
        return [{ affectedRows: 1 }, []];
      }
      if (query.startsWith('INSERT INTO Audit_Logs')) {
        auditRecords.push({ query, params });
        return [{ insertId: 1 }, []];
      }
      throw new Error(`Unexpected admin upload deletion query: ${query}`);
    },
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };
  setMockPoolWithActiveUsers(db, {
    getConnection: async () => connection,
    execute: async () => [[], []],
  });

  const audioPath = path.join(mediaDir, ...upload.storage_key.split('/'));
  await fs.promises.mkdir(path.dirname(audioPath), { recursive: true });
  await fs.promises.writeFile(audioPath, Buffer.from('mock audio'));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const adminToken = signToken({ user_id: 5, username: 'admin_sys', role: 'Admin' });
  const userToken = signToken({ user_id: 7, username: 'listener', role: 'Listener' });

  try {
    const invalid = await fetch(`${baseUrl}/api/admin/uploads/nope`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(invalid.status, 400);

    const denied = await fetch(`${baseUrl}/api/admin/uploads/21`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    assert.equal(denied.status, 403);
    assert.equal(await fs.promises.readFile(audioPath, 'utf8'), 'mock audio');

    const removed = await fetch(`${baseUrl}/api/admin/uploads/21`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), {
      deleted: true,
      upload_id: 21,
      storage_cleanup_pending: false,
    });
    assert.equal(upload.deleted, true);
    await assert.rejects(fs.promises.access(audioPath));
    assert.equal(auditRecords.length, 1);
    assert.equal(auditRecords[0].params[0], 5);
    assert.equal(auditRecords[0].params[1], 'admin_user_upload_deleted');
    assert.equal(auditRecords[0].params[2], 'Local_Uploads');
    assert.equal(auditRecords[0].params[3], '21');
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (previousMediaDir === undefined) delete process.env.MEDIA_STORAGE_DIR;
    else process.env.MEDIA_STORAGE_DIR = previousMediaDir;
    if (previousStorageBackend === undefined) delete process.env.STORAGE_BACKEND;
    else process.env.STORAGE_BACKEND = previousStorageBackend;
    await fs.promises.rm(mediaDir, { recursive: true, force: true });
  }
});
