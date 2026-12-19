const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const { setMockPoolWithActiveUsers } = require('./helpers/mockPool');
const app = require('../../src/backend/app');
const { signToken } = require('../../src/backend/middleware/auth');
const { resetDsaRegistry } = require('../../src/backend/services/dsaRegistry');

const PROVIDER_ENV_KEYS = [
  'SPOTIFY_CLIENT_ID',
  'SPOTIFY_CLIENT_SECRET',
  'SPOTIFY_REDIRECT_URI',
  'SOUNDCLOUD_CLIENT_ID',
  'SOUNDCLOUD_CLIENT_SECRET',
  'SOUNDCLOUD_REDIRECT_URI',
  'SOUNDCLOUD_SCRAPE_ENABLED',
  'YOUTUBE_API_KEY',
];

function withoutProviderConfig() {
  const previous = {};
  for (const key of PROVIDER_ENV_KEYS) {
    previous[key] = process.env[key];
    if (key === 'SOUNDCLOUD_SCRAPE_ENABLED') process.env[key] = 'false';
    else delete process.env[key];
  }
  return () => {
    for (const key of PROVIDER_ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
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

test('Phase 15: catalog search includes only the signed-in user\'s own uploaded tracks', async () => {
  resetDsaRegistry();
  const restoreEnv = withoutProviderConfig();

  const uploads = [
    {
      upload_id: 11,
      owner_id: 7,
      master_track_id: 501,
      title: 'Private Demo',
      original_filename: 'private-demo.mp3',
      duration_seconds: 125,
      genre_name: 'Electronic',
      artists: null,
    },
    {
      upload_id: 12,
      owner_id: 8,
      master_track_id: 502,
      title: 'Other Private Demo',
      original_filename: 'other-private.mp3',
      duration_seconds: 140,
      genre_name: 'Electronic',
      artists: null,
    },
  ];
  const savedTracks = [
    {
      user_id: 7,
      master_track_id: 601,
      title: 'Shared Saved Song',
      duration_seconds: 200,
      genre_name: 'Indie Rock',
      artists: 'Saved Artist',
      cover_art_url: 'https://img.example/saved.jpg',
      artist_image_url: 'https://img.example/artist.jpg',
      primary_artist_name: 'Saved Artist',
    },
  ];
  let lastLocalParams = null;

  const handleQuery = async (sql, params = []) => {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.includes('LEFT JOIN Local_Uploads lu') && q.includes('mt.title LIKE ?')) {
      lastLocalParams = params;
      const [savedUserId, uploadOwnerId, savedLike, , uploadLike] = params;
      const savedTerm = String(savedLike || '').replace(/%/g, '').toLowerCase();
      const uploadTerm = String(uploadLike || '').replace(/%/g, '').toLowerCase();
      const rows = [];

      for (const track of savedTracks) {
        if (
          track.user_id === savedUserId &&
          track.title.toLowerCase().includes(savedTerm)
        ) {
          rows.push({
            master_track_id: track.master_track_id,
            title: track.title,
            duration_seconds: track.duration_seconds,
            genre_name: track.genre_name,
            artists: track.artists,
            cover_art_url: track.cover_art_url,
            artist_image_url: track.artist_image_url,
            primary_artist_name: track.primary_artist_name,
            is_local_upload: 0,
            upload_id: null,
            original_filename: null,
            is_saved: 1,
          });
        }
      }

      for (const upload of uploads) {
        if (
          upload.owner_id === uploadOwnerId &&
          (upload.title.toLowerCase().includes(uploadTerm) ||
            upload.original_filename.toLowerCase().includes(uploadTerm))
        ) {
          rows.push({
            master_track_id: upload.master_track_id,
            title: upload.title,
            duration_seconds: upload.duration_seconds,
            genre_name: upload.genre_name,
            artists: upload.artists,
            cover_art_url: null,
            artist_image_url: null,
            primary_artist_name: null,
            is_local_upload: 1,
            upload_id: upload.upload_id,
            original_filename: upload.original_filename,
            is_saved: 0,
          });
        }
      }

      return [rows.slice(0, params[5]), []];
    }
    return [[], []];
  };
  setMockPoolWithActiveUsers(db, { execute: handleQuery, query: handleQuery });

  const ownerToken = signToken({ user_id: 7, username: 'owner', role: 'Creator' });
  const otherToken = signToken({ user_id: 8, username: 'other', role: 'Listener' });

  try {
    await withServer(async (baseUrl) => {
      const anonymous = await fetch(`${baseUrl}/api/catalog/search?q=Private`);
      assert.equal(anonymous.status, 200);
      const anonymousBody = await anonymous.json();
      assert.deepEqual(anonymousBody.local_results, []);

      const ownerRes = await fetch(`${baseUrl}/api/catalog/search?q=Private`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      assert.equal(ownerRes.status, 200);
      const ownerBody = await ownerRes.json();
      assert.equal(lastLocalParams[0], 7, 'saved search must scope to the authenticated user');
      assert.equal(lastLocalParams[1], 7, 'local upload query must bind the authenticated owner id');
      const ownerUpload = ownerBody.local_results.find((item) => item.master_track_id === 501);
      assert.ok(ownerUpload, 'signed-in owner must see their own uploaded track');
      assert.equal(ownerUpload.source_scope, 'local_upload');
      assert.equal(ownerUpload.is_local_upload, true);
      assert.equal(ownerUpload.upload_id, 11);
      assert.equal(ownerUpload.original_filename, 'private-demo.mp3');
      assert.equal(
        ownerBody.local_results.some((item) => item.master_track_id === 502),
        false,
        'another user\'s upload must never leak into search results'
      );

      const otherRes = await fetch(`${baseUrl}/api/catalog/search?q=Private`, {
        headers: { Authorization: `Bearer ${otherToken}` },
      });
      const otherBody = await otherRes.json();
      assert.equal(lastLocalParams[1], 8);
      assert.equal(
        otherBody.local_results.some((item) => item.master_track_id === 501),
        false,
        'user 8 must not see user 7\'s private upload'
      );
      const otherUpload = otherBody.local_results.find((item) => item.master_track_id === 502);
      assert.ok(otherUpload);
      assert.equal(otherUpload.source_scope, 'local_upload');

      const crossUserQuery = await fetch(`${baseUrl}/api/catalog/search?q=private-demo.mp3`, {
        headers: { Authorization: `Bearer ${otherToken}` },
      });
      const crossUserBody = await crossUserQuery.json();
      assert.equal(
        crossUserBody.local_results.some((item) => item.master_track_id === 501),
        false,
        'filename search must not expose another user\'s upload'
      );

      const savedRes = await fetch(`${baseUrl}/api/catalog/search?q=Shared`, {
        headers: { Authorization: `Bearer ${ownerToken}` },
      });
      const savedBody = await savedRes.json();
      const saved = savedBody.local_results.find((item) => item.master_track_id === 601);
      assert.ok(saved);
      assert.equal(saved.source_scope, 'local');
      assert.equal(saved.is_local_upload, false);
      assert.equal(saved.cover_art_url, 'https://img.example/saved.jpg');
      assert.equal(saved.artist_image_url, 'https://img.example/artist.jpg');
    });
  } finally {
    restoreEnv();
  }
});

test('Phase 15: legacy search filters other users\' uploads from trie and DB results', async () => {
  resetDsaRegistry();

  const handleQuery = async (sql) => {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.includes('FROM Master_Tracks mt') && !q.includes('LIKE ?')) {
      return [
        [
          {
            master_track_id: 701,
            title: 'Private Recording',
            duration_seconds: 60,
            genre_name: 'Ambient',
            artists: '',
            local_upload_owner_id: 7,
          },
          {
            master_track_id: 702,
            title: 'Public Recording',
            duration_seconds: 90,
            genre_name: 'Ambient',
            artists: 'Public Artist',
            local_upload_owner_id: null,
          },
        ],
        [],
      ];
    }
    return [[], []];
  };
  setMockPoolWithActiveUsers(db, { execute: handleQuery, query: handleQuery });

  const ownerToken = signToken({ user_id: 7, username: 'owner', role: 'Creator' });
  const otherToken = signToken({ user_id: 8, username: 'other', role: 'Listener' });

  await withServer(async (baseUrl) => {
    const anonymous = await (await fetch(`${baseUrl}/api/search?q=Private`)).json();
    assert.equal(
      anonymous.suggestions.some((item) => item.master_track_id === 701),
      false,
      'anonymous search must not expose uploaded tracks'
    );

    const other = await (await fetch(`${baseUrl}/api/search?q=Private`, {
      headers: { Authorization: `Bearer ${otherToken}` },
    })).json();
    assert.equal(
      other.suggestions.some((item) => item.master_track_id === 701),
      false,
      'other users must not see the uploaded track'
    );

    const owner = await (await fetch(`${baseUrl}/api/search?q=Private`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    })).json();
    const own = owner.suggestions.find((item) => item.master_track_id === 701);
    assert.ok(own, 'owner should still find their own upload');
    assert.equal(Object.prototype.hasOwnProperty.call(own, 'local_upload_owner_id'), false);
  });
});

test('Phase 15: playlist and saved-track APIs expose album and artist artwork', async () => {
  const queries = [];
  const handleQuery = async (sql) => {
    const q = sql.replace(/\s+/g, ' ').trim();
    queries.push(q);
    if (q.includes('FROM Playlists p')) {
      return [[{
        playlist_id: 1,
        owner_id: 1,
        owner_username: 'owner',
        user_permission: 'Owner',
        title: 'Made For Your Room',
        playlist_type: 'Standard',
        is_public: 1,
        track_count: 1,
        total_duration_seconds: 200,
        cover_art_url: 'https://img.example/room.jpg',
      }], []];
    }
    if (q.includes('WHERE playlist_id = ?') && q.includes('FROM Playlists')) {
      return [[{
        playlist_id: 1,
        owner_id: 1,
        title: 'Made For Your Room',
        playlist_type: 'Standard',
        is_public: 1,
        track_count: 1,
        total_duration_seconds: 200,
      }], []];
    }
    if (q.includes('FROM Playlist_Tracks pt') && q.includes('WHERE pt.playlist_id = ?')) {
      return [[{
        order_index: 1,
        master_track_id: 5,
        title: 'Artwork Track',
        duration_seconds: 200,
        genre_name: 'Indie',
        album_title: 'Artwork Album',
        cover_art_url: 'https://img.example/album.jpg',
        artist_image_url: 'https://img.example/artist.jpg',
        primary_artist_name: 'Artist One',
        artists: 'Artist One',
      }], []];
    }
    if (q.includes('is_saved') && q.includes('FROM Master_Tracks mt')) {
      return [[{
        master_track_id: 5,
        title: 'Artwork Track',
        duration_seconds: 200,
        genre_name: 'Indie',
        album_title: 'Artwork Album',
        cover_art_url: 'https://img.example/album.jpg',
        artist_image_url: 'https://img.example/artist.jpg',
        primary_artist_name: 'Artist One',
        artists: 'Artist One',
        available_sources: 1,
        is_saved: 1,
      }], []];
    }
    return [[], []];
  };
  setMockPoolWithActiveUsers(db, { execute: handleQuery, query: handleQuery });

  const token = signToken({ user_id: 1, username: 'owner', role: 'Creator' });

  await withServer(async (baseUrl) => {
    const listRes = await fetch(`${baseUrl}/api/playlists`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.playlists[0].cover_art_url, 'https://img.example/room.jpg');
    assert.ok(queries.some((q) => q.includes('FROM Playlists p') && q.includes('COALESCE(al.cover_art_url, mt.artwork_url)')));

    const detailRes = await fetch(`${baseUrl}/api/playlists/1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(detailRes.status, 200);
    const detailBody = await detailRes.json();
    assert.equal(detailBody.cover_art_url, 'https://img.example/album.jpg');
    assert.equal(detailBody.tracks[0].cover_art_url, 'https://img.example/album.jpg');
    assert.equal(detailBody.tracks[0].album_title, 'Artwork Album');
    assert.ok(queries.some((q) => q.includes('FROM Playlist_Tracks pt') && q.includes('WHERE pt.playlist_id = ?') && q.includes('MAX(al.cover_art_url)') && q.includes('MAX(mt.artwork_url)')));
    assert.ok(queries.some((q) => q.includes('a.image_url') && q.includes('Track_Artists ta')));

    const savedRes = await fetch(`${baseUrl}/api/tracks/saved`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(savedRes.status, 200);
    const savedBody = await savedRes.json();
    assert.equal(savedBody.tracks[0].cover_art_url, 'https://img.example/album.jpg');
    assert.equal(savedBody.tracks[0].artist_image_url, 'https://img.example/artist.jpg');
    assert.equal(savedBody.tracks[0].primary_artist_name, 'Artist One');
    assert.ok(queries.some((q) => q.includes('is_saved') && q.includes('a.image_url')));
  });
});
