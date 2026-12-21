const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const { signToken, verifyToken } = require('../../src/backend/middleware/auth');
const { cleanupOrphanFiles } = require('../../src/backend/services/mediaStorage');

test('Phase 10: local audio upload, rights check, range streaming, ownership, and delete', async () => {
  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omnistream-media-'));
  const prevMediaDir = process.env.MEDIA_STORAGE_DIR;
  process.env.MEDIA_STORAGE_DIR = tempDir;

  const uploads = new Map();
  let nextTrackId = 500;
  let nextSourceId = 600;
  let nextUploadId = 700;

  const mockConn = {
    execute: async (sql, params = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.startsWith('INSERT INTO Master_Tracks')) {
        return [{ insertId: nextTrackId++ }, []];
      }
      if (q.startsWith('INSERT INTO Platform_Sources')) {
        return [{ insertId: nextSourceId++ }, []];
      }
      if (q.startsWith('INSERT INTO Local_Uploads')) {
        const [owner_id, master_track_id, source_id, storage_key, original_filename, mime_type, file_size_bytes] = params;
        const upload_id = nextUploadId++;
        uploads.set(upload_id, {
          upload_id,
          owner_id,
          master_track_id,
          source_id,
          storage_key,
          original_filename,
          mime_type,
          file_size_bytes,
        });
        return [{ insertId: upload_id }, []];
      }
      if (q.startsWith('DELETE FROM Master_Tracks WHERE master_track_id = ?')) {
        for (const [id, u] of uploads.entries()) {
          if (u.master_track_id === params[0]) uploads.delete(id);
        }
        return [{ affectedRows: 1 }, []];
      }
      return [{ affectedRows: 1 }, []];
    },
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
  };

  setMockPoolWithActiveUsers(db, {
    getConnection: async () => mockConn,
    execute: async (sql, params = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('SUM(file_size_bytes) AS used_bytes')) {
        let used = 0;
        for (const u of uploads.values()) {
          if (u.owner_id === params[0]) used += u.file_size_bytes;
        }
        return [[{ used_bytes: used }], []];
      }
      if (q.includes('FROM Local_Uploads') && q.includes('WHERE upload_id = ?')) {
        const row = uploads.get(params[0]);
        return [row ? [row] : [], []];
      }
      return [[], []];
    },
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const ownerToken = signToken({ user_id: 7, username: 'ali_dev', role: 'Creator' });
  const otherToken = signToken({ user_id: 8, username: 'other', role: 'Listener' });
  const sampleBytes = Buffer.from('ID3-mock-mp3-audio-payload-bytes-0123456789');

  try {
    // 1. Reject missing rights confirmation
    const noRights = await fetch(`${baseUrl}/api/uploads`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        'Content-Type': 'audio/mpeg',
        'X-Track-Title': 'My Demo',
      },
      body: sampleBytes,
    });
    assert.equal(noRights.status, 400);

    // 2. Reject unsupported MIME type
    const badMime = await fetch(`${baseUrl}/api/uploads`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        'Content-Type': 'application/pdf',
        'X-Rights-Confirmed': 'true',
      },
      body: sampleBytes,
    });
    assert.equal(badMime.status, 415);

    // 3. Valid upload
    const upRes = await fetch(`${baseUrl}/api/uploads`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        'Content-Type': 'audio/mpeg',
        'X-Track-Title': 'My Owned Track',
        'X-Original-Filename': '../../evil-name.mp3',
        'X-Duration-Seconds': '125',
        'X-Rights-Confirmed': 'true',
      },
      body: sampleBytes,
    });
    assert.equal(upRes.status, 201);
    const upBody = await upRes.json();
    assert.equal(upBody.stream_uri, `/api/uploads/${upBody.upload_id}/stream`);

    // Stored file uses safe UUID key, not user-supplied path
    const storedRecord = uploads.get(upBody.upload_id);
    assert.ok(!storedRecord.storage_key.includes('evil'));
    assert.equal(fs.existsSync(path.join(tempDir, storedRecord.storage_key)), true);

    // 4. Unauthorized user cannot stream or request a stream ticket
    const unauthStream = await fetch(`${baseUrl}${upBody.stream_uri}`, {
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    assert.equal(unauthStream.status, 403);

    const unauthTicket = await fetch(`${baseUrl}/api/uploads/${upBody.upload_id}/stream-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    assert.equal(unauthTicket.status, 403);

    // 4b. Session token in URL query (?token=) is rejected
    const queryTokenRejected = await fetch(
      `${baseUrl}${upBody.stream_uri}?token=${encodeURIComponent(ownerToken)}`
    );
    assert.equal(queryTokenRejected.status, 401);

    // 5. Owner obtains scoped stream ticket and streams with HTTP Range
    const ticketRes = await fetch(`${baseUrl}/api/uploads/${upBody.upload_id}/stream-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(ticketRes.status, 200);
    const { ticket } = await ticketRes.json();
    assert.equal(verifyToken(ticket).auth_version, 0);

    const rangeRes = await fetch(`${baseUrl}${upBody.stream_uri}?ticket=${encodeURIComponent(ticket)}`, {
      headers: { Range: 'bytes=0-9' },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-9/${sampleBytes.length}`);
    const chunk = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(chunk.toString('utf8'), 'ID3-mock-m');

    // 6. Unauthorized user cannot delete
    const unauthDel = await fetch(`${baseUrl}/api/uploads/${upBody.upload_id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    assert.equal(unauthDel.status, 403);

    // 7. Owner deletes upload & file is removed from disk
    const delRes = await fetch(`${baseUrl}/api/uploads/${upBody.upload_id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(delRes.status, 200);
    assert.equal(fs.existsSync(path.join(tempDir, storedRecord.storage_key)), false);

    // 8. Orphan cleanup removes unreferenced files
    await fs.promises.writeFile(path.join(tempDir, 'orphan.mp3'), 'orphan');
    const removed = await cleanupOrphanFiles(new Set());
    assert.equal(removed, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevMediaDir === undefined) delete process.env.MEDIA_STORAGE_DIR;
    else process.env.MEDIA_STORAGE_DIR = prevMediaDir;
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
});

test('Phase 10: S3-compatible STORAGE_BACKEND=s3 writes, stats, streams Range, and deletes via SigV4', async () => {
  const {
    writeMediaFile,
    statMediaFile,
    openMediaReadStream,
    deleteMediaFile,
  } = require('../../src/backend/services/mediaStorage');

  const prev = {
    backend: process.env.STORAGE_BACKEND,
    bucket: process.env.S3_BUCKET,
    region: process.env.S3_REGION,
    endpoint: process.env.S3_ENDPOINT,
    key: process.env.S3_ACCESS_KEY_ID,
    secret: process.env.S3_SECRET_ACCESS_KEY,
  };
  process.env.STORAGE_BACKEND = 's3';
  process.env.S3_BUCKET = 'omni-media';
  process.env.S3_REGION = 'us-east-1';
  process.env.S3_ENDPOINT = 'https://s3.us-east-1.amazonaws.com';
  process.env.S3_ACCESS_KEY_ID = 'AKIA_TEST';
  process.env.S3_SECRET_ACCESS_KEY = 'SECRET_TEST';

  const s3Objects = new Map();
  const originalFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const key = String(url).split('/').pop();
    const method = (opts.method || 'GET').toUpperCase();
    assert.ok(String(opts.headers?.Authorization || '').startsWith('AWS4-HMAC-SHA256'));

    if (method === 'PUT') {
      s3Objects.set(key, Buffer.from(opts.body));
      return new Response('', { status: 200 });
    }
    if (method === 'HEAD') {
      const buf = s3Objects.get(key);
      if (!buf) return new Response('', { status: 404 });
      return new Response('', { status: 200, headers: { 'content-length': String(buf.length) } });
    }
    if (method === 'GET') {
      const buf = s3Objects.get(key);
      if (!buf) return new Response('', { status: 404 });
      const range = opts.headers?.range;
      const slice = range ? buf.subarray(0, 5) : buf;
      return new Response(slice, { status: range ? 206 : 200 });
    }
    if (method === 'DELETE') {
      s3Objects.delete(key);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected S3 method: ${method}`);
  };

  try {
    const payload = Buffer.from('S3-AUDIO-BYTES');
    const stored = await writeMediaFile(payload, 'audio/mpeg');
    const stat = await statMediaFile(stored.storageKey);
    assert.equal(stat.size, payload.length);

    const stream = await openMediaReadStream(stored.storageKey, { start: 0, end: 4 });
    const chunks = [];
    for await (const ch of stream) chunks.push(ch);
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'S3-AU');

    const deleted = await deleteMediaFile(stored.storageKey);
    assert.equal(deleted, true);
    assert.equal(s3Objects.size, 0);
  } finally {
    global.fetch = originalFetch;
    Object.entries(prev).forEach(([k, v]) => {
      const map = {
        backend: 'STORAGE_BACKEND',
        bucket: 'S3_BUCKET',
        region: 'S3_REGION',
        endpoint: 'S3_ENDPOINT',
        key: 'S3_ACCESS_KEY_ID',
        secret: 'S3_SECRET_ACCESS_KEY',
      };
      if (v === undefined) delete process.env[map[k]];
      else process.env[map[k]] = v;
    });
  }
});
