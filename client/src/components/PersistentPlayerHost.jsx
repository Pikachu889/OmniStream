import { providerLabel } from './ui/ProviderMark';
import { AlertIcon, MusicIcon } from './ui/Icons';

function LocalAudio({ src, onEnded, onPlaybackStateChange }) {
  return (
    <div className="audio-frame">
      <audio
        controls
        preload="metadata"
        src={src}
        onEnded={onEnded}
        onPlay={() => onPlaybackStateChange?.(true)}
        onPause={() => onPlaybackStateChange?.(false)}
      >
        Your browser can&apos;t play this audio file.
      </audio>
    </div>
  );
}

function ProviderEmbed({ track, stream }) {
  const title = track?.title || 'Selected track';
  const valid = Boolean(stream?.embed_url) && stream?.embed_valid !== false;
  if (!valid) return null;

  if (stream.platform === 'YouTube') {
    return (
      <>
        <div className="embed-frame video-frame">
          <iframe
            title={`YouTube player for ${title}`}
            src={`${stream.embed_url}${stream.embed_url.includes('?') ? '&' : '?'}enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}`}
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowFullScreen
          />
        </div>
        <p className="video-narrow-note">
          Video embed hidden at narrow viewport width. Use “Open on YouTube” below to watch there.
        </p>
      </>
    );
  }

  if (stream.platform === 'Spotify') {
    return (
      <div className="embed-frame spotify-frame">
        <iframe
          title={`Spotify player for ${title}`}
          src={stream.embed_url}
          allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
        />
      </div>
    );
  }

  if (stream.platform === 'SoundCloud') {
    return (
      <div className="embed-frame soundcloud-frame">
        <iframe
          title={`SoundCloud player for ${title}`}
          src={stream.embed_url}
          allow="autoplay"
        />
      </div>
    );
  }

  return null;
}

function UnavailableEmbed({ track, openUrl, platform }) {
  const reason = track?.is_demo
    ? 'This is a demo track, so there is no public provider preview to load.'
    : 'The selected source did not return a playable preview for this track.';

  return (
    <div className="embed-unavailable" role="status">
      <span className="embed-unavailable-icon" aria-hidden="true">
        <AlertIcon width={15} height={15} />
      </span>
      <span>
        <span className="embed-unavailable-title block">No in-room player for this source</span>
        <span className="embed-unavailable-text block">
          {reason}
          {openUrl ? ` Use “Open on ${providerLabel(platform) || 'provider'}” to listen there.` : ''}
        </span>
      </span>
    </div>
  );
}

export default function PersistentPlayerHost({
  track,
  stream,
  loading,
  error,
  localAudioSrc,
  localNotice,
  preferredPlatform,
  onUseAutoSource,
  onTrackEnded,
  onPlaybackStateChange,
}) {
  if (!track) {
    return (
      <div className="state-block">
        <span className="state-icon">
          <MusicIcon />
        </span>
        <p className="state-text">
          Select a track from Home, Library, Search, or a Playlist to load its source player.
        </p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-4 text-xs text-muted" role="status" aria-live="polite">
        <span className="spinner" aria-hidden="true" />
        Resolving a source for this track…
      </div>
    );
  }

  if (error) {
    return (
      <div className="persistent-host">
        <div role="alert" className="alert alert-error">
          {error}
        </div>
        {preferredPlatform && (
          <div>
            <button type="button" onClick={onUseAutoSource} className="btn btn-secondary btn-sm">
              Use Auto source
            </button>
          </div>
        )}
      </div>
    );
  }

  if (!stream) {
    return (
      <p className="text-xs text-muted">No source has been resolved for this track yet.</p>
    );
  }

  const platform = stream.platform || '';
  const isLocal = platform === 'Local_Upload';
  const hasEmbed = Boolean(stream.embed_url) && stream.embed_valid !== false;
  const openUrl =
    stream.canonical_url ||
    (stream.stream_uri?.startsWith('http') ? stream.stream_uri : null);

  // Key on source identity so unrelated layout toggles never remount the iframe or <audio>
  const mediaKey = `${track.master_track_id || track.external_id || track.title}:${platform}:${stream.embed_url || stream.stream_uri || ''}`;

  return (
    <div className="persistent-host" key={mediaKey}>
      {isLocal ? (
        localAudioSrc ? (
          <LocalAudio
            src={localAudioSrc}
            onEnded={onTrackEnded}
            onPlaybackStateChange={onPlaybackStateChange}
          />
        ) : (
          <div className="alert alert-warn" role="status">
            {localNotice || 'Preparing this upload…'}
          </div>
        )
      ) : hasEmbed ? (
        <ProviderEmbed track={track} stream={stream} />
      ) : (
        <UnavailableEmbed track={track} openUrl={openUrl} platform={platform} />
      )}
    </div>
  );
}
