import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apiErrorText,
  isProviderOAuthMessage,
  providerMessageOrigins,
} from '../src/lib/providerMessages.js';

test('OAuth completion messages are accepted from the API origin and frontend origin only', () => {
  const origins = providerMessageOrigins(
    'https://api.omnistream.example/',
    'https://omnistream.vercel.app'
  );
  assert.equal(origins.has('https://api.omnistream.example'), true);
  assert.equal(origins.has('https://omnistream.vercel.app'), true);
  assert.equal(origins.has('https://evil.example'), false);

  assert.equal(isProviderOAuthMessage({
    origin: 'https://api.omnistream.example',
    data: { type: 'omnistream:provider-connected', platform: 'Spotify' },
  }, origins), true);
  assert.equal(isProviderOAuthMessage({
    origin: 'https://omnistream.vercel.app',
    data: { type: 'omnistream:provider-error', platform: 'YouTube', message: 'x' },
  }, origins), true);
  assert.equal(isProviderOAuthMessage({
    origin: 'https://evil.example',
    data: { type: 'omnistream:provider-connected', platform: 'Spotify' },
  }, origins), false);
  assert.equal(isProviderOAuthMessage({
    origin: 'https://api.omnistream.example',
    data: { type: 'omnistream:provider-connected', platform: 'Unknown' },
  }, origins), false);
});

test('provider API errors append recovery guidance once', () => {
  assert.equal(
    apiErrorText({ message: 'Spotify denied access.', recovery: 'Reconnect Spotify.' }, 'Fallback'),
    'Spotify denied access. Reconnect Spotify.'
  );
  assert.equal(
    apiErrorText({ message: 'Already includes guidance. Reconnect Spotify.', recovery: 'Reconnect Spotify.' }, 'Fallback'),
    'Already includes guidance. Reconnect Spotify.'
  );
  assert.equal(apiErrorText(new Error('Plain failure'), 'Fallback'), 'Plain failure');
});
