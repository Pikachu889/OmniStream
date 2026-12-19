import test from 'node:test';
import assert from 'node:assert/strict';
import { isPlayableArtistSearchResult } from '../../client/src/lib/artistSearch.js';

test('matches playable Spotify tracks by credited artist, ignoring case and accents', () => {
  assert.equal(isPlayableArtistSearchResult({
    provider: 'Spotify',
    playable: true,
    artists: ['B\u00e1yaan'],
  }, 'Bayaan'), true);
});

test('does not treat an unrelated Spotify song as a selected-artist match', () => {
  assert.equal(isPlayableArtistSearchResult({
    provider: 'Spotify',
    playable: true,
    title: 'Darci',
    artists: ['Another Artist'],
  }, 'Darci'), false);
});

test('matches YouTube tracks when the selected artist appears in the title', () => {
  assert.equal(isPlayableArtistSearchResult({
    provider: 'YouTube',
    playable: true,
    title: 'HEALTH - Ashamed (Official Music Video)',
    artists: ['Loma Vista Recordings'],
  }, 'HEALTH'), true);
});

test('rejects unrelated or unplayable YouTube results', () => {
  assert.equal(isPlayableArtistSearchResult({
    provider: 'YouTube',
    playable: true,
    title: 'A different song',
    artists: ['Another Artist'],
  }, 'Darci'), false);
  assert.equal(isPlayableArtistSearchResult({
    provider: 'Spotify',
    playable: false,
    artists: ['Darci'],
  }, 'Darci'), false);
});
