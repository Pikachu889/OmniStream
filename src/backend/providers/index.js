const spotifyAdapter = require('./spotifyAdapter');
const youtubeAdapter = require('./youtubeAdapter');
const soundcloudAdapter = require('./soundcloudAdapter');
const { ProviderError, normalizeProviderTrack, normalizeArtworkUrl } = require('./baseAdapter');

const ADAPTERS = {
  Spotify: spotifyAdapter,
  YouTube: youtubeAdapter,
  SoundCloud: soundcloudAdapter,
};

function getProviderAdapter(platform) {
  return ADAPTERS[platform] || null;
}

function getProviderStatusSummary() {
  return Object.fromEntries(
    Object.entries(ADAPTERS).map(([name, adapter]) => [
      name,
      { configured: adapter.isConfigured() },
    ])
  );
}

module.exports = {
  ADAPTERS,
  ProviderError,
  normalizeProviderTrack,
  normalizeArtworkUrl,
  getProviderAdapter,
  getProviderStatusSummary,
};
