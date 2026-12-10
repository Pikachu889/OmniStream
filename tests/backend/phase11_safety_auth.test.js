const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const {
  withTokenRefreshLock,
  withRetryBackoff,
} = require('../../src/backend/services/operationalSafety');
const { ProviderError } = require('../../src/backend/providers');

test('Phase 11: withTokenRefreshLock deduplicates concurrent refreshes and withRetryBackoff recovers', async () => {
  let refreshCount = 0;
  const results = await Promise.all([
    withTokenRefreshLock('1:Spotify', async () => {
      refreshCount += 1;
      await new Promise((r) => setTimeout(r, 20));
      return 'tok_A';
    }),
    withTokenRefreshLock('1:Spotify', async () => {
      refreshCount += 1;
      return 'tok_B';
    }),
  ]);
  assert.equal(refreshCount, 1);
  assert.deepEqual(results, ['tok_A', 'tok_A']);

  let attempts = 0;
  const recovered = await withRetryBackoff(
    async () => {
      attempts += 1;
      if (attempts < 2) {
        throw new ProviderError(502, 'Spotify', 'UPSTREAM_ERROR', 'Transient 502');
      }
      return 'ok';
    },
    { maxRetries: 2, baseDelayMs: 10 }
  );
  assert.equal(recovered, 'ok');
  assert.equal(attempts, 2);
});

test('Phase 11: private playlist isolation, source ownership, and idempotent import replay', async () => {
  db.setPool({
    execute: async (sql, params = []) => {
      const q = sql.replace(/\s+/g, ' ').trim();
      if (q.includes('SELECT playlist_id, owner_id, title, description, playlist_type')) {
        return [
          [
            {
              playlist_id: 3,
              owner_id: 1,
              title: 'Private Mix',
              playlist_type: 'Blend',
              is_public: 0,
            },
          ],
          [],
        ];
      }
      if (q.includes('FROM Playlist_Collaborators')) {
        return params[1] === 2 ? [[{ permission_level: 'Editor' }], []] : [[], []];
      }
      if (q.includes('FROM Playlist_Tracks pt') && q.includes('WHERE pt.playlist_id = ?')) {
        return [[{ order_index: 1, master_track_id: 1, title: 'Track 1', duration_seconds: 200 }], []];
      }
      if (q.includes('FROM Local_Uploads WHERE master_track_id')) {
        return [[], []];
      }
      if (q.includes('FROM Import_Jobs WHERE idempotency_key = ?')) {
        return [
          [
            {
              job_id: 99,
              checkpoint_cursor: '25',
              tracks_processed: 25,
              status: 'Completed',
            },
          ],
          [],
        ];
      }
      return [[], []];
    },
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const ownerToken = signToken({ user_id: 1, username: 'ali_dev', role: 'Creator' });
  const collabToken = signToken({ user_id: 2, username: 'sara_dev', role: 'Creator' });
  const outsiderToken = signToken({ user_id: 9, username: 'outsider', role: 'Listener' });

  try {
    // 1. Private playlist denied to outsider, allowed to owner & collaborator
    const denied = await fetch(`${baseUrl}/api/playlists/3`, {
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    assert.equal(denied.status, 403);

    const ownerOk = await fetch(`${baseUrl}/api/playlists/3`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(ownerOk.status, 200);

    const collabOk = await fetch(`${baseUrl}/api/playlists/3`, {
      headers: { Authorization: `Bearer ${collabToken}` },
    });
    assert.equal(collabOk.status, 200);

    // 2. Non-owner cannot verify or mutate another user's track sources
    const verifyDenied = await fetch(`${baseUrl}/api/tracks/5/verify`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${outsiderToken}` },
    });
    assert.equal(verifyDenied.status, 403);

    // 3. Repeated import with same Idempotency-Key replays completed result without duplicating
    const replayRes = await fetch(`${baseUrl}/api/sync/Spotify/import-page`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerToken}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'job-key-123',
      },
      body: JSON.stringify({ playlist_id: 'pl_1', cursor: '0' }),
    });
    assert.equal(replayRes.status, 200);
    const replayBody = await replayRes.json();
    assert.equal(replayBody.idempotent_replay, true);
    assert.equal(replayBody.tracks_processed, 25);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
