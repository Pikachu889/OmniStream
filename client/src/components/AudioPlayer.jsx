import { useEffect, useState } from 'react';
import { createStreamTicket, resolveApiUrl } from '../api';
import ProviderMark, { providerLabel } from './ui/ProviderMark';
import { AlertIcon, CloseIcon, ExternalIcon, SignalMark } from './ui/Icons';
import { displayArtists } from '../lib/format';

function LocalAudio({ src }) {
  return (
    <div className="audio-frame">
      <audio controls preload="metadata" src={src}>
        Your browser can&apos;t play this audio file.
      </audio>
    </div>
  );
}

function ProviderEmbed({ track, stream, large = false }) {
  const title = track?.title || 'Selected track';
  const valid = Boolean(stream?.embed_url) && stream?.embed_valid !== false;
  if (!valid) return null;

  if (stream.platform === 'YouTube') {
    return (
      <div className={`embed-frame ${large ? 'video-frame-stage' : 'video-frame'}`}>
        <iframe
          title={`YouTube player for ${title}`}
          src={stream.embed_url}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
          allowFullScreen
        />
      </div>
    );
  }

  if (stream.platform === 'Spotify') {
    return (
      <div className={`embed-frame ${large ? 'spotify-frame-stage' : 'spotify-frame'}`}>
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
      <div className={`embed-frame ${large ? 'soundcloud-frame-stage' : 'soundcloud-frame'}`}>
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

export default function AudioPlayer({
  track,
  stream,
  loading,
  error,
  preferredPlatform,
  onChangePlatform,
  authToken,
}) {
  const [localAudioSrc, setLocalAudioSrc] = useState(null);
  const [localNotice, setLocalNotice] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [youtubeEmbedHidden, setYoutubeEmbedHidden] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLocalAudioSrc(null);
    setLocalNotice('');

    if (!track || stream?.platform !== 'Local_Upload' || !stream?.stream_uri) {
      return undefined;
    }

    const uploadMatch = stream.stream_uri.match(/^\/api\/uploads\/(\d+)\/stream$/);
    if (!uploadMatch) {
      setLocalAudioSrc(resolveApiUrl(stream.stream_uri));
      return undefined;
    }

    if (!authToken) {
      setLocalNotice('Sign in to stream this upload from your library.');
      return undefined;
    }

    createStreamTicket(uploadMatch[1], authToken)
      .then((res) => {
        if (!cancelled && res?.ticket) {
          setLocalAudioSrc(
            `${resolveApiUrl(stream.stream_uri)}?ticket=${encodeURIComponent(res.ticket)}`
          );
        } else if (!cancelled) {
          setLocalNotice('A temporary stream key could not be created for this upload.');
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLocalNotice(err.message || 'This upload could not be prepared for playback.');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [track, stream?.platform, stream?.stream_uri, authToken]);

  useEffect(() => {
    if (!expanded) return undefined;
    function handleKeyDown(event) {
      if (event.key === 'Escape') setExpanded(false);
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [expanded]);

  useEffect(() => {
    if (!track) setExpanded(false);
  }, [track]);

  useEffect(() => {
    setYoutubeEmbedHidden(false);
  }, [track?.master_track_id, track?.track_id, track?.title, stream?.platform, stream?.embed_url]);

  const platform = stream?.platform || '';
  const isLocal = platform === 'Local_Upload';
  const hasEmbed = Boolean(stream?.embed_url) && stream?.embed_valid !== false;
  const openUrl =
    stream?.canonical_url ||
    (stream?.stream_uri?.startsWith('http') ? stream.stream_uri : null);
  const artists = displayArtists(track?.artists);

  let statusText = 'Choose a track to find its source.';
  let statusTone = '';
  if (track) {
    if (loading) {
      statusText = 'Finding a source…';
    } else if (error) {
      statusText = error;
      statusTone = 'is-error';
    } else if (!stream) {
      statusText = 'No source resolved yet.';
      statusTone = 'is-warn';
    } else if (isLocal) {
      statusText = localAudioSrc
        ? 'Your upload is ready in the player.'
        : localNotice || 'Preparing your upload…';
      if (!localAudioSrc) statusTone = 'is-warn';
    } else if (hasEmbed) {
      statusText = stream.fallback_triggered
        ? 'Ready in the provider player from an alternate source.'
        : `Ready in the ${providerLabel(platform)} player.`;
    } else {
      statusText = 'This source has no in-room player.';
      statusTone = 'is-warn';
    }
  }

  const stageBody = (() => {
    if (!track) {
      return <p className="player-stage-note">Select a track to open its listening stage.</p>;
    }
    if (loading) {
      return (
        <div className="stage-loading" role="status" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          Resolving a source for this track…
        </div>
      );
    }
    if (error) {
      return (
        <div role="alert" className="alert alert-error">
          {error}
        </div>
      );
    }
    if (!stream) {
      return (
        <p className="player-stage-note">
          No source has been resolved for this track yet.
        </p>
      );
    }
    if (isLocal) {
      if (localAudioSrc) return <LocalAudio src={localAudioSrc} />;
      return (
        <div className="alert alert-warn" role="status">
          {localNotice || 'Preparing this upload…'}
        </div>
      );
    }
    if (hasEmbed) return <ProviderEmbed track={track} stream={stream} large />;
    return <UnavailableEmbed track={track} openUrl={openUrl} platform={platform} />;
  })();

  return (
    <section className={`player-dock ${track ? '' : 'is-idle'}`.trim()} aria-label="Now playing">
      {expanded && track && (
        <div className="player-stage-shell" id="player-stage">
          <div className="shell-width player-stage-panel">
            <div className="player-stage-main">
              <div className="player-stage-identity">
                {platform && <ProviderMark platform={platform} />}
                {stream?.fallback_triggered && (
                  <span className="badge badge-demo">Alternate source</span>
                )}
              </div>
              <h2 className="player-stage-title mt-2">{track.title}</h2>
              <p className="player-stage-artist">
                {artists}
                {track.album_title ? ` · ${track.album_title}` : ''}
              </p>
              <div className="mt-4">{stageBody}</div>
            </div>

            <div className="player-stage-side">
              <p className="player-stage-note">
                Playback stays inside the provider&apos;s own player. OmniStream
                resolves the source and never re-hosts provider audio.
              </p>
              {isLocal && (
                <p className="player-stage-note">
                  Local uploads stream securely from your authenticated library.
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                {openUrl && (
                  <a
                    href={openUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="btn btn-secondary btn-sm"
                  >
                    Open on {providerLabel(platform) || 'provider'}
                    <ExternalIcon />
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => setExpanded(false)}
                  className="btn btn-ghost btn-sm"
                >
                  Collapse stage
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="shell-width">
        <div className="player-inner">
          <div className="player-identity">
            <span className="player-glyph" aria-hidden="true">
              <SignalMark size={18} />
            </span>
            <div className="min-w-0">
              <div className="player-title-line">
                <span className="player-title">{track?.title || 'No track selected'}</span>
                {track && platform && <span className="badge badge-muted">{providerLabel(platform)}</span>}
              </div>
              <p className="player-sub">
                {track ? artists : 'Search for a track to get started.'}
              </p>
              <p className={`player-status ${statusTone}`.trim()} aria-live="polite">{statusText}</p>
            </div>
          </div>

          <div className="player-stage">
            {track && !expanded && !loading && !error && stream && (
              isLocal ? (
                localAudioSrc ? (
                  <LocalAudio src={localAudioSrc} />
                ) : (
                  <span className="player-status is-warn">{localNotice || 'Preparing upload…'}</span>
                )
              ) : hasEmbed ? (
                platform === 'YouTube' ? (
                  youtubeEmbedHidden ? (
                    <div className="player-video-dismissed">
                      <span>YouTube player hidden</span>
                      <button
                        type="button"
                        onClick={() => setYoutubeEmbedHidden(false)}
                        className="btn btn-secondary btn-sm"
                      >
                        Show video
                      </button>
                    </div>
                  ) : (
                    <div className="player-inline-video">
                      <ProviderEmbed track={track} stream={stream} />
                      <button
                        type="button"
                        onClick={() => setYoutubeEmbedHidden(true)}
                        className="player-inline-video-close"
                        aria-label="Close YouTube player"
                        title="Close YouTube player"
                      >
                        <CloseIcon width={16} height={16} />
                      </button>
                    </div>
                  )
                ) : (
                  <ProviderEmbed track={track} stream={stream} />
                )
              ) : (
                <UnavailableEmbed track={track} openUrl={openUrl} platform={platform} />
              )
            )}
            {track && !expanded && !loading && !error && stream && hasEmbed && platform === 'YouTube' && (
              <span className="player-video-note">
                Video is playing in the listening stage.
              </span>
            )}
          </div>

          <div className="player-controls">
            <div className="player-source">
              <label htmlFor="preferred-platform" className="player-source-label">
                Source
              </label>
              <select
                id="preferred-platform"
                value={preferredPlatform}
                onChange={(event) => onChangePlatform(event.target.value)}
                className="field"
                disabled={!track}
              >
                <option value="">Auto</option>
                <option value="Spotify">Spotify</option>
                <option value="YouTube">YouTube</option>
                <option value="SoundCloud">SoundCloud</option>
                <option value="Local_Upload">Local upload</option>
              </select>
            </div>

            {error && preferredPlatform && (
              <button
                type="button"
                onClick={() => onChangePlatform('')}
                className="btn btn-secondary btn-sm"
              >
                Use Auto source
              </button>
            )}

            {openUrl && (
              <a
                href={openUrl}
                target="_blank"
                rel="noreferrer"
                className="btn btn-secondary btn-sm"
                aria-label={`Open this track on ${providerLabel(platform) || 'the provider'}`}
              >
                Open
                <ExternalIcon />
              </a>
            )}

            {track && (
              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                className="btn btn-ghost btn-sm"
                aria-expanded={expanded}
                aria-controls="player-stage"
              >
                {expanded ? 'Collapse' : 'Expand stage'}
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
