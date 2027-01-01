const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const { resetDsaRegistry, getStrictStreamCacheKey } = require('../../src/backend/services/dsaRegistry');
const {
  buildGroupedCatalogResults,
  escapeSqlLike,
  foldSearchText,
  normalizeSearchText,
  extractCoreSearchTokens,
  scoreLocalTrackMatch,
  filterAndRankLocalTracks,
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

test('local autocomplete includes exact SQL hits even when the fuzzy catalog budget is full', async () => {
  resetDsaRegistry();
  const exact = { master_track_id: 701, title: 'Hidden Overture', duration_seconds: 200, artists: 'Aster' };
  setMockDb((sql, params) => {
    if (sql.includes('MAX(lu.owner_id) AS local_upload_owner_id')) {
      return Array.from({ length: 600 }, (_, index) => ({
        master_track_id: index + 1, title: `Other track ${index}`, local_upload_owner_id: null,
      }));
    }
    if (sql.includes('mt.title LIKE ?')) {
      assert.match(sql, /ORDER BY \(mt.title = \?\) DESC/);
      assert.equal(params.at(-1), exact.title);
      return [exact];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  try {
    const result = await getLocalSearchSuggestions({ query: exact.title, userId: 7 });
    assert.equal(result.suggestions[0]?.track?.master_track_id, exact.master_track_id);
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

test('forgiving search normalizes Unicode diacritics, non-decomposing Latin, non-Latin scripts, punctuation, and feat aliases', () => {
  assert.equal(foldSearchText('Café'), 'cafe');
  assert.equal(foldSearchText('Rosalía'), 'rosalia');
  assert.equal(foldSearchText('Björk'), 'bjork');
  assert.equal(foldSearchText('Søren'), 'soren');
  assert.equal(foldSearchText('Łódź'), 'lodz');
  assert.equal(foldSearchText('Straße Æon Cœur Đorđe'), 'strasse aeon coeur dorde');
  assert.equal(foldSearchText('Кино'), 'кино');
  assert.equal(foldSearchText('夜に駆ける'), '夜に駆ける');
  assert.equal(foldSearchText('فيروز'), 'فيروز');

  assert.equal(normalizeSearchText("Don't Stop"), 'dont stop');
  assert.equal(normalizeSearchText('Don’t Stop'), 'dont stop');
  assert.equal(normalizeSearchText('AC/DC'), 'ac dc');
  assert.equal(normalizeSearchText('Song ft. Guest'), 'song feat guest');
  assert.equal(normalizeSearchText('Song (feat. Guest)'), 'song feat guest');
  assert.equal(normalizeSearchText('Song featuring Guest'), 'song feat guest');
  assert.deepEqual(extractCoreSearchTokens('Song ft. Guest'), ['song', 'guest']);
  assert.deepEqual(extractCoreSearchTokens('Song (feat. Guest)'), ['song', 'guest']);
  assert.deepEqual(extractCoreSearchTokens('Song featuring Guest'), ['song', 'guest']);
  assert.deepEqual(extractCoreSearchTokens('Song Guest'), ['song', 'guest']);

  const catalog = [
    { master_track_id: 1, title: 'Café', artists: 'Rosalía', album_title: 'El Mal Querer', total_plays: 10 },
    { master_track_id: 2, title: "Don't Stop", artists: 'AC/DC', album_title: 'Back in Black', total_plays: 20 },
    { master_track_id: 3, title: 'Björk in Søren & Łódź', artists: 'Nordic Ensemble', total_plays: 5 },
    { master_track_id: 4, title: 'Song (feat. Guest)', artists: 'Main Artist', total_plays: 15 },
    { master_track_id: 5, title: 'Song featuring Guest', artists: 'Main Artist', total_plays: 12 },
    { master_track_id: 6, title: 'Группа крови', artists: 'Кино', total_plays: 30 },
    { master_track_id: 7, title: '夜に駆ける', artists: 'YOASOBI', total_plays: 40 },
    { master_track_id: 8, title: 'سألوني الناس', artists: 'فيروز', total_plays: 25 },
  ];

  assert.deepEqual(filterAndRankLocalTracks('cafe', catalog).map((t) => t.master_track_id), [1]);
  assert.deepEqual(filterAndRankLocalTracks('rosalia', catalog).map((t) => t.master_track_id), [1]);
  assert.deepEqual(filterAndRankLocalTracks('dont stop', catalog).map((t) => t.master_track_id), [2]);
  assert.deepEqual(filterAndRankLocalTracks('ac dc', catalog).map((t) => t.master_track_id), [2]);
  assert.deepEqual(filterAndRankLocalTracks('bjork soren lodz', catalog).map((t) => t.master_track_id), [3]);
  assert.deepEqual(filterAndRankLocalTracks('Song ft. Guest', catalog).map((t) => t.master_track_id), [4, 5]);
  assert.deepEqual(filterAndRankLocalTracks('Song Guest', catalog).map((t) => t.master_track_id), [4, 5]);
  assert.deepEqual(filterAndRankLocalTracks('кино', catalog).map((t) => t.master_track_id), [6]);
  assert.deepEqual(filterAndRankLocalTracks('夜に駆ける', catalog).map((t) => t.master_track_id), [7]);
  assert.deepEqual(filterAndRankLocalTracks('فيروز', catalog).map((t) => t.master_track_id), [8]);
});

test('bounded typo tolerance matches valid typos and rejects short garbage or excessive edits', () => {
  const tracks = [
    { master_track_id: 10, title: 'Blue Hour', artists: 'Aster', total_plays: 100 },
    { master_track_id: 11, title: 'Midnight', artists: 'Luna', total_plays: 50 },
    { master_track_id: 12, title: 'No', artists: 'Duo', total_plays: 10 },
  ];

  const typoMatch = filterAndRankLocalTracks('Blu Horu', tracks);
  assert.deepEqual(typoMatch.map((t) => t.master_track_id), [10]);
  assert.ok(typoMatch[0].distance >= 1 && typoMatch[0].distance <= 2);

  const singleWordTypo = filterAndRankLocalTracks('Midnght', tracks);
  assert.deepEqual(singleWordTypo.map((t) => t.master_track_id), [11]);
  assert.equal(singleWordTypo[0].distance, 1);

  // Short 1-2 char garbage must not fuzzy-match
  assert.deepEqual(filterAndRankLocalTracks('xz', tracks), []);
  assert.deepEqual(filterAndRankLocalTracks('q', tracks), []);

  // Excessive edits must not match
  assert.deepEqual(filterAndRankLocalTracks('zzzzzzzz', tracks), []);
  assert.deepEqual(filterAndRankLocalTracks('Mxxxxxxx', tracks), []);

  // Over-100-char query cap
  const overCap = 'Midnight '.repeat(15);
  assert.ok(overCap.length > 100);
  assert.deepEqual(filterAndRankLocalTracks(overCap, tracks), []);
  assert.equal(scoreLocalTrackMatch(overCap, tracks[1]).matched, false);
});

test('version-aware ranking orders plain vs remix/live/acoustic variants while keeping all versions separate', async () => {
  const versions = [
    { master_track_id: 101, title: 'Midnight (Remix)', artists: 'Aster', duration_seconds: 210, isrc: 'USMID0000001', total_plays: 500 },
    { master_track_id: 102, title: 'Midnight (Live)', artists: 'Aster', duration_seconds: 240, isrc: 'USMID0000002', total_plays: 400 },
    { master_track_id: 103, title: 'Midnight (Acoustic)', artists: 'Aster', duration_seconds: 205, isrc: 'USMID0000003', total_plays: 300 },
    { master_track_id: 104, title: 'Midnight', artists: 'Aster', duration_seconds: 200, isrc: 'USMID0000004', total_plays: 100 },
    { master_track_id: 105, title: 'Midnight City', artists: 'Aster', duration_seconds: 220, isrc: 'USMID0000005', total_plays: 900 },
  ];

  // Plain query: exact plain title wins over variants, variants beat prefix, all versions remain distinct
  const plainRanked = filterAndRankLocalTracks('Midnight', versions);
  assert.equal(plainRanked[0].title, 'Midnight');
  assert.equal(plainRanked.length, 5);
  assert.equal(plainRanked[plainRanked.length - 1].title, 'Midnight City');
  const variantTitles = plainRanked.slice(1, 4).map((t) => t.title).sort();
  assert.deepEqual(variantTitles, ['Midnight (Acoustic)', 'Midnight (Live)', 'Midnight (Remix)']);

  // Explicit version queries in filterAndRankLocalTracks
  assert.equal(filterAndRankLocalTracks('Midnight Remix', versions)[0].title, 'Midnight (Remix)');
  assert.equal(filterAndRankLocalTracks('Midnight (Acoustic)', versions)[0].title, 'Midnight (Acoustic)');
  assert.equal(filterAndRankLocalTracks('Midnight Live', versions)[0].title, 'Midnight (Live)');

  // Grouped catalog results keep all versions separate and rank exact/requested version first
  const groupedPlain = buildGroupedCatalogResults({
    query: 'Midnight',
    localResults: versions,
    providerResults: [
      { provider: 'Spotify', external_id: 'sp-remix', title: 'Midnight (Remix)', artists: ['Aster'], duration_ms: 210000, isrc: 'USMID0000001', playable: true },
    ],
  });
  assert.equal(groupedPlain.groups.length, 5, 'distinct versions must never collapse into one group');
  assert.equal(groupedPlain.groups[0].track.title, 'Midnight');

  const groupedRemix = buildGroupedCatalogResults({
    query: 'Midnight Remix',
    localResults: versions,
  });
  assert.equal(groupedRemix.groups[0].track.title, 'Midnight (Remix)');

  const groupedAcoustic = buildGroupedCatalogResults({
    query: 'Midnight (Acoustic)',
    localResults: versions,
  });
  assert.equal(groupedAcoustic.groups[0].track.title, 'Midnight (Acoustic)');

  const groupedLive = buildGroupedCatalogResults({
    query: 'Midnight Live',
    localResults: versions,
  });
  assert.equal(groupedLive.groups[0].track.title, 'Midnight (Live)');

  // Suggestions preserve distinct versions, Unicode/feat matching, cap > 100 chars, and ACL
  resetDsaRegistry();
  setMockDb((sql, params) => {
    if (sql.includes('MAX(lu.owner_id) AS local_upload_owner_id')) {
      return [
        { master_track_id: 201, title: 'Midnight (Remix)', duration_seconds: 210, genre_name: 'Pop', artists: 'Aster', local_upload_owner_id: null },
        { master_track_id: 202, title: 'Midnight (Live)', duration_seconds: 240, genre_name: 'Pop', artists: 'Aster', local_upload_owner_id: null },
        { master_track_id: 203, title: 'Midnight (Acoustic)', duration_seconds: 205, genre_name: 'Pop', artists: 'Aster', local_upload_owner_id: null },
        { master_track_id: 204, title: 'Midnight', duration_seconds: 200, genre_name: 'Pop', artists: 'Aster', local_upload_owner_id: null },
        { master_track_id: 205, title: 'Café', duration_seconds: 180, genre_name: 'Pop', artists: 'Rosalía', local_upload_owner_id: null },
        { master_track_id: 206, title: "Don't Stop", duration_seconds: 190, genre_name: 'Rock', artists: 'AC/DC', local_upload_owner_id: null },
        { master_track_id: 207, title: 'Song (feat. Guest)', duration_seconds: 195, genre_name: 'Pop', artists: 'Main', local_upload_owner_id: null },
        { master_track_id: 208, title: 'Café Secret', duration_seconds: 170, genre_name: 'Pop', artists: 'Hidden', local_upload_owner_id: 99 },
      ];
    }
    if (sql.includes('mt.title LIKE ?')) {
      return [];
    }
    throw new Error(`Unexpected SQL: ${sql}`);
  });
  try {
    const midSuggestions = await getLocalSearchSuggestions({ query: 'Midnight', userId: 7, limit: 10 });
    const midTitles = midSuggestions.suggestions.filter((s) => s.kind === 'track').map((s) => s.title);
    assert.equal(midTitles[0], 'Midnight');
    assert.equal(midTitles.length, 4, 'all four Midnight versions must stay separately displayed');
    assert.equal(midSuggestions.did_you_mean, null, 'direct match should not trigger did_you_mean');

    const remixSuggestions = await getLocalSearchSuggestions({ query: 'Midnight Remix', userId: 7 });
    assert.equal(remixSuggestions.suggestions[0].title, 'Midnight (Remix)');

    const cafeSuggestions = await getLocalSearchSuggestions({ query: 'cafe', userId: 7 });
    assert.equal(cafeSuggestions.suggestions[0].title, 'Café');
    assert.equal(cafeSuggestions.did_you_mean, null);
    assert.ok(!JSON.stringify(cafeSuggestions).includes('Café Secret'), 'private upload must not leak to another user');
    assert.ok(!JSON.stringify(cafeSuggestions).includes('local_upload_owner_id'));

    const ownerCafe = await getLocalSearchSuggestions({ query: 'cafe', userId: 99 });
    assert.ok(JSON.stringify(ownerCafe).includes('Café Secret'), 'owner should see their own private upload');
    assert.ok(!JSON.stringify(ownerCafe).includes('local_upload_owner_id'));

    const punctSuggestions = await getLocalSearchSuggestions({ query: 'dont stop', userId: 7 });
    assert.equal(punctSuggestions.suggestions[0].title, "Don't Stop");

    const featSuggestions = await getLocalSearchSuggestions({ query: 'Song ft. Guest', userId: 7 });
    assert.equal(featSuggestions.suggestions[0].title, 'Song (feat. Guest)');

    const tooLongSuggestions = await getLocalSearchSuggestions({ query: 'a'.repeat(101), userId: 7 });
    assert.deepEqual(tooLongSuggestions.suggestions, []);
    assert.equal(tooLongSuggestions.did_you_mean, null);
  } finally {
    resetDsaRegistry();
  }
});

test('catalog search secondary local lookup resolves accent/punctuation/typo queries while strictly preserving per-user ACL', async () => {
  resetDsaRegistry();
  const providerEnvKeys = [
    'SPOTIFY_CLIENT_ID',
    'SPOTIFY_CLIENT_SECRET',
    'SPOTIFY_REDIRECT_URI',
    'SOUNDCLOUD_CLIENT_ID',
    'SOUNDCLOUD_CLIENT_SECRET',
    'SOUNDCLOUD_REDIRECT_URI',
    'SOUNDCLOUD_SCRAPE_ENABLED',
    'YOUTUBE_API_KEY',
  ];
  const prevEnv = {};
  for (const key of providerEnvKeys) {
    prevEnv[key] = process.env[key];
    if (key === 'SOUNDCLOUD_SCRAPE_ENABLED') process.env[key] = 'false';
    else delete process.env[key];
  }

  const userRows = {
    7: [
      {
        master_track_id: 801,
        title: "Don't Stop",
        duration_seconds: 210,
        genre_name: 'Rock',
        album_title: 'Classics',
        cover_art_url: null,
        artist_image_url: null,
        primary_artist_name: 'AC/DC',
        artists: 'AC/DC',
        is_local_upload: 0,
        upload_id: null,
        original_filename: null,
        is_saved: 1,
      },
      {
        master_track_id: 802,
        title: 'Café Søren (Remix)',
        duration_seconds: 195,
        genre_name: 'Electronic',
        album_title: null,
        cover_art_url: null,
        artist_image_url: null,
        primary_artist_name: 'User Seven',
        artists: 'User Seven',
        is_local_upload: 1,
        upload_id: 41,
        original_filename: 'cafe-soren-remix.mp3',
        is_saved: 0,
      },
    ],
    8: [
      {
        master_track_id: 803,
        title: 'Café Private Other',
        duration_seconds: 180,
        genre_name: 'Electronic',
        album_title: null,
        cover_art_url: null,
        artist_image_url: null,
        primary_artist_name: 'User Eight',
        artists: 'User Eight',
        is_local_upload: 1,
        upload_id: 42,
        original_filename: 'other-cafe.mp3',
        is_saved: 0,
      },
    ],
  };

  let secondaryCalls = [];
  const handleQuery = async (sql, params = []) => {
    const q = String(sql).replace(/\s+/g, ' ').trim();
    // Primary SQL returns 0 rows (simulating SQL LIKE failing on punctuation/accents/typos)
    if (q.includes('LEFT JOIN Local_Uploads lu') && q.includes('mt.title LIKE ?')) {
      return [[], []];
    }
    // Bounded secondary local lookup: must bind [userId, userId, 200]
    if (q.includes('LEFT JOIN Local_Uploads lu') && !q.includes('mt.title LIKE ?') && q.includes('mt.is_demo = FALSE')) {
      secondaryCalls.push(params);
      const [savedUid, uploadUid, rowLimit] = params;
      assert.equal(savedUid, uploadUid);
      assert.equal(rowLimit, 200);
      return [userRows[Number(savedUid)] || [], []];
    }
    return [[], []];
  };

  setMockPoolWithActiveUsers(db, { execute: handleQuery, query: handleQuery });
  const user7Token = signToken({ user_id: 7, username: 'u7', role: 'Creator' });
  const user8Token = signToken({ user_id: 8, username: 'u8', role: 'Listener' });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // Punctuation match via secondary lookup
    const punctRes = await fetch(`${baseUrl}/api/catalog/search?q=dont%20stop`, {
      headers: { Authorization: `Bearer ${user7Token}` },
    });
    assert.equal(punctRes.status, 200);
    const punctBody = await punctRes.json();
    assert.equal(punctBody.local_results.length, 1);
    assert.equal(punctBody.local_results[0].master_track_id, 801);
    assert.equal(punctBody.local_results[0].source_scope, 'local');
    assert.equal(punctBody.local_results[0].is_saved, true);
    assert.equal(punctBody.local_results[0].is_local_upload, false);
    assert.equal(punctBody.local_results[0].distance, 0);

    // Accent + non-decomposing Latin match for user 7 never leaks user 8's upload
    const cafeRes = await fetch(`${baseUrl}/api/catalog/search?q=cafe%20soren`, {
      headers: { Authorization: `Bearer ${user7Token}` },
    });
    assert.equal(cafeRes.status, 200);
    const cafeBody = await cafeRes.json();
    assert.equal(cafeBody.local_results.length, 1);
    assert.equal(cafeBody.local_results[0].master_track_id, 802);
    assert.equal(cafeBody.local_results[0].source_scope, 'local_upload');
    assert.equal(cafeBody.local_results[0].is_local_upload, true);
    assert.equal(cafeBody.local_results[0].upload_id, 41);

    // User 8 searching "cafe" only sees user 8's upload, never user 7's
    const user8Res = await fetch(`${baseUrl}/api/catalog/search?q=cafe`, {
      headers: { Authorization: `Bearer ${user8Token}` },
    });
    assert.equal(user8Res.status, 200);
    const user8Body = await user8Res.json();
    assert.deepEqual(user8Body.local_results.map((r) => r.master_track_id), [803]);

    // Anonymous search never executes secondary local lookup and returns empty local_results
    const beforeAnonCalls = secondaryCalls.length;
    const anonRes = await fetch(`${baseUrl}/api/catalog/search?q=cafe`);
    assert.equal(anonRes.status, 200);
    const anonBody = await anonRes.json();
    assert.deepEqual(anonBody.local_results, []);
    assert.equal(secondaryCalls.length, beforeAnonCalls);

    // Query > 100 chars still returns 400
    const longRes = await fetch(`${baseUrl}/api/catalog/search?q=${'x'.repeat(101)}`, {
      headers: { Authorization: `Bearer ${user7Token}` },
    });
    assert.equal(longRes.status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    resetDsaRegistry();
    for (const key of providerEnvKeys) {
      if (prevEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevEnv[key];
    }
  }
});
