import test from 'node:test';
import assert from 'node:assert/strict';
import { buildArtistDiscographies } from '../src/lib/artists.js';

test('buildArtistDiscographies groups tracks by artist and prioritizes playable/count', () => {
  const starters = [
    {
      title: 'Need 2',
      artists: 'Pinegrove',
      artwork_url: 'https://i.ytimg.com/vi/ZzdbigKn6Nw/hqdefault.jpg',
      sources: [{ platform: 'Spotify', external_id: '1' }],
    },
  ];
  const library = [
    { master_track_id: 1, title: 'Song A', artists: 'Pinegrove', genre_name: 'Indie', available_sources: 1, is_demo: false },
    { master_track_id: 2, title: 'Song B', artists: 'Artist X, Artist Y', genre_name: 'Synth', available_sources: 0, is_demo: true },
  ];

  const artists = buildArtistDiscographies(library, starters);
  assert.equal(artists[0].name, 'Pinegrove');
  assert.equal(artists[0].trackCount, 2);
  assert.equal(artists[0].artwork_url, 'https://i.ytimg.com/vi/ZzdbigKn6Nw/hqdefault.jpg');
  assert.equal(artists.length, 3);
});
