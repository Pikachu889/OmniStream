const {
  getProviderAdapter,
} = require('../providers');
const spotifyAdapter = require('../providers/spotifyAdapter');
const youtubeAdapter = require('../providers/youtubeAdapter');
const soundcloudAdapter = require('../providers/soundcloudAdapter');

const MIN_FALLBACK_CONFIDENCE = 85.0;

function buildPlaybackMetadata(resolved) {
  const { platform, external_track_id, stream_uri } = resolved;

  if (platform === 'Spotify') {
    const id = spotifyAdapter.extractSpotifyTrackId(external_track_id, stream_uri);
    return {
      adapter_type: 'spotify_embed',
      canonical_url: id ? `https://open.spotify.com/track/${id}` : null,
      embed_url: id ? `https://open.spotify.com/embed/track/${id}` : null,
      embed_valid: Boolean(id),
    };
  }

  if (platform === 'YouTube') {
    const id = youtubeAdapter.extractYouTubeVideoId(external_track_id, stream_uri);
    return {
      adapter_type: 'youtube_iframe',
      canonical_url: id ? `https://www.youtube.com/watch?v=${id}` : null,
      embed_url: id ? `https://www.youtube.com/embed/${id}` : null,
      embed_valid: Boolean(id),
    };
  }

  if (platform === 'SoundCloud') {
    const url = soundcloudAdapter.extractSoundCloudUrl(stream_uri);
    return {
      adapter_type: 'soundcloud_widget',
      canonical_url: url,
      embed_url: url
        ? `https://w.soundcloud.com/player/?url=${encodeURIComponent(url)}&color=%2310b981&auto_play=false`
        : null,
      embed_valid: Boolean(url),
    };
  }

  // Local_Upload
  return {
    adapter_type: 'html5_audio',
    canonical_url: stream_uri || null,
    embed_url: null,
    embed_valid: Boolean(stream_uri),
  };
}

async function verifyPlatformSourceRow(sourceRow) {
  if (sourceRow.platform === 'Local_Upload') {
    const playable = Boolean(sourceRow.stream_uri);
    return {
      source_id: sourceRow.source_id,
      platform: 'Local_Upload',
      playable,
      reason: playable ? 'Local upload URI present' : 'Missing local stream URI',
      canonical_url: sourceRow.stream_uri || null,
      embed_url: null,
      checked_at: new Date().toISOString(),
    };
  }

  const adapter = getProviderAdapter(sourceRow.platform);
  if (!adapter || typeof adapter.verifySource !== 'function') {
    return {
      source_id: sourceRow.source_id,
      platform: sourceRow.platform,
      playable: false,
      reason: 'Unsupported provider',
      canonical_url: null,
      embed_url: null,
      checked_at: new Date().toISOString(),
    };
  }

  const verification = await adapter.verifySource(
    sourceRow.external_track_id,
    sourceRow.stream_uri
  );
  return {
    source_id: sourceRow.source_id,
    platform: sourceRow.platform,
    ...verification,
  };
}

module.exports = {
  MIN_FALLBACK_CONFIDENCE,
  buildPlaybackMetadata,
  verifyPlatformSourceRow,
};
