import { useEffect, useRef, useState } from 'react';
import { providerLabel } from './ui/ProviderMark';
import { AlertIcon, MusicIcon } from './ui/Icons';

let spotifyApiPromise;
let youtubeApiPromise;
let soundCloudApiPromise;

function loadSpotifyIframeApi() {
  if (window.__omniSpotifyIframeApi) return Promise.resolve(window.__omniSpotifyIframeApi);
  if (spotifyApiPromise) return spotifyApiPromise;

  spotifyApiPromise = new Promise((resolve, reject) => {
    const previousCallback = window.onSpotifyIframeApiReady;
    window.onSpotifyIframeApiReady = (api) => {
      window.__omniSpotifyIframeApi = api;
      previousCallback?.(api);
      resolve(api);
    };

    let script = document.querySelector('script[src="https://open.spotify.com/embed/iframe-api/v1"]');
    if (!script) {
      script = document.createElement('script');
      script.src = 'https://open.spotify.com/embed/iframe-api/v1';
      script.async = true;
      document.body.appendChild(script);
    }
    script.addEventListener('error', () => {
      spotifyApiPromise = null;
      reject(new Error('Spotify player controls could not be loaded'));
    }, { once: true });
  });
  return spotifyApiPromise;
}

function loadYouTubeIframeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (youtubeApiPromise) return youtubeApiPromise;

  youtubeApiPromise = new Promise((resolve, reject) => {
    const previousCallback = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      previousCallback?.();
      resolve(window.YT);
    };

    let script = document.querySelector('script[src="https://www.youtube.com/iframe_api"]');
    if (!script) {
      script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      document.body.appendChild(script);
    }
    script.addEventListener('error', () => {
      youtubeApiPromise = null;
      reject(new Error('YouTube player controls could not be loaded'));
    }, { once: true });
  });
  return youtubeApiPromise;
}

function loadSoundCloudWidgetApi() {
  if (window.SC?.Widget) return Promise.resolve(window.SC);
  if (soundCloudApiPromise) return soundCloudApiPromise;

  soundCloudApiPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://w.soundcloud.com/player/api.js';
    script.async = true;
    script.onload = () => {
      if (window.SC?.Widget) resolve(window.SC);
      else reject(new Error('SoundCloud widget controls could not be loaded'));
    };
    script.onerror = () => {
      soundCloudApiPromise = null;
      reject(new Error('SoundCloud widget controls could not be loaded'));
    };
    document.body.appendChild(script);
  });
  return soundCloudApiPromise;
}

function LocalAudio({ src, isPlaying, playbackIdentity, onEnded, onPlaybackStateChange }) {
  const audioRef = useRef(null);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (isPlaying) {
      audio.play().catch(() => onPlaybackStateChange?.(false, playbackIdentity));
    } else {
      audio.pause();
    }
  }, [src, isPlaying, playbackIdentity, onPlaybackStateChange]);

  return (
    <div className="audio-frame">
      <audio
        ref={audioRef}
        controls
        preload="metadata"
        src={src}
        onEnded={() => onEnded?.(playbackIdentity)}
        onPlay={() => onPlaybackStateChange?.(true, playbackIdentity)}
        onPause={() => onPlaybackStateChange?.(false, playbackIdentity)}
      >
        Your browser can&apos;t play this audio file.
      </audio>
    </div>
  );
}

function YouTubePlayer({ track, stream, isPlaying, playbackIdentity, onEnded, onPlaybackStateChange }) {
  const title = track?.title || 'Selected track';
  const targetRef = useRef(null);
  const playerRef = useRef(null);
  const isPlayingRef = useRef(isPlaying);
  const endedRef = useRef(false);
  const hasStartedRef = useRef(false);
  const handlersRef = useRef({ onEnded, onPlaybackStateChange });
  const [apiFailed, setApiFailed] = useState(false);
  const videoId = stream.external_track_id || track?.external_id;
  const fallbackSrc = `${stream.embed_url}${stream.embed_url.includes('?') ? '&' : '?'}enablejsapi=1&origin=${encodeURIComponent(window.location.origin)}`;

  isPlayingRef.current = isPlaying;
  handlersRef.current = { onEnded, onPlaybackStateChange };

  useEffect(() => {
    let cancelled = false;
    loadYouTubeIframeApi()
      .then((YT) => {
        if (cancelled || !targetRef.current) return;
        playerRef.current = new YT.Player(targetRef.current, {
          width: '100%',
          height: '100%',
          videoId,
          playerVars: {
            autoplay: isPlayingRef.current ? 1 : 0,
            enablejsapi: 1,
            playsinline: 1,
            origin: window.location.origin,
          },
          events: {
            onReady: (event) => {
              if (isPlayingRef.current) event.target.playVideo();
            },
            onStateChange: (event) => {
              if (cancelled) return;
              const states = window.YT?.PlayerState || {};
              if (event.data === states.PLAYING) {
                endedRef.current = false;
                hasStartedRef.current = true;
                handlersRef.current.onPlaybackStateChange?.(true, playbackIdentity);
              } else if (event.data === states.PAUSED && hasStartedRef.current) {
                handlersRef.current.onPlaybackStateChange?.(false, playbackIdentity);
              } else if (event.data === states.ENDED && !endedRef.current) {
                endedRef.current = true;
                handlersRef.current.onEnded?.(playbackIdentity);
              }
            },
          },
        });
      })
      .catch(() => {
        if (!cancelled) setApiFailed(true);
      });

    return () => {
      cancelled = true;
      playerRef.current?.destroy?.();
      playerRef.current = null;
      endedRef.current = false;
      hasStartedRef.current = false;
    };
  }, [videoId]);

  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    if (isPlaying) player.playVideo?.();
    else player.pauseVideo?.();
  }, [isPlaying]);

  return (
    <>
      <div className="embed-frame video-frame">
        {apiFailed ? (
          <iframe
            title={`YouTube player for ${title}`}
            src={fallbackSrc}
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            allowFullScreen
          />
        ) : (
          <div ref={targetRef} className="video-player-target" />
        )}
      </div>
      <p className="video-narrow-note">
        Video embed hidden at narrow viewport width. Use “Open on YouTube” below to watch there.
      </p>
    </>
  );
}

function SpotifyPlayer({ track, stream, isPlaying, playbackIdentity, onEnded, onPlaybackStateChange }) {
  const title = track?.title || 'Selected track';
  const targetRef = useRef(null);
  const controllerRef = useRef(null);
  const isPlayingRef = useRef(isPlaying);
  const handlersRef = useRef({ onEnded, onPlaybackStateChange });
  const lastPositionRef = useRef(0);
  const endedRef = useRef(false);
  const hasStartedRef = useRef(false);
  const [apiFailed, setApiFailed] = useState(false);
  const spotifyId = stream.external_track_id || track?.external_id || stream.embed_url?.match(/\/track\/([^/?]+)/)?.[1];

  isPlayingRef.current = isPlaying;
  handlersRef.current = { onEnded, onPlaybackStateChange };

  useEffect(() => {
    let cancelled = false;
    if (!spotifyId) {
      setApiFailed(true);
      return undefined;
    }

    loadSpotifyIframeApi()
      .then((api) => {
        if (cancelled || !targetRef.current) return;
        api.createController(
          targetRef.current,
          { uri: `spotify:track:${spotifyId}`, width: '100%', height: '152' },
          (controller) => {
            if (cancelled) {
              controller.destroy?.();
              return;
            }
            controllerRef.current = controller;
            controller.addListener('playback_started', () => {
              if (cancelled) return;
              hasStartedRef.current = true;
              endedRef.current = false;
              handlersRef.current.onPlaybackStateChange?.(true, playbackIdentity);
            });
            controller.addListener('playback_update', (event) => {
              if (cancelled) return;
              const data = event.data || {};
              const position = Number(data.position) || 0;
              const duration = Number(data.duration) || 0;
              const paused = typeof data.isPaused === 'boolean'
                ? data.isPaused
                : typeof data.paused === 'boolean'
                  ? data.paused
                  : typeof data.playing === 'boolean'
                    ? !data.playing
                    : null;
              const atEnd = duration > 0 && position >= duration - 900;
              const wrappedToStart = duration > 0
                && lastPositionRef.current >= duration - 1200
                && position < 1000;

              if (paused === false) {
                hasStartedRef.current = true;
                handlersRef.current.onPlaybackStateChange?.(true, playbackIdentity);
              } else if (paused === true && hasStartedRef.current) {
                handlersRef.current.onPlaybackStateChange?.(false, playbackIdentity);
              }
              const reachedEnd = (paused === true && atEnd) || wrappedToStart;
              if (hasStartedRef.current && reachedEnd && !endedRef.current) {
                endedRef.current = true;
                // The next-track transition sets playback state to true. Avoid a
                // trailing false update from the ending player overriding it.
                handlersRef.current.onEnded?.(playbackIdentity);
              } else if (!paused) {
                endedRef.current = false;
              }
              lastPositionRef.current = position;
            });
            controller.addListener('ready', () => {
              if (!cancelled && isPlayingRef.current) controller.resume();
            });
          }
        );
      })
      .catch(() => {
        if (!cancelled) setApiFailed(true);
      });

    return () => {
      cancelled = true;
      controllerRef.current?.destroy?.();
      controllerRef.current = null;
      lastPositionRef.current = 0;
      endedRef.current = false;
      hasStartedRef.current = false;
    };
  }, [spotifyId]);

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (isPlaying) controller.resume();
    else controller.pause();
  }, [isPlaying]);

  return (
    <div className="embed-frame spotify-frame">
      {apiFailed ? (
        <iframe
          title={`Spotify player for ${title}`}
          src={stream.embed_url}
          allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture"
        />
      ) : (
        <div ref={targetRef} className="spotify-player-target" />
      )}
    </div>
  );
}

function SoundCloudPlayer({ track, stream, isPlaying, playbackIdentity, onEnded, onPlaybackStateChange }) {
  const iframeRef = useRef(null);
  const widgetRef = useRef(null);
  const isPlayingRef = useRef(isPlaying);
  const handlersRef = useRef({ onEnded, onPlaybackStateChange });
  const [apiFailed, setApiFailed] = useState(false);

  isPlayingRef.current = isPlaying;
  handlersRef.current = { onEnded, onPlaybackStateChange };

  useEffect(() => {
    let cancelled = false;
    loadSoundCloudWidgetApi()
      .then((SC) => {
        if (cancelled || !iframeRef.current) return;
        const widget = SC.Widget(iframeRef.current);
        widgetRef.current = widget;
        widget.bind(SC.Widget.Events.READY, () => {
          if (!cancelled && isPlayingRef.current) widget.play();
        });
        widget.bind(SC.Widget.Events.PLAY, () => {
          if (!cancelled) handlersRef.current.onPlaybackStateChange?.(true, playbackIdentity);
        });
        widget.bind(SC.Widget.Events.PAUSE, () => {
          if (!cancelled) handlersRef.current.onPlaybackStateChange?.(false, playbackIdentity);
        });
        widget.bind(SC.Widget.Events.FINISH, () => {
          if (cancelled) return;
          handlersRef.current.onEnded?.(playbackIdentity);
        });
      })
      .catch(() => {
        if (!cancelled) setApiFailed(true);
      });

    return () => {
      cancelled = true;
      const widget = widgetRef.current;
      if (widget && window.SC?.Widget?.Events) {
        Object.values(window.SC.Widget.Events).forEach((event) => widget.unbind(event));
      }
      widgetRef.current = null;
    };
  }, [stream.embed_url]);

  useEffect(() => {
    const widget = widgetRef.current;
    if (!widget) return;
    if (isPlaying) widget.play();
    else widget.pause();
  }, [isPlaying]);

  return (
    <div className="embed-frame soundcloud-frame">
      <iframe
        ref={iframeRef}
        title={`SoundCloud player for ${track?.title || 'Selected track'}`}
        src={stream.embed_url}
        allow="autoplay"
      />
      {apiFailed && <span className="visually-hidden">SoundCloud transport controls are unavailable.</span>}
    </div>
  );
}

function ProviderEmbed({ track, stream, isPlaying, playbackIdentity, onEnded, onPlaybackStateChange }) {
  const valid = Boolean(stream?.embed_url) && stream?.embed_valid !== false;
  if (!valid) return null;

  if (stream.platform === 'YouTube') {
    return (
      <YouTubePlayer
        track={track}
        stream={stream}
        isPlaying={isPlaying}
        playbackIdentity={playbackIdentity}
        onEnded={onEnded}
        onPlaybackStateChange={onPlaybackStateChange}
      />
    );
  }

  if (stream.platform === 'Spotify') {
    return (
      <SpotifyPlayer
        track={track}
        stream={stream}
        isPlaying={isPlaying}
        playbackIdentity={playbackIdentity}
        onEnded={onEnded}
        onPlaybackStateChange={onPlaybackStateChange}
      />
    );
  }

  if (stream.platform === 'SoundCloud') {
    return (
      <SoundCloudPlayer
        track={track}
        stream={stream}
        isPlaying={isPlaying}
        playbackIdentity={playbackIdentity}
        onEnded={onEnded}
        onPlaybackStateChange={onPlaybackStateChange}
      />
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
  isPlaying,
  playbackIdentity,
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
            isPlaying={isPlaying}
            playbackIdentity={playbackIdentity}
            onEnded={onTrackEnded}
            onPlaybackStateChange={onPlaybackStateChange}
          />
        ) : (
          <div className="alert alert-warn" role="status">
            {localNotice || 'Preparing this upload…'}
          </div>
        )
      ) : hasEmbed ? (
        <ProviderEmbed
          track={track}
          stream={stream}
          isPlaying={isPlaying}
          playbackIdentity={playbackIdentity}
          onEnded={onTrackEnded}
          onPlaybackStateChange={onPlaybackStateChange}
        />
      ) : (
        <UnavailableEmbed track={track} openUrl={openUrl} platform={platform} />
      )}
    </div>
  );
}
