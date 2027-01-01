const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

process.env.AUTH_SECRET = 'phase22-tests-only-secret';
process.env.SPOTIFY_CLIENT_ID = 'phase22_sp_id';
process.env.SPOTIFY_CLIENT_SECRET = 'phase22_sp_secret';
process.env.SPOTIFY_REDIRECT_URI = 'http://localhost:3001/api/auth/Spotify/callback';

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const {
  resetDsaRegistry,
  invalidateTrackStreamCache,
  playbackSourcesCache,
  streamCache,
} = require('../../src/backend/services/dsaRegistry');
const { ADAPTERS } = require('../../src/backend/providers');
const evidenceSvc = require('../../src/backend/services/milestoneEvidenceService');
const milestones = require('../../src/backend/services/milestoneService');
const { encryptToken } = require('../../src/backend/services/tokenCrypto');
const { resetChartsCache } = require('../../src/backend/services/chartService');
const { resetTrackInformationCaches } = require('../../src/backend/services/trackInformationService');
const { resetLyricsServiceState } = require('../../src/backend/services/lyricsService');

const root = path.resolve(__dirname, '../..');
const USER_A = 7;
const USER_B = 8;
const OCC_1 = '11111111-2222-4333-8444-555555555551';
const OCC_2 = '11111111-2222-4333-8444-555555555552';
const OCC_3 = '11111111-2222-4333-8444-555555555553';
const SP_ID = 'AbCdEfGhIjKlMnOpQrStUv';
const YT_ID = 'dQw4w9WgXcQ';

function normalizeSql(sql) {
  return String(sql).replace(/\s+/g, ' ').trim();
}

function authHeader(userId = USER_A) {
  return {
    Authorization: `Bearer ${signToken({ user_id: userId, role: 'Listener', auth_version: 0 })}`,
  };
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

function withAdapterMocks(patches, fn) {
  const saved = [];
  for (const [provider, methods] of Object.entries(patches)) {
    const adapter = ADAPTERS[provider];
    const backup = {};
    for (const [key, val] of Object.entries(methods)) {
      backup[key] = adapter[key];
      adapter[key] = val;
    }
    saved.push([adapter, backup]);
  }
  return Promise.resolve().then(fn).finally(() => {
    for (const [adapter, backup] of saved) {
      for (const [key, val] of Object.entries(backup)) {
        adapter[key] = val;
      }
    }
  });
}

function createEvidenceStore({ initialNowIso = '2026-06-15T23:30:00.000000Z', tracks = new Map(), sources = new Map() } = {}) {
  let nowIso = initialNowIso;
  const leases = new Map(); // user_id -> row
  const evidences = new Map(); // `${user_id}:${occurrence_id}` -> row
  const sqlLog = [];
  let nextEvidenceId = 1;

  const execute = async (sql, params = []) => {
    const q = normalizeSql(sql);
    sqlLog.push({ q, params });

    if (q.startsWith('SELECT user_id, account_status FROM Users WHERE user_id = ? FOR UPDATE')) {
      return [[{ user_id: Number(params[0]), account_status: 'Active' }], []];
    }
    if (q.startsWith('SELECT DATE_FORMAT(UTC_TIMESTAMP(6)')) {
      return [[{ now_iso: nowIso }], []];
    }
    if (q.startsWith('SELECT mt.master_track_id, mt.status, mt.is_demo, mt.duration_seconds, mt.genre_id')) {
      const t = tracks.get(Number(params[0]));
      return [t ? [t] : [], []];
    }
    if (q.startsWith('SELECT external_track_id FROM Platform_Sources WHERE master_track_id = ? AND platform = ?')) {
      const list = sources.get(`${params[0]}:${params[1]}`) || [];
      return [list, []];
    }
    if (q.includes('FROM User_Playback_Evidence_Leases WHERE user_id = ? AND occurrence_id = ? FOR UPDATE')) {
      const lease = leases.get(Number(params[0]));
      return [lease && lease.occurrence_id === params[1] ? [{ ...lease }] : [], []];
    }
    if (q.includes('FROM User_Playback_Evidence_Leases WHERE user_id = ? FOR UPDATE')) {
      const lease = leases.get(Number(params[0]));
      return [lease ? [{ ...lease }] : [], []];
    }
    if (q.includes('FROM User_Milestone_Play_Evidence WHERE user_id = ? AND occurrence_id = ? FOR UPDATE')) {
      const ev = evidences.get(`${params[0]}:${params[1]}`);
      return [ev ? [{ ...ev }] : [], []];
    }
    if (q.startsWith('UPDATE User_Milestone_Play_Evidence SET closed_at = COALESCE(closed_at, ?)')) {
      const ev = evidences.get(`${params[2]}:${params[3]}`);
      if (ev) {
        if (!ev.closed_at) ev.closed_at = params[0];
        ev.last_event_at = params[1];
      }
      return [{ affectedRows: ev ? 1 : 0 }, []];
    }
    if (q.startsWith('INSERT INTO User_Milestone_Play_Evidence')) {
      const row = {
        evidence_id: nextEvidenceId++,
        user_id: Number(params[0]),
        occurrence_id: params[1],
        provider: params[2],
        master_track_id: params[3],
        external_id: params[4],
        canonical_track_key: params[5],
        genre_id: params[6],
        trusted_duration_ms: params[7],
        credited_ms: 0,
        post_intent_credited_ms: 0,
        max_client_seq: params[8],
        timezone: params[9],
        first_event_at: params[10],
        last_event_at: params[11],
        local_date: params[12],
        local_hour: params[13],
        is_late_night: Boolean(params[14]),
        qualified_listen: false,
        completed_90pct: false,
        pending_intent_kind: params[15],
        pending_intent_provider: params[16],
        pending_intent_external_id: params[17],
        manual_switch_verified: false,
        manual_switch_from_provider: params[18],
        fallback_rescue_verified: false,
        fallback_from_provider: params[19],
        recommendation_context_verified: Boolean(params[20]),
        chart_context_verified: Boolean(params[21]),
        closed_at: null,
      };
      evidences.set(`${row.user_id}:${row.occurrence_id}`, row);
      return [{ insertId: row.evidence_id, affectedRows: 1 }, []];
    }
    if (q.startsWith('INSERT INTO User_Playback_Evidence_Leases')) {
      const isResume = q.includes('ON DUPLICATE KEY UPDATE') && !q.includes('started_at = VALUES(started_at)');
      const uid = Number(params[0]);
      const lease = isResume
        ? {
          user_id: uid,
          occurrence_id: params[1],
          lease_token_hash: params[2],
          provider: params[3],
          master_track_id: params[4],
          external_id: params[5],
          canonical_track_key: params[6],
          trusted_duration_ms: params[7],
          client_seq: params[8],
          last_position_ms: params[9],
          total_credited_ms: params[10],
          timezone: params[11],
          started_at: params[12],
          last_checkpoint_at: params[13],
          last_checkpoint_at_iso: `${params[13].replace(' ', 'T')}Z`,
          expires_at: params[14],
          expires_at_iso: `${params[14].replace(' ', 'T')}Z`,
          state: 'active',
        }
        : {
          user_id: uid,
          occurrence_id: params[1],
          lease_token_hash: params[2],
          provider: params[3],
          master_track_id: params[4],
          external_id: params[5],
          canonical_track_key: params[6],
          trusted_duration_ms: params[7],
          client_seq: params[8],
          last_position_ms: params[9],
          total_credited_ms: 0,
          timezone: params[10],
          started_at: params[11],
          last_checkpoint_at: params[12],
          last_checkpoint_at_iso: `${params[12].replace(' ', 'T')}Z`,
          expires_at: params[13],
          expires_at_iso: `${params[13].replace(' ', 'T')}Z`,
          state: 'active',
        };
      leases.set(uid, lease);
      return [{ affectedRows: 1 }, []];
    }
    if (q.startsWith("UPDATE User_Playback_Evidence_Leases SET state = 'closed'")) {
      const lease = leases.get(Number(params[0]));
      if (lease && lease.occurrence_id === params[1]) lease.state = 'closed';
      return [{ affectedRows: 1 }, []];
    }
    if (q.startsWith('UPDATE User_Playback_Evidence_Leases SET provider = ?')) {
      const lease = leases.get(Number(params[7]));
      if (lease && lease.occurrence_id === params[8]) {
        lease.provider = params[0];
        lease.external_id = params[1];
        lease.client_seq = params[2];
        lease.last_position_ms = params[3];
        lease.total_credited_ms = params[4];
        lease.last_checkpoint_at = params[5];
        lease.last_checkpoint_at_iso = `${params[5].replace(' ', 'T')}Z`;
        lease.expires_at = params[6];
        lease.expires_at_iso = `${params[6].replace(' ', 'T')}Z`;
      }
      return [{ affectedRows: 1 }, []];
    }
    if (q.startsWith('UPDATE User_Playback_Evidence_Leases SET state = ?, client_seq = ?')) {
      const lease = leases.get(Number(params[5]));
      if (lease && lease.occurrence_id === params[6]) {
        lease.state = params[0];
        lease.client_seq = params[1];
        lease.last_position_ms = params[2];
        lease.total_credited_ms = params[3];
        lease.last_checkpoint_at = params[4];
        lease.last_checkpoint_at_iso = `${params[4].replace(' ', 'T')}Z`;
      }
      return [{ affectedRows: 1 }, []];
    }
    if (q.startsWith('UPDATE User_Milestone_Play_Evidence SET provider = ?, external_id = ?, max_client_seq = ?')) {
      const ev = evidences.get(`${params[12]}:${params[13]}`);
      if (ev) {
        ev.provider = params[0];
        ev.external_id = params[1];
        ev.max_client_seq = params[2];
        ev.last_event_at = params[3];
        ev.pending_intent_kind = params[4];
        ev.pending_intent_provider = params[5];
        ev.pending_intent_external_id = params[6];
        ev.post_intent_credited_ms = params[7];
        ev.manual_switch_from_provider = params[8];
        ev.fallback_from_provider = params[9];
        ev.recommendation_context_verified = Boolean(params[10]);
        ev.chart_context_verified = Boolean(params[11]);
      }
      return [{ affectedRows: 1 }, []];
    }
    if (q.startsWith('UPDATE User_Milestone_Play_Evidence SET provider = ?, external_id = ?, credited_ms = ?')) {
      const ev = evidences.get(`${params[15]}:${params[16]}`);
      if (ev) {
        ev.provider = params[0];
        ev.external_id = params[1];
        ev.credited_ms = params[2];
        ev.post_intent_credited_ms = params[3];
        ev.max_client_seq = params[4];
        ev.last_event_at = params[5];
        ev.qualified_listen = Boolean(params[6]);
        ev.completed_90pct = Boolean(params[7]);
        ev.pending_intent_kind = params[8];
        ev.pending_intent_provider = params[9];
        ev.pending_intent_external_id = params[10];
        ev.manual_switch_verified = Boolean(params[11]);
        ev.manual_switch_from_provider = params[12];
        ev.fallback_rescue_verified = Boolean(params[13]);
        ev.fallback_from_provider = params[14];
      }
      return [{ affectedRows: 1 }, []];
    }
    if (q.startsWith('UPDATE User_Milestone_Play_Evidence SET credited_ms = ?, post_intent_credited_ms = ?')) {
      const ev = evidences.get(`${params[9]}:${params[10]}`);
      if (ev) {
        ev.credited_ms = params[0];
        ev.post_intent_credited_ms = params[1];
        ev.max_client_seq = params[2];
        ev.last_event_at = params[3];
        ev.qualified_listen = Boolean(params[4]);
        ev.completed_90pct = Boolean(params[5]);
        ev.manual_switch_verified = Boolean(params[6]);
        ev.fallback_rescue_verified = Boolean(params[7]);
        if (!ev.closed_at && params[8]) ev.closed_at = params[8];
      }
      return [{ affectedRows: 1 }, []];
    }
    // Milestone evaluation mock stubs
    if (q.startsWith('INSERT IGNORE INTO User_Milestone_State')) return [{ affectedRows: 1 }, []];
    if (q.startsWith('SELECT CAST(next_sequence AS CHAR)')) return [[{ next_sequence: '1' }], []];
    if (q.startsWith('WITH viewer AS')) return [[{}], []];
    if (q.startsWith('SELECT milestone_key AS `key`')) return [[], []];
    return [[], []];
  };

  const conn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute,
  };

  const pool = {
    execute,
    getConnection: async () => conn,
  };

  return {
    pool,
    leases,
    evidences,
    sqlLog,
    setNowIso(iso) { nowIso = iso; },
    advanceMs(ms) {
      const next = new Date(Date.parse(nowIso) + ms);
      nowIso = `${next.toISOString().slice(0, 23)}000Z`;
    },
    advanceSeconds(sec) {
      const next = new Date(Date.parse(nowIso) + sec * 1000);
      nowIso = `${next.toISOString().slice(0, 23)}000Z`;
    },
  };
}

test('Phase 22: migration SQL defines all three evidence tables and is registered in migrate-db.js', () => {
  const migrationPath = path.join(root, 'db', '22_milestone_play_evidence.sql');
  const sql = fs.readFileSync(migrationPath, 'utf8');
  const migrateScript = fs.readFileSync(path.join(root, 'scripts', 'migrate-db.js'), 'utf8');

  assert.match(sql, /^USE omnistream;/m);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS User_Playback_Evidence_Leases/);
  assert.match(sql, /user_id INT PRIMARY KEY/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS User_Milestone_Play_Evidence/);
  assert.match(sql, /UNIQUE KEY uq_mpe_user_occ \(user_id, occurrence_id\)/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS User_Milestone_Content_Views/);
  assert.match(sql, /UNIQUE KEY uq_mcv_user_kind_track \(user_id, content_kind, normalized_track_key\)/);
  assert.match(migrateScript, /'db\/22_milestone_play_evidence\.sql'/);
});

test('Phase 22: POST /api/tracks/playback/sources validates inputs, discovers official matches, respects disabled/private uploads, and caches cleanly', async () => {
  resetDsaRegistry();
  const dbWrites = [];
  const masterRows = new Map([
    [42, {
      master_track_id: 42,
      title: 'Midnight Signal',
      duration_seconds: 210,
      isrc_code: 'USAAA2200042',
      status: 'Active',
      is_demo: 0,
      artists: 'Neon Horizon',
      local_upload_owner_id: null,
    }],
    [99, {
      master_track_id: 99,
      title: 'Owner Private Tape',
      duration_seconds: 180,
      isrc_code: null,
      status: 'Active',
      is_demo: 0,
      artists: 'Private Creator',
      local_upload_owner_id: USER_A,
    }],
  ]);
  const sourceRowsByMaster = new Map([
    [42, [
      {
        source_id: 11,
        master_track_id: 42,
        platform: 'Spotify',
        external_track_id: SP_ID,
        stream_uri: `https://open.spotify.com/track/${SP_ID}`,
        is_available: 1,
        origin_type: 'import',
        local_upload_owner_id: null,
      },
      {
        source_id: 12,
        master_track_id: 42,
        platform: 'SoundCloud',
        external_track_id: '999888',
        stream_uri: 'https://soundcloud.com/neon/midnight-signal',
        is_available: 0,
        origin_type: 'import',
        local_upload_owner_id: null,
      },
    ]],
    [99, [
      {
        source_id: 990,
        master_track_id: 99,
        platform: 'Local_Upload',
        external_track_id: 'upload-990',
        stream_uri: '/api/uploads/99/stream',
        is_available: 1,
        local_upload_owner_id: USER_A,
      },
    ]],
  ]);

  let ytMode = 'match';
  let ytSearchCalls = 0;
  let scSearchCalls = 0;

  setMockPoolWithActiveUsers(db, {
    execute: async (sql, params = []) => {
      const q = normalizeSql(sql);
      if (q.startsWith('INSERT') || q.startsWith('UPDATE') || q.startsWith('DELETE')) {
        dbWrites.push(q);
      }
      if (q.startsWith('SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code')) {
        const row = masterRows.get(Number(params[0]));
        return [row ? [row] : [], []];
      }
      if (q.startsWith('SELECT platform_name FROM Connected_Accounts')) return [[], []];
      if (q.startsWith('SELECT ps.source_id, ps.master_track_id, ps.platform')) {
        return [sourceRowsByMaster.get(Number(params[0])) || [], []];
      }
      return [[], []];
    },
  });

  await withAdapterMocks({
    Spotify: {
      isConfigured: () => true,
      searchTracks: async () => [],
    },
    YouTube: {
      isSearchConfigured: () => true,
      searchTracks: async () => {
        ytSearchCalls += 1;
        if (ytMode === 'rate_limited') {
          throw Object.assign(new Error('quota'), { code: 'RATE_LIMITED', statusCode: 429 });
        }
        return [{
          provider: 'YouTube',
          external_id: YT_ID,
          title: 'Neon Horizon - Midnight Signal',
          artists: ['Neon Horizon'],
          duration_ms: 210000,
          canonical_url: `https://www.youtube.com/watch?v=${YT_ID}`,
          playable: true,
        }];
      },
    },
    SoundCloud: {
      isConfigured: () => false,
      isScrapeEnabled: () => true,
      searchTracks: async () => {
        scSearchCalls += 1;
        return [];
      },
    },
  }, async () => {
    try {
      await withServer(async (baseUrl) => {
        // 400 validation + private, no-store header
        const bad = await fetch(`${baseUrl}/api/tracks/playback/sources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ track: { title: 'Test', provider: 'Tidal' } }),
        });
        assert.equal(bad.status, 400);
        assert.match(bad.headers.get('cache-control') || '', /private, no-store/);

        // 404 for unknown master track + private, no-store header
        const missing = await fetch(`${baseUrl}/api/tracks/playback/sources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ master_track_id: 777 }),
        });
        assert.equal(missing.status, 404);
        assert.equal((await missing.json()).code, 'TRACK_NOT_FOUND');
        assert.match(missing.headers.get('cache-control') || '', /private, no-store/);

        // Transient provider error must NOT be cached
        ytMode = 'rate_limited';
        const errRes = await fetch(`${baseUrl}/api/tracks/playback/sources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeader(USER_A) },
          body: JSON.stringify({ master_track_id: 42 }),
        });
        assert.equal(errRes.status, 200);
        const errBody = await errRes.json();
        assert.equal(errBody.providers.YouTube.status, 'error');
        assert.equal(errBody.providers.YouTube.reason, 'rate_limited');
        assert.equal(errBody.providers.SoundCloud.status, 'unavailable');
        assert.equal(errBody.providers.SoundCloud.reason, 'disabled');
        assert.equal(playbackSourcesCache.size, 0, 'transient provider errors must not be cached');

        // Normal discovery: reuses Spotify catalog row, probes YouTube, skips disabled SoundCloud
        ytMode = 'match';
        const okRes = await fetch(`${baseUrl}/api/tracks/playback/sources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeader(USER_A) },
          body: JSON.stringify({ master_track_id: 42 }),
        });
        assert.equal(okRes.status, 200);
        assert.match(okRes.headers.get('cache-control') || '', /private, no-store/);
        const okBody = await okRes.json();
        assert.equal(okBody.identity_key, 'mt:42');
        assert.equal(okBody.default_platform, 'Spotify');
        assert.equal(okBody.cached, false);
        assert.equal(okBody.sources.length, 2);
        assert.equal(okBody.sources[0].platform, 'Spotify');
        assert.equal(okBody.sources[0].status, 'default');
        assert.equal(okBody.sources[0].origin, 'catalog');
        assert.equal(okBody.sources[1].platform, 'YouTube');
        assert.equal(okBody.sources[1].status, 'matched');
        assert.equal(okBody.sources[1].origin, 'live_match');
        assert.equal(okBody.sources[1].source_id, null);
        assert.equal(okBody.providers.SoundCloud.reason, 'disabled');
        assert.equal(dbWrites.length, 0, 'source discovery must never write to Platform_Sources');
        assert.equal(scSearchCalls, 0, 'disabled/unconfigured SoundCloud must never be searched');

        // Second request hits bounded account-scoped cache
        const callsBeforeCache = ytSearchCalls;
        const cachedRes = await fetch(`${baseUrl}/api/tracks/playback/sources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeader(USER_A) },
          body: JSON.stringify({ master_track_id: 42 }),
        });
        assert.equal(cachedRes.status, 200);
        assert.equal((await cachedRes.json()).cached, true);
        assert.equal(ytSearchCalls, callsBeforeCache);

        // Invalidation clears mt:42| entries
        invalidateTrackStreamCache(42);
        const afterInv = await fetch(`${baseUrl}/api/tracks/playback/sources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeader(USER_A) },
          body: JSON.stringify({ master_track_id: 42 }),
        });
        assert.equal((await afterInv.json()).cached, false);

        // Private upload: non-owner receives 404, owner receives only Local_Upload and 0 external calls
        const otherPrivate = await fetch(`${baseUrl}/api/tracks/playback/sources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeader(USER_B) },
          body: JSON.stringify({ master_track_id: 99 }),
        });
        assert.equal(otherPrivate.status, 404);

        const ytBeforePrivate = ytSearchCalls;
        const ownerPrivate = await fetch(`${baseUrl}/api/tracks/playback/sources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeader(USER_A) },
          body: JSON.stringify({ master_track_id: 99 }),
        });
        assert.equal(ownerPrivate.status, 200);
        const privBody = await ownerPrivate.json();
        assert.equal(privBody.default_platform, 'Local_Upload');
        assert.equal(privBody.sources.length, 1);
        assert.equal(privBody.sources[0].platform, 'Local_Upload');
        assert.equal(privBody.providers.Spotify.reason, 'private_upload');
        assert.equal(privBody.providers.YouTube.reason, 'private_upload');
        assert.equal(privBody.providers.SoundCloud.reason, 'private_upload');
        assert.equal(ytSearchCalls, ytBeforePrivate, 'private upload must never call external providers');

        // Live track discovery reuses valid provider+external_id and probes remaining official providers
        const liveRes = await fetch(`${baseUrl}/api/tracks/playback/sources`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            track: {
              title: 'Midnight Signal',
              artists: ['Neon Horizon'],
              duration_ms: 210000,
              provider: 'Spotify',
              external_id: SP_ID,
            },
          }),
        });
        assert.equal(liveRes.status, 200);
        const liveBody = await liveRes.json();
        assert.equal(liveBody.identity_key, `Spotify:${SP_ID}`);
        assert.equal(liveBody.default_platform, 'Spotify');
        assert.equal(liveBody.sources.find((s) => s.platform === 'Spotify').origin, 'live_source');
        assert.equal(liveBody.sources.find((s) => s.platform === 'YouTube').origin, 'live_match');
        assert.equal(liveBody.providers.SoundCloud.reason, 'provider_unconfigured');
      });
    } finally {
      db.setPool(null);
      resetDsaRegistry();
    }
  });
});

test('Phase 22: strict /stream dynamically resolves missing external rows without DB writes and signs source intent tokens post-cache', async () => {
  resetDsaRegistry();
  const writes = [];
  setMockPoolWithActiveUsers(db, {
    execute: async (sql, params = []) => {
      const q = normalizeSql(sql);
      if (q.startsWith('INSERT') || q.startsWith('UPDATE')) writes.push(q);
      if (q.includes('FROM Platform_Sources ps INNER JOIN Master_Tracks mt')) {
        // Track 42 has disabled SoundCloud row, NO YouTube row
        if (Number(params[0]) === 42 && params[1] === 'SoundCloud') {
          return [[{
            source_id: 12, master_track_id: 42, platform: 'SoundCloud',
            external_track_id: '999', stream_uri: 'https://soundcloud.com/a/b',
            is_available: 0, status: 'Active', is_demo: 0, local_upload_owner_id: null,
          }], []];
        }
        return [[], []];
      }
      if (q.startsWith('SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code')) {
        if (Number(params[0]) === 42) {
          return [[{
            master_track_id: 42, title: 'Midnight Signal', duration_seconds: 210,
            isrc_code: 'USAAA2200042', status: 'Active', is_demo: 0,
            artists: 'Neon Horizon', local_upload_owner_id: null,
          }], []];
        }
        return [[{
          master_track_id: 99, title: 'Private Secret', duration_seconds: 200,
          isrc_code: null, status: 'Active', is_demo: 0,
          artists: 'Owner', local_upload_owner_id: USER_A,
        }], []];
      }
      return [[], []];
    },
  });

  let ytCalls = 0;
  await withAdapterMocks({
    YouTube: {
      isSearchConfigured: () => true,
      searchTracks: async () => {
        ytCalls += 1;
        return [{
          provider: 'YouTube',
          external_id: YT_ID,
          title: 'Neon Horizon - Midnight Signal',
          artists: ['Neon Horizon'],
          duration_ms: 210000,
          canonical_url: `https://www.youtube.com/watch?v=${YT_ID}`,
          playable: true,
        }];
      },
    },
  }, async () => {
    try {
      await withServer(async (baseUrl) => {
        // Disabled row must return 404 REQUESTED_SOURCE_UNAVAILABLE
        const disabled = await fetch(`${baseUrl}/api/tracks/42/stream?platform=SoundCloud&strict=1`, {
          headers: authHeader(USER_A),
        });
        assert.equal(disabled.status, 404);
        assert.equal((await disabled.json()).code, 'REQUESTED_SOURCE_UNAVAILABLE');

        // Private upload lacking YouTube row must NEVER query YouTube
        const privRes = await fetch(`${baseUrl}/api/tracks/99/stream?platform=YouTube&strict=1`, {
          headers: authHeader(USER_A),
        });
        assert.equal(privRes.status, 404);
        assert.equal(ytCalls, 0);

        // Missing YouTube row on public master dynamically resolves & signs manual_switch token
        const resolved = await fetch(
          `${baseUrl}/api/tracks/42/stream?platform=YouTube&strict=1&occurrence_id=${OCC_1}&from_platform=Spotify`,
          { headers: authHeader(USER_A) }
        );
        assert.equal(resolved.status, 200);
        const body = await resolved.json();
        assert.equal(body.source_id, null);
        assert.equal(body.platform, 'YouTube');
        assert.equal(body.external_track_id, YT_ID);
        assert.equal(body.resolved_dynamically, true);
        assert.equal(body.fallback_triggered, false);
        assert.equal(writes.length, 0);
        assert.equal(typeof body.source_intent_token, 'string');

        const verified = evidenceSvc.verifySourceIntentToken(body.source_intent_token, {
          userId: USER_A,
          occurrenceId: OCC_1,
          masterTrackId: 42,
          provider: 'YouTube',
          externalId: YT_ID,
        });
        assert.equal(verified.kind, 'manual_switch');
        assert.equal(verified.from_prov, 'Spotify');

        // Cached entry must NOT store or leak source_intent_token
        const cachedEntry = streamCache.get(`strict:42:YouTube:u:${USER_A}`);
        assert.equal(Object.hasOwn(cachedEntry, 'source_intent_token'), false);

        const cachedNoOcc = await fetch(`${baseUrl}/api/tracks/42/stream?platform=YouTube&strict=1`, {
          headers: authHeader(USER_A),
        });
        const cachedBody = await cachedNoOcc.json();
        assert.equal(cachedBody.cached, true);
        assert.equal(cachedBody.source_intent_token, undefined);
      });
    } finally {
      db.setPool(null);
      resetDsaRegistry();
    }
  });
});

test('Phase 22: signed token verification and server-clock timezone normalization enforce anti-cheat invariants', () => {
  const intent = evidenceSvc.signSourceIntentToken({
    kind: 'manual_switch',
    userId: USER_A,
    occurrenceId: OCC_1,
    masterTrackId: 42,
    provider: 'YouTube',
    externalId: YT_ID,
    fromProvider: 'Spotify',
  });
  assert.ok(intent);
  assert.ok(evidenceSvc.verifySourceIntentToken(intent, {
    userId: USER_A, occurrenceId: OCC_1, masterTrackId: 42, provider: 'YouTube', externalId: YT_ID,
  }));
  // Wrong user, wrong occurrence, wrong track, tampered signature all fail
  assert.equal(evidenceSvc.verifySourceIntentToken(intent, {
    userId: USER_B, occurrenceId: OCC_1, masterTrackId: 42, provider: 'YouTube', externalId: YT_ID,
  }), null);
  assert.equal(evidenceSvc.verifySourceIntentToken(intent, {
    userId: USER_A, occurrenceId: OCC_2, masterTrackId: 42, provider: 'YouTube', externalId: YT_ID,
  }), null);
  assert.equal(evidenceSvc.verifySourceIntentToken(intent, {
    userId: USER_A, occurrenceId: OCC_1, masterTrackId: 43, provider: 'YouTube', externalId: YT_ID,
  }), null);
  assert.equal(evidenceSvc.verifySourceIntentToken(`${intent}x`, {
    userId: USER_A, occurrenceId: OCC_1, masterTrackId: 42, provider: 'YouTube', externalId: YT_ID,
  }), null);
  // Same-provider manual switch refused
  assert.equal(evidenceSvc.signSourceIntentToken({
    kind: 'manual_switch', userId: USER_A, occurrenceId: OCC_1, masterTrackId: 42,
    provider: 'Spotify', externalId: SP_ID, fromProvider: 'Spotify',
  }), null);

  const grant = evidenceSvc.signContextGrant({
    contextKind: 'recommendation',
    userId: USER_A,
    masterTrackId: 42,
  });
  assert.ok(evidenceSvc.verifyContextGrant(grant, { userId: USER_A, masterTrackId: 42 }));
  assert.equal(evidenceSvc.verifyContextGrant(grant, { userId: USER_B, masterTrackId: 42 }), null);
  assert.equal(evidenceSvc.verifyContextGrant(grant, { userId: USER_A, masterTrackId: 99 }), null);

  assert.equal(evidenceSvc.normalizeTimezone('America/New_York'), 'America/New_York');
  assert.equal(evidenceSvc.normalizeTimezone('Not/A_Zone'), 'UTC');
  assert.equal(evidenceSvc.normalizeTimezone('UTC; DROP TABLE Users'), 'UTC');

  // 2026-06-15T03:15:00Z -> UTC hour 3 (late night), Asia/Tokyo hour 12 (daytime)
  const utcLate = evidenceSvc.computeLocalTimeInfo(new Date('2026-06-15T03:15:00Z'), 'UTC');
  assert.equal(utcLate.localHour, 3);
  assert.equal(utcLate.isLateNight, true);
  assert.equal(utcLate.localDate, '2026-06-15');

  const tokyoDay = evidenceSvc.computeLocalTimeInfo(new Date('2026-06-15T03:15:00Z'), 'Asia/Tokyo');
  assert.equal(tokyoDay.localHour, 12);
  assert.equal(tokyoDay.isLateNight, false);
});

test('Phase 22: evidence lease endpoints enforce single-lease, monotonic seq, seek/backdate guards, pause zero-credit, and post-intent verification', async () => {
  const store = createEvidenceStore({
    initialNowIso: '2026-06-15T23:30:00.000000Z',
    tracks: new Map([
      [42, { master_track_id: 42, status: 'Active', is_demo: 0, duration_seconds: 60, genre_id: 3, local_upload_owner_id: null }],
    ]),
    sources: new Map([
      ['42:Spotify', [{ external_track_id: SP_ID }]],
      ['42:YouTube', [{ external_track_id: YT_ID }]],
    ]),
  });
  setMockPoolWithActiveUsers(db, store.pool);

  const recGrant = evidenceSvc.signContextGrant({
    contextKind: 'recommendation',
    userId: USER_A,
    masterTrackId: 42,
  });
  const manualIntent = evidenceSvc.signSourceIntentToken({
    kind: 'manual_switch',
    userId: USER_A,
    occurrenceId: OCC_1,
    masterTrackId: 42,
    provider: 'YouTube',
    externalId: YT_ID,
    fromProvider: 'Spotify',
  });

  try {
    await withServer(async (baseUrl) => {
      const post = (endpoint, body, userId = USER_A) => fetch(`${baseUrl}/api/history/evidence/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader(userId) },
        body: JSON.stringify(body),
      });

      // Unauthenticated request gets 401 + private, no-store
      const unauth = await fetch(`${baseUrl}/api/history/evidence/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(unauth.status, 401);
      assert.match(unauth.headers.get('cache-control') || '', /private, no-store/);

      // Preview & paused adapter & backdated timestamp rejected
      const preview = await post('start', {
        occurrence_id: OCC_1, master_track_id: 42, source_used: 'Spotify',
        adapter_playing: true, is_preview: true,
      });
      assert.equal(preview.status, 422);
      assert.equal((await preview.json()).code, 'PREVIEW_EXCLUDED');

      const notPlaying = await post('start', {
        occurrence_id: OCC_1, master_track_id: 42, source_used: 'Spotify',
        adapter_playing: false,
      });
      assert.equal(notPlaying.status, 422);
      assert.equal((await notPlaying.json()).code, 'NOT_PLAYING');

      const backdated = await post('start', {
        occurrence_id: OCC_1, master_track_id: 42, source_used: 'Spotify',
        adapter_playing: true, played_at: '2025-01-01T00:00:00Z',
      });
      assert.equal(backdated.status, 400);
      assert.equal((await backdated.json()).code, 'BACKDATED_EVENT_REJECTED');

      const mismatchedSource = await post('start', {
        occurrence_id: OCC_1, master_track_id: 42, source_used: 'Spotify',
        external_id: 'unrelated-provider-track', adapter_playing: true,
      });
      assert.equal(mismatchedSource.status, 422);
      assert.equal((await mismatchedSource.json()).code, 'SOURCE_MISMATCH');
      assert.equal(store.evidences.has(`${USER_A}:${OCC_1}`), false);

      // Valid start with recommendation context grant
      const startRes = await post('start', {
        occurrence_id: OCC_1,
        master_track_id: 42,
        source_used: 'Spotify',
        external_id: SP_ID,
        adapter_playing: true,
        position_ms: 0,
        timezone: 'UTC',
        context_grant: recGrant,
      });
      assert.equal(startRes.status, 201);
      assert.match(startRes.headers.get('cache-control') || '', /private, no-store/);
      const started = await startRes.json();
      assert.equal(started.seq, 1);
      assert.equal(started.trusted_duration_ms, 60000);
      assert.equal(started.context_verified, 'recommendation');
      assert.equal(store.evidences.get(`${USER_A}:${OCC_1}`).is_late_night, true);

      // Concurrent lease on different occurrence without replace_active is blocked (409)
      const concurrent = await post('start', {
        occurrence_id: OCC_2, master_track_id: 42, source_used: 'Spotify', adapter_playing: true,
      });
      assert.equal(concurrent.status, 409);
      assert.equal((await concurrent.json()).code, 'CONCURRENT_PLAYBACK_LEASE');

      // Tampered lease token rejected
      const badLease = await post('checkpoint', {
        occurrence_id: OCC_1, lease_token: 'tampered', seq: 2,
        adapter_playing: true, position_ms: 15000, measured_delta_ms: 15000,
      });
      assert.equal(badLease.status, 409);
      assert.equal((await badLease.json()).code, 'INVALID_LEASE');

      // Speed/seek anomaly rejected (claiming 20s after only 2s server time)
      store.advanceSeconds(2);
      const speedCheat = await post('checkpoint', {
        occurrence_id: OCC_1, lease_token: started.lease_token, seq: 2,
        adapter_playing: true, position_ms: 20000, measured_delta_ms: 20000,
      });
      assert.equal(speedCheat.status, 422);
      assert.equal((await speedCheat.json()).code, 'INVALID_PROGRESS_DELTA');

      // Advance 15s and checkpoint legitimately
      store.advanceSeconds(15);
      const cp1 = await post('checkpoint', {
        occurrence_id: OCC_1, lease_token: started.lease_token, seq: 2,
        adapter_playing: true, position_ms: 15000, measured_delta_ms: 15000,
      });
      assert.equal(cp1.status, 200);
      const cp1Body = await cp1.json();
      assert.equal(cp1Body.delta_credited_ms, 15000);
      assert.equal(cp1Body.credited_ms, 15000);
      assert.equal(cp1Body.qualified_listen, false);

      // Stale/replayed seq rejected
      const staleSeq = await post('checkpoint', {
        occurrence_id: OCC_1, lease_token: started.lease_token, seq: 2,
        adapter_playing: true, position_ms: 16000, measured_delta_ms: 1000,
      });
      assert.equal(staleSeq.status, 409);
      assert.equal((await staleSeq.json()).code, 'STALE_SEQUENCE');

      // Pause credits 0ms and keeps occurrence open; checkpoint while paused rejected
      const pauseRes = await post('stop', {
        occurrence_id: OCC_1, lease_token: started.lease_token, seq: 3,
        action: 'pause', position_ms: 15000,
      });
      assert.equal(pauseRes.status, 200);
      assert.equal((await pauseRes.json()).state, 'paused');

      const cpWhilePaused = await post('checkpoint', {
        occurrence_id: OCC_1, lease_token: started.lease_token, seq: 4,
        adapter_playing: true, position_ms: 20000, measured_delta_ms: 5000,
      });
      assert.equal(cpWhilePaused.status, 409);
      assert.equal((await cpWhilePaused.json()).code, 'LEASE_PAUSED');

      // Advance 120s while paused, resume on YouTube with valid manual_switch intent token -> paused gap earns 0ms!
      store.advanceSeconds(120);
      const resumeRes = await post('start', {
        occurrence_id: OCC_1,
        master_track_id: 42,
        source_used: 'YouTube',
        external_id: YT_ID,
        adapter_playing: true,
        position_ms: 15000,
        source_intent_token: manualIntent,
      });
      assert.equal(resumeRes.status, 200);
      const resumed = await resumeRes.json();
      assert.equal(resumed.credited_ms, 15000, 'paused gap must earn 0ms');
      assert.equal(resumed.intent_verified, true);
      assert.equal(resumed.seq, 4);

      // Advance 20s and checkpoint on YouTube -> reaches 35s (qualified!) and 20s post-intent (>= 15s -> manual_switch_verified!)
      store.advanceSeconds(20);
      const cp2 = await post('checkpoint', {
        occurrence_id: OCC_1, lease_token: resumed.lease_token, seq: 5,
        adapter_playing: true, source_used: 'YouTube', external_id: YT_ID,
        position_ms: 35000, measured_delta_ms: 20000,
      });
      assert.equal(cp2.status, 200);
      const cp2Body = await cp2.json();
      assert.equal(cp2Body.credited_ms, 35000);
      assert.equal(cp2Body.qualified_listen, true);
      assert.equal(cp2Body.completed_90pct, false);
      assert.equal(store.evidences.get(`${USER_A}:${OCC_1}`).manual_switch_verified, true);

      // Advance 20s -> 55s of 60s (>= 90% = 54s -> completed_90pct!)
      store.advanceSeconds(20);
      const cp3 = await post('checkpoint', {
        occurrence_id: OCC_1, lease_token: resumed.lease_token, seq: 6,
        adapter_playing: true, source_used: 'YouTube', external_id: YT_ID,
        position_ms: 55000, measured_delta_ms: 20000,
      });
      assert.equal(cp3.status, 200);
      const cp3Body = await cp3.json();
      assert.equal(cp3Body.credited_ms, 55000);
      assert.equal(cp3Body.completed_90pct, true);

      // End credits bounded final delta (<= 5000ms) and closes occurrence
      store.advanceSeconds(4);
      const endRes = await post('stop', {
        occurrence_id: OCC_1, lease_token: resumed.lease_token, seq: 7,
        action: 'end', position_ms: 59000, measured_delta_ms: 4000,
      });
      assert.equal(endRes.status, 200);
      const endBody = await endRes.json();
      assert.equal(endBody.state, 'closed');
      assert.equal(endBody.credited_ms, 59000);

      // Cannot reopen closed occurrence
      const reopen = await post('start', {
        occurrence_id: OCC_1, master_track_id: 42, source_used: 'Spotify', adapter_playing: true,
      });
      assert.equal(reopen.status, 409);
      assert.equal((await reopen.json()).code, 'OCCURRENCE_CLOSED');

      // Lease expiry test on OCC_2
      const start2 = await post('start', {
        occurrence_id: OCC_2, master_track_id: 42, source_used: 'Spotify', adapter_playing: true,
      });
      assert.equal(start2.status, 201);
      const s2Body = await start2.json();
      store.advanceSeconds(70); // > 60s lease TTL
      const expired = await post('checkpoint', {
        occurrence_id: OCC_2, lease_token: s2Body.lease_token, seq: 2,
        adapter_playing: true, position_ms: 5000, measured_delta_ms: 5000,
      });
      assert.equal(expired.status, 409);
      assert.equal((await expired.json()).code, 'LEASE_EXPIRED');

      // replace_active atomically closes prior active occurrence
      const start3 = await post('start', {
        occurrence_id: OCC_3, master_track_id: 42, source_used: 'Spotify', adapter_playing: true,
      });
      assert.equal(start3.status, 201);
      const occ4 = '11111111-2222-4333-8444-555555555554';
      const replaced = await post('start', {
        occurrence_id: occ4, master_track_id: 42, source_used: 'Spotify',
        adapter_playing: true, replace_active: true,
      });
      assert.equal(replaced.status, 201);
      assert.ok(store.evidences.get(`${USER_A}:${OCC_3}`).closed_at !== null);
    });
  } finally {
    db.setPool(null);
  }
});

test('Phase 22 anti-cheat: rapid micro-checkpoints cannot farm slop and fallback_rescue requires post-intent qualification', async () => {
  const store = createEvidenceStore({
    initialNowIso: '2026-06-15T18:00:00.000000Z',
    tracks: new Map([
      [42, { master_track_id: 42, status: 'Active', is_demo: 0, duration_seconds: 60, genre_id: 3, local_upload_owner_id: null }],
    ]),
    sources: new Map([
      ['42:Spotify', [{ external_track_id: SP_ID }]],
      ['42:YouTube', [{ external_track_id: YT_ID }]],
    ]),
  });
  setMockPoolWithActiveUsers(db, store.pool);

  try {
    await withServer(async (baseUrl) => {
      const post = (endpoint, body, userId = USER_A) => fetch(`${baseUrl}/api/history/evidence/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader(userId) },
        body: JSON.stringify(body),
      });

      // 1. Rapid micro-checkpoint slop farming regression:
      // 10 checkpoints 100ms apart, each claiming measured_delta_ms: 1500, must credit <= 1000ms total (NOT 15000ms)
      const start1 = await post('start', {
        occurrence_id: OCC_1,
        master_track_id: 42,
        source_used: 'Spotify',
        external_id: SP_ID,
        adapter_playing: true,
        position_ms: 0,
      });
      assert.equal(start1.status, 201);
      const s1 = await start1.json();

      let latestCredited = 0;
      for (let i = 1; i <= 10; i += 1) {
        store.advanceMs(100);
        const cp = await post('checkpoint', {
          occurrence_id: OCC_1,
          lease_token: s1.lease_token,
          seq: i + 1,
          adapter_playing: true,
          position_ms: i * 100,
          measured_delta_ms: 1500,
        });
        assert.equal(cp.status, 200);
        const cpBody = await cp.json();
        assert.equal(cpBody.delta_credited_ms, 100);
        latestCredited = cpBody.credited_ms;
      }
      assert.ok(latestCredited <= 1000, `Expected <= 1000ms credited, got ${latestCredited}`);
      assert.equal(latestCredited, 1000);
      assert.equal(store.evidences.get(`${USER_A}:${OCC_1}`).qualified_listen, false);

      // Seek-jump guard rejects inflated measured_delta_ms (> serverElapsedMs) on large position jump
      store.advanceMs(1000);
      const seekJump = await post('checkpoint', {
        occurrence_id: OCC_1,
        lease_token: s1.lease_token,
        seq: 12,
        adapter_playing: true,
        position_ms: 25000,
        measured_delta_ms: 1500,
      });
      assert.equal(seekJump.status, 422);
      assert.equal((await seekJump.json()).code, 'SEEK_JUMP_REJECTED');

      // Stop action === 'end' also clamps strictly to serverElapsedMs (no free END_ELAPSED_SLOP_MS)
      store.advanceMs(100);
      const endRes = await post('stop', {
        occurrence_id: OCC_1,
        lease_token: s1.lease_token,
        seq: 12,
        action: 'end',
        position_ms: 2100,
        measured_delta_ms: 1500,
      });
      assert.equal(endRes.status, 200);
      const endBody = await endRes.json();
      assert.equal(endBody.credited_ms, 2100);

      // 2. fallback_rescue signed intent requires post-intent listened qualification before fallback_rescue_verified = true
      const start2 = await post('start', {
        occurrence_id: OCC_2,
        master_track_id: 42,
        source_used: 'Spotify',
        external_id: SP_ID,
        adapter_playing: true,
        position_ms: 0,
      });
      assert.equal(start2.status, 201);
      const s2 = await start2.json();

      // Listen 25s on Spotify before fallback
      store.advanceSeconds(25);
      const spCp = await post('checkpoint', {
        occurrence_id: OCC_2,
        lease_token: s2.lease_token,
        seq: 2,
        adapter_playing: true,
        position_ms: 25000,
        measured_delta_ms: 25000,
      });
      assert.equal(spCp.status, 200);

      // Pause and resume on YouTube with a signed fallback_rescue intent token
      const pause2 = await post('stop', {
        occurrence_id: OCC_2,
        lease_token: s2.lease_token,
        seq: 3,
        action: 'pause',
        position_ms: 25000,
      });
      assert.equal(pause2.status, 200);

      const fallbackIntent = evidenceSvc.signSourceIntentToken({
        kind: 'fallback_rescue',
        userId: USER_A,
        occurrenceId: OCC_2,
        masterTrackId: 42,
        provider: 'YouTube',
        externalId: YT_ID,
        fromProvider: 'Spotify',
      });
      assert.ok(fallbackIntent);

      const resume2 = await post('start', {
        occurrence_id: OCC_2,
        master_track_id: 42,
        source_used: 'YouTube',
        external_id: YT_ID,
        adapter_playing: true,
        position_ms: 25000,
        source_intent_token: fallbackIntent,
      });
      assert.equal(resume2.status, 200);
      const r2 = await resume2.json();
      assert.equal(r2.intent_verified, true);
      assert.equal(store.evidences.get(`${USER_A}:${OCC_2}`).fallback_rescue_verified, false);

      // Listen 10s on YouTube: overall credited_ms = 35s (qualified_listen = true),
      // but post_intent_credited_ms = 10s < 15s threshold -> fallback_rescue_verified must remain false
      store.advanceSeconds(10);
      const ytCp1 = await post('checkpoint', {
        occurrence_id: OCC_2,
        lease_token: r2.lease_token,
        seq: 5,
        adapter_playing: true,
        source_used: 'YouTube',
        external_id: YT_ID,
        position_ms: 35000,
        measured_delta_ms: 10000,
      });
      assert.equal(ytCp1.status, 200);
      assert.equal((await ytCp1.json()).qualified_listen, true);
      assert.equal(store.evidences.get(`${USER_A}:${OCC_2}`).fallback_rescue_verified, false);

      // Listen 6s more on YouTube: post_intent_credited_ms = 16s >= 15s threshold -> fallback_rescue_verified becomes true
      store.advanceSeconds(6);
      const ytCp2 = await post('checkpoint', {
        occurrence_id: OCC_2,
        lease_token: r2.lease_token,
        seq: 6,
        adapter_playing: true,
        source_used: 'YouTube',
        external_id: YT_ID,
        position_ms: 41000,
        measured_delta_ms: 6000,
      });
      assert.equal(ytCp2.status, 200);
      assert.equal(store.evidences.get(`${USER_A}:${OCC_2}`).fallback_rescue_verified, true);
      assert.equal(store.evidences.get(`${USER_A}:${OCC_2}`).fallback_from_provider, 'Spotify');

      // A caller-supplied fallback intent on a fresh occurrence must not count as a
      // rescue: there is no previously verified source transition to establish it.
      const fallbackIntent3 = evidenceSvc.signSourceIntentToken({
        kind: 'fallback_rescue',
        userId: USER_A,
        occurrenceId: OCC_3,
        masterTrackId: 42,
        provider: 'YouTube',
        externalId: YT_ID,
        fromProvider: 'Spotify',
      });
      const start3 = await post('start', {
        occurrence_id: OCC_3,
        master_track_id: 42,
        source_used: 'YouTube',
        external_id: YT_ID,
        adapter_playing: true,
        position_ms: 0,
        replace_active: true,
        source_intent_token: fallbackIntent3,
      });
      assert.equal(start3.status, 201);
      const s3 = await start3.json();
      assert.equal(s3.intent_verified, false);
      assert.equal(store.evidences.get(`${USER_A}:${OCC_3}`).fallback_rescue_verified, false);

      store.advanceSeconds(16);
      const cp3a = await post('checkpoint', {
        occurrence_id: OCC_3,
        lease_token: s3.lease_token,
        seq: 2,
        adapter_playing: true,
        source_used: 'YouTube',
        external_id: YT_ID,
        position_ms: 16000,
        measured_delta_ms: 16000,
      });
      assert.equal(cp3a.status, 200);
      assert.equal((await cp3a.json()).qualified_listen, false);
      assert.equal(store.evidences.get(`${USER_A}:${OCC_3}`).fallback_rescue_verified, false);

      store.advanceSeconds(15);
      const cp3b = await post('checkpoint', {
        occurrence_id: OCC_3,
        lease_token: s3.lease_token,
        seq: 3,
        adapter_playing: true,
        source_used: 'YouTube',
        external_id: YT_ID,
        position_ms: 31000,
        measured_delta_ms: 15000,
      });
      assert.equal(cp3b.status, 200);
      assert.equal((await cp3b.json()).qualified_listen, true);
      assert.equal(store.evidences.get(`${USER_A}:${OCC_3}`).fallback_rescue_verified, false);
    });
  } finally {
    db.setPool(null);
  }
});

test('Phase 22: recommendations and charts attach user-scoped context_grant without mutating caches', async () => {
  resetChartsCache();
  setMockPoolWithActiveUsers(db, {
    execute: async (sql) => {
      const q = normalizeSql(sql);
      if (q.includes('SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.total_plays')) {
        return [[{
          master_track_id: 42,
          title: 'Midnight Signal',
          duration_seconds: 210,
          isrc_code: 'USAAA2200042',
          total_plays: 100,
          genre_id: 1,
          genre_name: 'Electronic',
          album_title: 'Signal',
          cover_art_url: 'https://cdn.example.test/cover.jpg',
          artwork_url: 'https://cdn.example.test/cover.jpg',
          primary_artist_name: 'Neon Horizon',
          artists: 'Neon Horizon',
          artist_ids: '1',
          available_platforms: 'Spotify',
          available_sources: 1,
        }], []];
      }
      return [[], []];
    },
  });

  await withAdapterMocks({
    YouTube: {
      isSearchConfigured: () => true,
      fetchMusicChart: async () => ({
        title: 'YouTube Music — Most Popular (US)',
        sourceUrl: 'https://charts.youtube.com/',
        asOf: '2026-06-15T00:00:00Z',
        items: [{
          rank: 1,
          track: {
            _kind: 'live',
            provider: 'YouTube',
            external_id: YT_ID,
            title: 'Chart Hit',
            artists: ['Artist A'],
            duration_ms: 200000,
            playable: true,
          },
        }],
      }),
    },
  }, async () => {
    try {
      await withServer(async (baseUrl) => {
        const recAuth = await fetch(`${baseUrl}/api/recommendations`, { headers: authHeader(USER_A) });
        assert.equal(recAuth.status, 200);
        const recBody = await recAuth.json();
        const recGrant = recBody.shelves[0].items[0].context_grant;
        assert.equal(typeof recGrant, 'string');
        assert.equal(
          evidenceSvc.verifyContextGrant(recGrant, { userId: USER_A, masterTrackId: 42 }).ctx,
          'recommendation'
        );
        assert.equal(recBody.autoQueue[0].context_grant !== undefined, true);

        // Anonymous recommendations have NO context_grant
        const recAnon = await fetch(`${baseUrl}/api/recommendations`);
        const recAnonBody = await recAnon.json();
        assert.equal(recAnonBody.shelves[0].items[0].context_grant, undefined);

        // Charts: authenticated User A gets chart grant + private, no-store; anonymous gets no grant
        const chartA = await fetch(`${baseUrl}/api/charts?region=US&timeframe=current`, { headers: authHeader(USER_A) });
        assert.equal(chartA.status, 200);
        assert.match(chartA.headers.get('cache-control') || '', /private, no-store/);
        const chartABody = await chartA.json();
        const ytItemA = chartABody.panels.find((p) => p.provider === 'YouTube').items[0];
        assert.equal(typeof ytItemA.context_grant, 'string');
        assert.equal(
          evidenceSvc.verifyContextGrant(ytItemA.context_grant, {
            userId: USER_A, provider: 'YouTube', externalId: YT_ID,
          }).ctx,
          'chart'
        );

        const chartAnon = await fetch(`${baseUrl}/api/charts?region=US&timeframe=current`);
        const chartAnonBody = await chartAnon.json();
        const ytItemAnon = chartAnonBody.panels.find((p) => p.provider === 'YouTube').items[0];
        assert.equal(ytItemAnon.context_grant, undefined, 'chart cache must never be mutated with user grants');
      });
    } finally {
      db.setPool(null);
      resetChartsCache();
    }
  });
});

test('Phase 22: trackInformation records credits/lyrics views only when record_view=1 and content is valid, and export returns new_milestones', async () => {
  resetTrackInformationCaches();
  resetLyricsServiceState();
  const contentViewInserts = [];
  const originalFetch = global.fetch;

  const prevMb = process.env.MUSICBRAINZ_CONTACT;
  const prevGenius = process.env.GENIUS_CLIENT_ACCESS_TOKEN;
  const prevGeniusEnabled = process.env.GENIUS_LYRICS_ENABLED;
  process.env.MUSICBRAINZ_CONTACT = '';
  process.env.GENIUS_CLIENT_ACCESS_TOKEN = '';
  process.env.GENIUS_LYRICS_ENABLED = 'false';

  const pool = {
    execute: async (sql, params = []) => {
      const q = normalizeSql(sql);
      if (q.startsWith('SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code')) {
        return [[{
          master_track_id: Number(params[0]),
          title: 'Liner Notes Song',
          duration_seconds: 200,
          isrc_code: null,
          status: 'Active',
          is_demo: 0,
          artwork_url: null,
          genre_name: 'Electronic',
          album_title: 'Studio Tape',
          album_release_date: '2025-01-01',
          cover_art_url: null,
          artist_names: 'Neon Horizon',
          local_upload_owner_id: Number(params[0]) === 50 ? USER_A : null,
        }], []];
      }
      if (q.startsWith('SELECT source_id, platform, external_track_id')) {
        return [[{ source_id: 1, platform: 'Spotify', external_track_id: SP_ID, stream_uri: `https://open.spotify.com/track/${SP_ID}`, is_available: 1 }], []];
      }
      if (q.startsWith('INSERT IGNORE INTO User_Milestone_Content_Views')) {
        contentViewInserts.push(params);
        return [{ affectedRows: 1 }, []];
      }
      if (q.startsWith('SELECT playlist_id, owner_id, title FROM Playlists')) {
        return [[{ playlist_id: 1, owner_id: USER_A, title: 'Broadcast Mix' }], []];
      }
      if (q.startsWith('SELECT connection_id, access_token, refresh_token')) {
        return [[{
          connection_id: 55,
          access_token: encryptToken('export_tok'),
          refresh_token: encryptToken('export_ref'),
          token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
          granted_scopes: 'user-library-read playlist-modify-private',
        }], []];
      }
      if (q.startsWith('SELECT pt.order_index, pt.master_track_id')) {
        return [[{
          master_track_id: 42, title: 'Liner Notes Song', duration_seconds: 200,
          isrc_code: null, is_demo: false, artists: 'Neon Horizon',
          external_track_id: SP_ID, stream_uri: null, origin_type: 'import',
        }], []];
      }
      if (q.startsWith('UPDATE Playlists SET last_exported_at') || q.startsWith('INSERT INTO Sync_Logs')) {
        return [{ affectedRows: 1 }, []];
      }
      return [[], []];
    },
  };
  setMockPoolWithActiveUsers(db, pool);

  global.fetch = async (url, opts) => {
    const str = String(url);
    if (str.startsWith('http://127.0.0.1:')) return originalFetch(url, opts);
    if (str.startsWith('https://lrclib.net/api/get?')) {
      return new Response(JSON.stringify({
        trackName: 'Liner Notes Song',
        artistName: 'Neon Horizon',
        duration: 200,
        syncedLyrics: '[00:01.00] Hello world',
        plainLyrics: null,
        instrumental: false,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (str === 'https://api.spotify.com/v1/me/playlists') {
      return new Response(JSON.stringify({ id: 'sp_exp_1' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    if (str === 'https://api.spotify.com/v1/playlists/sp_exp_1/items') {
      return new Response(JSON.stringify({ snapshot_id: 'snap_1' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  await withAdapterMocks({
    Spotify: {
      isConfigured: () => true,
      getTrackMetadata: async () => ({
        canonical_url: `https://open.spotify.com/track/${SP_ID}`,
        artists: ['Neon Horizon'],
        artist_details: [{ name: 'Neon Horizon', url: 'https://open.spotify.com/artist/1' }],
        album_title: 'Studio Tape',
        album_url: 'https://open.spotify.com/album/1',
      }),
    },
  }, async () => {
    try {
      await withServer(async (baseUrl) => {
        // Without record_view=1: NO content view write and NO new_milestones field
        const noRecord = await fetch(`${baseUrl}/api/track-information/local/42/credits`, {
          headers: authHeader(USER_A),
        });
        assert.equal(noRecord.status, 200);
        const noRecordBody = await noRecord.json();
        assert.equal(noRecordBody.new_milestones, undefined);
        assert.equal(contentViewInserts.length, 0);

        // With record_view=1 and valid credits: records mt:42 and returns new_milestones
        const withRecord = await fetch(`${baseUrl}/api/track-information/local/42/credits?record_view=1`, {
          headers: authHeader(USER_A),
        });
        assert.equal(withRecord.status, 200);
        assert.match(withRecord.headers.get('cache-control') || '', /private, no-store/);
        const withRecordBody = await withRecord.json();
        assert.ok(Array.isArray(withRecordBody.new_milestones));
        assert.equal(contentViewInserts.length, 1);
        assert.equal(contentViewInserts[0][1], 'credits');
        assert.equal(contentViewInserts[0][2], 'mt:42');

        // Private upload credits (status: 'empty') must NOT record view even with record_view=1
        const privEmpty = await fetch(`${baseUrl}/api/track-information/local/50/credits?record_view=1`, {
          headers: authHeader(USER_A),
        });
        assert.equal(privEmpty.status, 200);
        assert.equal(contentViewInserts.length, 1);

        // Lyrics with record_view=1 records valid synced lyrics view
        const lyricsRes = await fetch(`${baseUrl}/api/track-information/local/42/lyrics?record_view=1`, {
          headers: authHeader(USER_A),
        });
        assert.equal(lyricsRes.status, 200);
        assert.match(lyricsRes.headers.get('cache-control') || '', /private, no-store/);
        const lyricsBody = await lyricsRes.json();
        assert.equal(lyricsBody.status, 'synced');
        assert.ok(Array.isArray(lyricsBody.new_milestones));
        assert.equal(contentViewInserts.length, 2);
        assert.equal(contentViewInserts[1][1], 'lyrics');
        assert.equal(contentViewInserts[1][2], 'mt:42');

        // Export playlist attaches new_milestones on Success with tracks_processed > 0
        const expRes = await fetch(`${baseUrl}/api/sync/Spotify/export-playlist`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeader(USER_A) },
          body: JSON.stringify({ playlist_id: 1, approved: true }),
        });
        assert.equal(expRes.status, 200);
        const expBody = await expRes.json();
        assert.equal(expBody.status, 'Success');
        assert.ok(Array.isArray(expBody.new_milestones));
      });
    } finally {
      global.fetch = originalFetch;
      process.env.MUSICBRAINZ_CONTACT = prevMb;
      process.env.GENIUS_CLIENT_ACCESS_TOKEN = prevGenius;
      process.env.GENIUS_LYRICS_ENABLED = prevGeniusEnabled;
      db.setPool(null);
      resetTrackInformationCaches();
      resetLyricsServiceState();
    }
  });
});

test('Phase 22: milestoneService exposes all 26 definitions, hints, studio titles, level meter math, and anti-cheat SQL joins', async () => {
  assert.equal(milestones.DEFINITIONS.length, 26);
  assert.ok(milestones.DEFINITIONS.every((d) => typeof d.hint === 'string' && d.hint.length > 0));

  assert.equal(milestones.getStudioTitleInfo(1).studio_title, 'Signal Listener');
  assert.equal(milestones.getStudioTitleInfo(2).studio_title, 'Tape Op');
  assert.equal(milestones.getStudioTitleInfo(4).studio_title, 'Patchbay Engineer');
  assert.equal(milestones.getStudioTitleInfo(6).studio_title, 'Broadcast Selector');
  assert.equal(milestones.getStudioTitleInfo(8).studio_title, 'Console Director');
  assert.equal(milestones.getStudioTitleInfo(11).studio_title, 'Mastering Archivist');
  assert.equal(milestones.getStudioTitleInfo(14).studio_title, 'Chief Signal Architect');
  assert.equal(milestones.getStudioTitleInfo(14).next_studio_title, null);
  assert.equal(milestones.getStudioTitleInfo(14).next_studio_title_level, null);

  const allKeysProgress = Object.fromEntries(milestones.DEFINITIONS.map((d) => [d.key, d.goal]));
  const state = { next_sequence: '1', unlocked: [] };
  const sqlLog = [];
  const conn = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute: async (sql, params = []) => {
      const q = normalizeSql(sql);
      sqlLog.push(q);
      if (q.startsWith('INSERT IGNORE INTO User_Milestone_State')) return [{ affectedRows: 1 }, []];
      if (q.startsWith('SELECT CAST(next_sequence AS CHAR)')) return [[{ next_sequence: state.next_sequence }], []];
      if (q.startsWith('WITH viewer AS')) return [[allKeysProgress], []];
      if (q.startsWith('INSERT INTO User_Milestone_Unlocks')) {
        for (let i = 0; i < params.length; i += 9) {
          const p = params.slice(i, i + 9);
          state.unlocked.push({
            key: p[1], sequence: p[2], family: p[3], display_name: p[4],
            goal_snapshot: p[5], progress_snapshot: p[6], reward_snapshot: p[7], xp_snapshot: p[8],
            unlocked_at: '2026-06-15T00:00:00.000000Z',
          });
        }
        return [{ affectedRows: params.length / 9 }, []];
      }
      if (q.startsWith('UPDATE User_Milestone_State')) {
        state.next_sequence = params[0];
        return [{ affectedRows: 1 }, []];
      }
      if (q.startsWith('SELECT milestone_key AS `key`')) {
        return [[...state.unlocked], []];
      }
      return [[], []];
    },
  };

  db.setPool({ execute: conn.execute, getConnection: async () => conn });
  try {
    const result = await milestones.getMilestones(USER_A, 50);
    assert.equal(result.definitions.length, 26);
    assert.equal(result.summary.earned_count, 26);
    assert.equal(result.summary.total_count, 26);
    assert.equal(result.summary.total_xp, result.level.total_xp);
    assert.equal(result.level.number, 1 + Math.floor(result.level.total_xp / 100));
    assert.equal(result.level.level_start_xp, (result.level.number - 1) * 100);
    assert.equal(result.level.next_level_total_xp, result.level.number * 100);
    assert.equal(result.level.progress_percent, Math.round((result.level.xp / 100) * 100));
    assert.equal(result.level.title, result.level.studio_title);
    assert.equal(result.summary.studio_title, result.level.studio_title);

    const evidenceSql = sqlLog.find((q) => q.startsWith('WITH viewer AS'));
    assert.match(evidenceSql, /JOIN User_Milestone_Play_Evidence mpe ON mpe\.user_id = v\.id AND mpe\.credited_ms > 0/);
    assert.match(evidenceSql, /FROM verified_activity va WHERE va\.qualified_listen = TRUE AND EXISTS \(SELECT 1 FROM Listening_History/);
    assert.match(evidenceSql, /FLOOR\(COALESCE\(\(SELECT SUM\(credited_ms\) FROM verified_activity\), 0\) \/ 60000\)/);
    assert.match(evidenceSql, /User_Milestone_Content_Views mcv/);
    assert.match(evidenceSql, /Sync_Logs sl.*sl\.sync_direction = 'Export'.*sl\.status = 'Success'.*sl\.tracks_processed > 0/);
  } finally {
    db.setPool(null);
  }
});
