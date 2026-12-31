const test = require('node:test');
const assert = require('node:assert/strict');

const db = require('../../src/backend/config/db');
const { resetDsaRegistry, getStrictStreamCacheKey } = require('../../src/backend/services/dsaRegistry');
const {
  buildGroupedCatalogResults,
  escapeSqlLike,
  getLocalSearchSuggestions,
} = require('../../src/backend/services/searchService');
const {
  fetchRemotePlaylistSnapshot,
  getUserPlaylistDrift,
  resolvePlaylistDrift,
} = require('../../src/backend/services/playlistDriftService');
const { resolvePlaybackForPlatform } = require('../../src/backend/services/playbackResolver');
const { ADAPTERS } = require('../../src/backend/providers');
const {
  getTrackPlayCounts,
  resetPlayStatsCache,
} = require('../../src/backend/services/playStatsService');
const youtubeAdapter = require('../../src/backend/providers/youtubeAdapter');
const soundcloudAdapter = require('../../src/backend/providers/soundcloudAdapter');

function setMockDb(handler) {
  db.setPool({ execute: async (sql, params = []) => [await handler(String(sql).replace(/\s+/g, ' ').trim(), params), []] });
}

test('catalog search groups only authoritative duplicates, ranks exact matches, and retains source badges', () => {
  const grouped = buildGroupedCatalogResults({
    query: 'Blue Hour',
    localResults: [{
      master_track_id: 4,
      title: 'Blue Hour',
      artists: 'Aster',
      duration_seconds: 200,
      isrc: 'USAAA1234567',
    }],
    localSourcesByMasterId: new Map([[4, [
      { platform: 'YouTube', external_track_id: 'yt-1', is_available: true },
    ]]]),
    providerResults: [
      { provider: 'Spotify', external_id: 'sp-1', title: 'Blue Hour', artists: ['Aster'], duration_ms: 200000, isrc: 'USAAA1234567', playable: true },
      { provider: 'Spotify', external_id: 'sp-1', title: 'Blue Hour', artists: ['Aster'], duration_ms: 200000, isrc: 'USAAA1234567', playable: true },
      { provider: 'YouTube', external_id: 'yt-unrelated', title: 'Blue Hour', artists: ['Other'], duration_ms: 200000, playable: true },
    ],
  });
  assert.equal(grouped.groups.length, 2);
  assert.deepEqual(grouped.groups[0].sources.map((source) => source.provider), ['Spotify', 'YouTube']);
  assert.equal(grouped.groups[0].sources[0].external_id, 'sp-1');
  assert.equal(grouped.groups[1].key, 'YouTube:yt-unrelated');
  assert.equal(escapeSqlLike('100%_\\'), '100\\%\\_\\\\');
});

test('local suggestions typo-match visible tracks but do not expose another account upload metadata', async () => {
  resetDsaRegistry();
  setMockDb((sql, params) => {
    if (sql.includes('MAX(lu.owner_id) AS local_upload_owner_id')) {
      return [
        { master_track_id: 10, title: 'Blue Hour', duration_seconds: 200, genre_name: 'Pop', artists: 'Aster', local_upload_owner_id: null },
        { master_track_id: 11, title: 'Private Anthem', duration_seconds: 180, genre_name: 'Pop', artists: 'Secret Artist', local_upload_owner_id: 55 },
      ];
    }
    if (sql.includes('mt.title LIKE ?')) {
      const userId = Number(params[0]);
      return userId === 55
        ? [{ master_track_id: 11, title: 'Private Anthem', duration_seconds: 180, genre_name: 'Pop', artists: 'Secret Artist' }]
        : [];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  try {
    const publicResults = await getLocalSearchSuggestions({ query: 'Blu Horu', userId: 7 });
    assert.equal(publicResults.did_you_mean, 'Blue Hour');
    assert.ok(!JSON.stringify(publicResults).includes('Private Anthem'));

    const ownerResults = await getLocalSearchSuggestions({ query: 'Private Anthem', userId: 55 });
    assert.ok(JSON.stringify(ownerResults).includes('Private Anthem'));
    assert.ok(!JSON.stringify(ownerResults).includes('local_upload_owner_id'));
  } finally {
    resetDsaRegistry();
  }
});

test('incomplete remote playlist pagination is never returned as a removal-complete snapshot', async () => {
  let requests = 0;
  const adapter = {
    getPlaylistMetadata: async () => ({ title: 'Mix', description: '' }),
    fetchPlaylistTracksPage: async (_token, _id, cursor) => {
      requests += 1;
      assert.equal(cursor, requests === 1 ? '0' : 'next');
      return { items: [{ external_id: `track-${requests}` }], nextCursor: 'next' };
    },
  };
  const result = await fetchRemotePlaylistSnapshot(adapter, 'mock-token', 'Spotify', 'pl-1', { maxPages: 2 });
  assert.equal(requests, 2);
  assert.equal(result.partial, true);
  assert.equal(result.snapshot, null);
  assert.equal(result.hash, null);
});

test('playlist drift is disconnected when the linked external account no longer matches', async () => {
  setMockDb((sql) => {
    if (sql.includes('FROM Connected_Accounts')) return [];
    if (sql.startsWith('SELECT p.playlist_id, p.title, p.description')) return [];
    if (sql.includes('FROM Playlist_Provider_Links ppl') && sql.includes('ORDER BY ppl.updated_at')) {
      return [{
        link_id: 17,
        user_id: 7,
        playlist_id: 3,
        platform: 'Spotify',
        external_user_id: 'account-before-relink',
        external_playlist_id: 'playlist-1',
        playlist_title: 'Mix',
      }];
    }
    if (sql.startsWith('SELECT playlist_id, owner_id, title, description, playlist_type')) {
      return [{ playlist_id: 3, owner_id: 7, title: 'Mix', description: '', playlist_type: 'Manual' }];
    }
    if (sql.includes('FROM Playlist_Tracks pt')) return [];
    if (sql.includes('FROM Platform_Sources')) return [];
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  const result = await getUserPlaylistDrift(7);
  assert.equal(result.links[0].status, 'disconnected');
  assert.equal(result.links[0].capabilities.can_export_copy, false);
});

test('playlist export-copy resolution requires approval and returns idempotent replays without writes', async () => {
  const writes = [];
  setMockDb((sql, params) => {
    if (sql.includes('SELECT response_json')) {
      return [{ response_json: JSON.stringify({ status: 'Success', external_playlist_id: 'pl-existing' }) }];
    }
    writes.push({ sql, params });
    return [];
  });
  await assert.rejects(
    resolvePlaylistDrift({
      userId: 7,
      linkId: 3,
      action: 'export_copy',
      revision: 'r1',
      approved: false,
      idempotencyKey: 'key-1',
    }),
    (err) => err.code === 'APPROVAL_REQUIRED'
  );
  assert.equal(writes.length, 0);
  const replay = await resolvePlaylistDrift({
    userId: 7,
    linkId: 3,
    action: 'export_copy',
    revision: 'r1',
    approved: true,
    idempotencyKey: 'key-1',
  });
  assert.equal(replay.idempotent_replay, true);
  assert.equal(replay.external_playlist_id, 'pl-existing');
  assert.equal(writes.length, 0);
});

test('strict provider resolution calls only the requested provider and isolates user cache keys', async () => {
  const spotify = ADAPTERS.Spotify;
  const youtube = ADAPTERS.YouTube;
  const originalSpotify = {
    searchTracks: spotify.searchTracks,
    isConfigured: spotify.isConfigured,
  };
  const originalYoutube = {
    searchTracks: youtube.searchTracks,
    isSearchConfigured: youtube.isSearchConfigured,
  };
  const searched = [];
  spotify.isConfigured = () => true;
  spotify.searchTracks = async (query) => {
    searched.push(['Spotify', query]);
    return [{ provider: 'Spotify', external_id: 'AbCdEfGhIjKlMnOpQrStUv', title: 'Blue Hour', artists: ['Aster'], duration_ms: 200000, playable: true }];
  };
  youtube.isSearchConfigured = () => true;
  youtube.searchTracks = async () => {
    searched.push(['YouTube']);
    return [];
  };
  setMockDb(() => []);
  try {
    const first = await resolvePlaybackForPlatform({
      track: { title: 'Blue Hour', artists: ['Aster'], duration_ms: 200000 },
      platform: 'Spotify',
      userId: null,
    });
    const cached = await resolvePlaybackForPlatform({
      track: { title: 'Blue Hour', artists: ['Aster'], duration_ms: 200000 },
      platform: 'Spotify',
      userId: null,
    });
    assert.equal(first.platform, 'Spotify');
    assert.equal(first.fallback_triggered, false);
    assert.equal(cached.cached, true);
    assert.deepEqual(searched.map(([provider]) => provider), ['Spotify']);
    assert.notEqual(getStrictStreamCacheKey(4, 'Spotify', '7'), getStrictStreamCacheKey(4, 'Spotify', '8'));
    assert.equal(await resolvePlaybackForPlatform({
      track: { title: 'Blue Hour', artists: ['Aster'] },
      platform: 'YouTube',
      userId: null,
    }), null);
    assert.deepEqual(searched.map(([provider]) => provider), ['Spotify', 'YouTube']);
  } finally {
    spotify.searchTracks = originalSpotify.searchTracks;
    spotify.isConfigured = originalSpotify.isConfigured;
    youtube.searchTracks = originalYoutube.searchTracks;
    youtube.isSearchConfigured = originalYoutube.isSearchConfigured;
    resetDsaRegistry();
  }
});

test('play stats keep per-provider zero counts and block other users from private uploads', async () => {
  const originalYoutube = {
    isSearchConfigured: youtubeAdapter.isSearchConfigured,
    fetchVideoViewCounts: youtubeAdapter.fetchVideoViewCounts,
  };
  const originalSoundcloud = {
    isConfigured: soundcloudAdapter.isConfigured,
    fetchTrackPlayCounts: soundcloudAdapter.fetchTrackPlayCounts,
  };
  youtubeAdapter.isSearchConfigured = () => true;
  youtubeAdapter.fetchVideoViewCounts = async (ids) => new Map(ids.map((id) => [id, {
    provider: 'YouTube',
    external_id: id,
    kind: 'views',
    value: '0',
    as_of: 'mock',
  }]));
  soundcloudAdapter.isConfigured = () => true;
  soundcloudAdapter.fetchTrackPlayCounts = async () => new Map();
  resetPlayStatsCache();
  setMockDb((sql) => {
    if (sql.includes('FROM Platform_Sources ps') && sql.includes('INNER JOIN Master_Tracks')) {
      return [{ platform: 'YouTube', external_track_id: 'abcdefghijk', master_track_id: 5 }];
    }
    if (sql.includes('FROM Local_Uploads')) {
      return [{ master_track_id: 5, owner_id: 99 }];
    }
    if (sql.includes('COUNT(*) AS local_listens') && sql.includes('master_track_id IN')) {
      return [{ master_track_id: 5, local_listens: 12 }];
    }
    if (sql.includes('COUNT(*) AS local_listens') && sql.includes('source_used = ?')) {
      return [];
    }
    if (sql.includes('SELECT master_track_id, platform, external_track_id, stream_uri')) {
      return [
        { master_track_id: 5, platform: 'YouTube', external_track_id: 'abcdefghijk', stream_uri: null },
        { master_track_id: 5, platform: 'SoundCloud', external_track_id: '12345', stream_uri: null },
      ];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  try {
    const result = await getTrackPlayCounts({ tracks: [{ master_track_id: 5 }] });
    assert.deepEqual(result.counts[0].reported_counts, []);
    assert.equal(result.counts[0].local_listens, 0);
    const ownerResult = await getTrackPlayCounts({ tracks: [{ master_track_id: 5 }], userId: 99 });
    assert.equal(ownerResult.counts[0].local_listens, 12);
    assert.deepEqual(ownerResult.counts[0].reported_counts.map(({ provider, value }) => ({ provider, value })), [
      { provider: 'YouTube', value: '0' },
    ]);
    const liveResult = await getTrackPlayCounts({ tracks: [{ provider: 'YouTube', external_id: 'abcdefghijk' }] });
    assert.equal(liveResult.counts[0].local_listens, 0);
    assert.deepEqual(liveResult.counts[0].reported_counts, [], 'private mapped track is blocked for anonymous users');
  } finally {
    youtubeAdapter.isSearchConfigured = originalYoutube.isSearchConfigured;
    youtubeAdapter.fetchVideoViewCounts = originalYoutube.fetchVideoViewCounts;
    soundcloudAdapter.isConfigured = originalSoundcloud.isConfigured;
    soundcloudAdapter.fetchTrackPlayCounts = originalSoundcloud.fetchTrackPlayCounts;
    resetPlayStatsCache();
  }
});

test('play stats fail closed when private-upload ownership cannot be checked', async () => {
  setMockDb((sql) => {
    if (sql.includes('FROM Local_Uploads')) throw new Error('ownership lookup unavailable');
    if (sql.includes('COUNT(*) AS local_listens') && sql.includes('master_track_id IN')) {
      return [{ master_track_id: 6, local_listens: 9 }];
    }
    if (sql.includes('COUNT(*) AS local_listens') && sql.includes('source_used = ?')) return [];
    if (sql.includes('SELECT master_track_id, platform, external_track_id, stream_uri')) return [];
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  let result;
  try {
    result = await getTrackPlayCounts({ tracks: [{ master_track_id: 6 }] });
  } catch (err) {
    assert.match(err.message, /ownership lookup unavailable/);
    return;
  }
  assert.equal(result.counts[0].local_listens, 0, 'unknown ownership must not expose a private aggregate');
  assert.deepEqual(result.counts[0].reported_counts, []);
});
