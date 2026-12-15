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

test('buildArtistDiscographies uses artist images and album covers while ignoring placeholder URLs', () => {
  const library = [
    {
      master_track_id: 1,
      title: 'Song A',
      artists: 'Artist One',
      primary_artist_name: 'Artist One',
      artist_image_url: 'https://img.example/artist-one.jpg',
      cover_art_url: 'https://img.example/album-one.jpg',
      genre_name: 'Indie',
      available_sources: 1,
      is_demo: false,
    },
    {
      master_track_id: 2,
      title: 'Song B',
      artists: 'Artist Two',
      primary_artist_name: 'Artist Two',
      artist_image_url: 'https://cdn.omnistream.local/artists/2.jpg',
      cover_art_url: 'https://cdn.omnistream.local/albums/2.jpg',
      genre_name: 'Synth',
      available_sources: 1,
      is_demo: false,
    },
    {
      master_track_id: 3,
      title: 'Song C',
      artists: 'Artist One, Artist Two',
      primary_artist_name: 'Artist One',
      artist_image_url: 'https://img.example/artist-one.jpg',
      cover_art_url: 'https://img.example/album-three.jpg',
      genre_name: 'Indie',
      available_sources: 1,
      is_demo: false,
    },
  ];

  const artists = buildArtistDiscographies(library, []);
  const one = artists.find((entry) => entry.name === 'Artist One');
  const two = artists.find((entry) => entry.name === 'Artist Two');
  assert.equal(one.artwork_url, 'https://img.example/artist-one.jpg');
  assert.equal(two.artwork_url, 'https://img.example/album-three.jpg');
});
