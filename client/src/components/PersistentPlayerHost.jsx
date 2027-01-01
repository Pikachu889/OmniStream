import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { providerLabel } from './ui/ProviderMark';
import SignalLoader from './ui/SignalLoader';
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

function startSpotifyPlayback(controller) {
  if (!controller) return;
  // Spotify IFrame API exposes play(), pause(), resume(), togglePlay(), loadUri().
  // Resume first for an existing controller; play() is sufficient for a fresh URI.
  if (typeof controller.resume === 'function') {
    controller.resume();
  } else if (typeof controller.play === 'function') {
    controller.play();
  } else {
    controller.togglePlay?.();
  }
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

function LocalAudio({
  src,
  isPlaying,
  volume = 1,
  muted = false,
  initialSeekSeconds = null,
  onSeekApplied,
  replayToken = 0,
  playbackIdentity,
  sourceGeneration = 0,
  stopSignal = 0,
  onEnded,
  onPlaybackStateChange,
  onAutoplayBlocked,
  onProgress,
}) {
  const audioRef = useRef(null);
  const seekAppliedRef = useRef(false);
  const endedRef = useRef(false);
  const lastReplayRef = useRef(replayToken);
  const handlersRef = useRef({ onEnded, onPlaybackStateChange, onAutoplayBlocked, onProgress, onSeekApplied, playbackIdentity, sourceGeneration });
  handlersRef.current = { onEnded, onPlaybackStateChange, onAutoplayBlocked, onProgress, onSeekApplied, playbackIdentity, sourceGeneration };

  useEffect(() => {
    if (!stopSignal) return;
    try {
      audioRef.current?.pause?.();
    } catch {}
  }, [stopSignal]);

  useEffect(() => {
    seekAppliedRef.current = false;
    endedRef.current = false;
  }, [src, sourceGeneration]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const clamped = Math.min(Math.max(Number.isFinite(volume) ? volume : 1, 0), 1);
    audio.volume = clamped;
    audio.muted = Boolean(muted || clamped === 0);
  }, [src, volume, muted]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (isPlaying) {
      audio.play().catch((err) => {
        if (err?.name === 'NotAllowedError') {
          handlersRef.current.onAutoplayBlocked?.(handlersRef.current.playbackIdentity, handlersRef.current.sourceGeneration);
        }
        handlersRef.current.onPlaybackStateChange?.(false, handlersRef.current.playbackIdentity, handlersRef.current.sourceGeneration);
      });
    } else {
      audio.pause();
    }
  }, [src, isPlaying, playbackIdentity, sourceGeneration]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || replayToken === lastReplayRef.current) return;
    lastReplayRef.current = replayToken;
    endedRef.current = false;
    try {
      audio.currentTime = 0;
      if (isPlaying) {
        audio.play().catch((err) => {
          if (err?.name === 'NotAllowedError') {
            handlersRef.current.onAutoplayBlocked?.(handlersRef.current.playbackIdentity, handlersRef.current.sourceGeneration);
          }
        });
      }
    } catch {
      // Ignore seek errors before metadata
    }
  }, [replayToken, isPlaying]);

  function handleLoadedMetadata() {
    const audio = audioRef.current;
    if (!audio) return;
    if (!seekAppliedRef.current && Number.isFinite(initialSeekSeconds) && initialSeekSeconds > 0) {
      const dur = Number(audio.duration);
      if (!Number.isFinite(dur) || dur <= 0 || initialSeekSeconds < dur - 1) {
        try {
          audio.currentTime = initialSeekSeconds;
        } catch {
          // Ignore seek errors
        }
      }
      seekAppliedRef.current = true;
      handlersRef.current.onSeekApplied?.(handlersRef.current.sourceGeneration);
    }
  }

  function handleTimeUpdate() {
    const audio = audioRef.current;
    if (!audio) return;
    handlersRef.current.onProgress?.({
      positionSeconds: Number(audio.currentTime) || 0,
      durationSeconds: Number.isFinite(audio.duration) ? Number(audio.duration) : 0,
      playbackIdentity: handlersRef.current.playbackIdentity,
      sourceGeneration: handlersRef.current.sourceGeneration,
      adapter: 'html5_audio',
      adapterPlaying: !audio.paused && !audio.ended && audio.readyState >= 2,
      isPreview: false,
    });
  }

  function handleEnded() {
    if (endedRef.current) return;
    endedRef.current = true;
    const audio = audioRef.current;
    if (audio) {
      const dur = Number.isFinite(audio.duration) ? Number(audio.duration) : 0;
      const pos = Number(audio.currentTime) || dur || 0;
      handlersRef.current.onProgress?.({
        positionSeconds: pos,
        durationSeconds: dur,
        playbackIdentity: handlersRef.current.playbackIdentity,
        sourceGeneration: handlersRef.current.sourceGeneration,
        adapter: 'html5_audio',
        adapterPlaying: false,
        isPreview: false,
      });
    }
    handlersRef.current.onEnded?.(handlersRef.current.playbackIdentity, handlersRef.current.sourceGeneration);
  }

  return (
    <div className="audio-frame">
      <audio
        ref={audioRef}
        controls
        preload="metadata"
        src={src}
        onLoadedMetadata={handleLoadedMetadata}
        onTimeUpdate={handleTimeUpdate}
        onEnded={handleEnded}
        onPlay={() => {
          endedRef.current = false;
          handlersRef.current.onPlaybackStateChange?.(true, handlersRef.current.playbackIdentity, handlersRef.current.sourceGeneration);
        }}
        onPause={() => handlersRef.current.onPlaybackStateChange?.(false, handlersRef.current.playbackIdentity, handlersRef.current.sourceGeneration)}
      >
        Your browser can&apos;t play this audio file.
      </audio>
    </div>
  );
}

const YOUTUBE_ERROR_CODES = new Set([2, 5, 100, 101, 150]);
const SPOTIFY_READY_TIMEOUT_MS = 12000;

function YouTubePlayer({
  track,
  stream,
  isPlaying,
  volume = 1,
  muted = false,
  initialSeekSeconds = null,
  onSeekApplied,
  replayToken = 0,
  playbackIdentity,
  sourceGeneration = 0,
  stopSignal = 0,
  onEnded,
  onPlaybackStateChange,
  onEmbedFailure,
  onProgress,
}) {
  const title = track?.title || 'Selected track';
  const targetRef = useRef(null);
  const playerRef = useRef(null);
  const readyRef = useRef(false);
  const isPlayingRef = useRef(isPlaying);
  const volumeRef = useRef(volume);
  const mutedRef = useRef(muted);
  const initialSeekRef = useRef(initialSeekSeconds);
  const seekAppliedRef = useRef(false);
  const lastReplayRef = useRef(replayToken);
  const endedRef = useRef(false);
  const hasStartedRef = useRef(false);
  const reportedFailureRef = useRef(false);
  const playTimersRef = useRef([]);
  const progressTimerRef = useRef(0);
  const ignorePauseUntilRef = useRef(0);
  const handlersRef = useRef({ onEnded, onPlaybackStateChange, onEmbedFailure, onProgress, onSeekApplied, playbackIdentity, sourceGeneration });
  const [apiFailed, setApiFailed] = useState(false);
  const videoId = stream.external_track_id || track?.external_id;
  const fallbackSrc = `${stream.embed_url}${stream.embed_url.includes('?') ? '&' : '?'}enablejsapi=1&autoplay=${isPlaying ? 1 : 0}&origin=${encodeURIComponent(window.location.origin)}`;

  isPlayingRef.current = isPlaying;
  volumeRef.current = volume;
  mutedRef.current = muted;
  initialSeekRef.current = initialSeekSeconds;
  handlersRef.current = { onEnded, onPlaybackStateChange, onEmbedFailure, onProgress, onSeekApplied, playbackIdentity, sourceGeneration };

  function stopProgressPolling() {
    if (progressTimerRef.current) {
      window.clearInterval(progressTimerRef.current);
      progressTimerRef.current = 0;
    }
  }

  function startProgressPolling(isCancelled) {
    stopProgressPolling();
    progressTimerRef.current = window.setInterval(() => {
      if (isCancelled?.() || !playerRef.current) {
        stopProgressPolling();
        return;
      }
      try {
        const pos = Number(playerRef.current.getCurrentTime?.()) || 0;
        const dur = Number(playerRef.current.getDuration?.()) || 0;
        const state = playerRef.current.getPlayerState?.();
        const adapterPlaying = window.YT?.PlayerState?.PLAYING != null && state === window.YT.PlayerState.PLAYING;
        handlersRef.current.onProgress?.({
          positionSeconds: pos,
          durationSeconds: dur,
          playbackIdentity: handlersRef.current.playbackIdentity,
          sourceGeneration: handlersRef.current.sourceGeneration,
          adapter: 'youtube_iframe',
          adapterPlaying,
          isPreview: false,
        });
      } catch {
        // Ignore polling error
      }
    }, 1000);
  }

  function clearPlayTimers() {
    playTimersRef.current.forEach((id) => window.clearTimeout(id));
    playTimersRef.current = [];
  }

  function schedulePlay(player) {
    clearPlayTimers();
    ignorePauseUntilRef.current = Date.now() + 1800;
    [0, 250, 700, 1400].forEach((delay) => {
      const id = window.setTimeout(() => {
        if (!isPlayingRef.current || !player) return;
        let state = null;
        try {
          state = player.getPlayerState?.();
        } catch {
          state = null;
        }
        const playingState = window.YT?.PlayerState?.PLAYING;
        if (playingState != null && state === playingState) return;
        player.playVideo?.();
      }, delay);
      playTimersRef.current.push(id);
    });
  }

  useEffect(() => {
    let cancelled = false;
    seekAppliedRef.current = false;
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
              if (cancelled) return;
              readyRef.current = true;
              const target = event.target;
              try {
                const eff = Math.min(Math.max(Number(volumeRef.current) || 0, 0), 1);
                target.setVolume?.(Math.round(eff * 100));
                if (mutedRef.current || eff === 0) target.mute?.();
                else target.unMute?.();
              } catch {
                // Ignore volume error
              }
              if (!seekAppliedRef.current && Number.isFinite(initialSeekRef.current) && initialSeekRef.current > 0) {
                try {
                  target.seekTo?.(initialSeekRef.current, true);
                } catch {
                  // Ignore seek error
                }
                seekAppliedRef.current = true;
                handlersRef.current.onSeekApplied?.(handlersRef.current.sourceGeneration);
              }
              if (isPlayingRef.current) schedulePlay(target);
              // Progress polling restarts on actual YT.PlayerState.PLAYING
            },
            onError: (event) => {
              if (cancelled || reportedFailureRef.current) return;
              const code = Number(event?.data);
              if (!YOUTUBE_ERROR_CODES.has(code)) return;
              stopProgressPolling();
              reportedFailureRef.current = true;
              handlersRef.current.onEmbedFailure?.('embed_error', {
                playbackIdentity: handlersRef.current.playbackIdentity,
                sourceGeneration: handlersRef.current.sourceGeneration,
                platform: 'YouTube',
                externalTrackId: videoId,
                code,
              });
            },
            onStateChange: (event) => {
              if (cancelled) return;
              const states = window.YT?.PlayerState || {};
              const identity = handlersRef.current.playbackIdentity;
              const gen = handlersRef.current.sourceGeneration;
              if (event.data === states.PLAYING) {
                endedRef.current = false;
                hasStartedRef.current = true;
                startProgressPolling(() => cancelled);
                handlersRef.current.onPlaybackStateChange?.(true, identity, gen);
              } else if (event.data === states.CUED && isPlayingRef.current) {
                event.target.playVideo?.();
              } else if (event.data === states.PAUSED && hasStartedRef.current && !endedRef.current) {
                stopProgressPolling();
                if (Date.now() < ignorePauseUntilRef.current && isPlayingRef.current) return;
                handlersRef.current.onPlaybackStateChange?.(false, identity, gen);
              } else if (event.data === states.ENDED && !endedRef.current) {
                endedRef.current = true;
                stopProgressPolling();
                try {
                  const pos = Number(playerRef.current?.getCurrentTime?.()) || 0;
                  const dur = Number(playerRef.current?.getDuration?.()) || 0;
                  handlersRef.current.onProgress?.({
                    positionSeconds: dur > 0 ? Math.max(pos, dur) : pos,
                    durationSeconds: dur,
                    playbackIdentity: identity,
                    sourceGeneration: gen,
                    adapter: 'youtube_iframe',
                    adapterPlaying: false,
                    isPreview: false,
                  });
                } catch {
                  // Ignore terminal sample error
                }
                handlersRef.current.onEnded?.(identity, gen);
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
      clearPlayTimers();
      stopProgressPolling();
      playerRef.current?.destroy?.();
      playerRef.current = null;
      readyRef.current = false;
      endedRef.current = false;
      hasStartedRef.current = false;
      reportedFailureRef.current = false;
    };
  }, [videoId]);

  useEffect(() => {
    const player = playerRef.current;
    if (!player || !readyRef.current) return;
    try {
      const eff = Math.min(Math.max(Number(volume) || 0, 0), 1);
      player.setVolume?.(Math.round(eff * 100));
      if (muted || eff === 0) player.mute?.();
      else player.unMute?.();
    } catch {
      // Ignore volume error
    }
  }, [volume, muted]);

  useEffect(() => {
    const player = playerRef.current;
    if (!player || replayToken === lastReplayRef.current) return;
    lastReplayRef.current = replayToken;
    endedRef.current = false;
    try {
      player.seekTo?.(0, true);
      if (isPlayingRef.current) schedulePlay(player);
    } catch {
      // Ignore replay error
    }
  }, [replayToken]);

  useEffect(() => {
    if (!stopSignal) return;
    isPlayingRef.current = false;
    clearPlayTimers();
    stopProgressPolling();
    try {
      playerRef.current?.pauseVideo?.();
      playerRef.current?.stopVideo?.();
    } catch {}
  }, [stopSignal]);

  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    if (isPlaying) schedulePlay(player);
    else {
      clearPlayTimers();
      player.pauseVideo?.();
    }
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

function SpotifyPlayer({
  track,
  stream,
  isPlaying,
  replayToken = 0,
  playbackIdentity,
  sourceGeneration = 0,
  stopSignal = 0,
  onEnded,
  onPlaybackStateChange,
  onAutoplayBlocked,
  onEmbedFailure,
  onProgress,
  onRetryPlayback,
}) {
  const title = track?.title || 'Selected track';
  const targetRef = useRef(null);
  const controllerRef = useRef(null);
  const isPlayingRef = useRef(isPlaying);
  const lastReplayRef = useRef(replayToken);
  const handlersRef = useRef({ onEnded, onPlaybackStateChange, onEmbedFailure, onProgress, playbackIdentity, sourceGeneration });
  const trackKnownDurationRef = useRef(0);
  const lastPositionRef = useRef(0);
  const lastPlayingUpdateAtRef = useRef(0);
  const endedRef = useRef(false);
  const hasStartedRef = useRef(false);
  const isReadyRef = useRef(false);
  const reportedFailureRef = useRef(false);
  const readyTimerRef = useRef(0);
  const loadedUriRef = useRef('');
  const awaitingUriRef = useRef(false);
  const kickCountRef = useRef(0);
  const lastKickAtRef = useRef(0);
  const ignorePauseUntilRef = useRef(0);
  const playTimerRef = useRef(0);
  const kickTimersRef = useRef([]);
  const spotifyAutoStartRef = useRef(false);
  const [apiFailed, setApiFailed] = useState(false);
  const spotifyId = stream.external_track_id || track?.external_id || stream.embed_url?.match(/\/track\/([^/?]+)/)?.[1];
  const spotifyIdRef = useRef(spotifyId);

  isPlayingRef.current = isPlaying;
  spotifyIdRef.current = spotifyId;
  trackKnownDurationRef.current = Number(track?.duration_seconds) || (Number(track?.duration_ms) ? Number(track.duration_ms) / 1000 : 0);
  handlersRef.current = { onEnded, onPlaybackStateChange, onEmbedFailure, onProgress, playbackIdentity, sourceGeneration };

  function clearKickTimers() {
    kickTimersRef.current.forEach((id) => window.clearTimeout(id));
    kickTimersRef.current = [];
  }

  function clearReadyTimer() {
    if (readyTimerRef.current) {
      window.clearTimeout(readyTimerRef.current);
      readyTimerRef.current = 0;
    }
  }

  function kickPlay() {
    if (!isPlayingRef.current || endedRef.current) return;
    const now = Date.now();
    if (now - lastKickAtRef.current < 400) return;
    if (kickCountRef.current >= 8) return;
    lastKickAtRef.current = now;
    kickCountRef.current += 1;
    ignorePauseUntilRef.current = now + 2200;
    spotifyAutoStartRef.current = true;
    startSpotifyPlayback(controllerRef.current);
  }

  function scheduleUriSettle(capturedGen) {
    window.clearTimeout(playTimerRef.current);
    clearKickTimers();
    playTimerRef.current = window.setTimeout(() => {
      if (handlersRef.current.sourceGeneration !== capturedGen) return;
      awaitingUriRef.current = false;
      endedRef.current = false;
      lastPositionRef.current = 0;
      lastPlayingUpdateAtRef.current = 0;
      if (!isPlayingRef.current) return;
      spotifyAutoStartRef.current = true;
      kickCountRef.current = 0;
      lastKickAtRef.current = 0;
      kickPlay();
      const t1 = window.setTimeout(() => {
        if (handlersRef.current.sourceGeneration === capturedGen) kickPlay();
      }, 500);
      const t2 = window.setTimeout(() => {
        if (handlersRef.current.sourceGeneration === capturedGen) kickPlay();
      }, 1100);
      kickTimersRef.current.push(t1, t2);
    }, 250);
  }

  useEffect(() => {
    let cancelled = false;
    if (!spotifyIdRef.current) {
      setApiFailed(true);
      return undefined;
    }

    reportedFailureRef.current = false;
    isReadyRef.current = false;
    clearReadyTimer();
    readyTimerRef.current = window.setTimeout(() => {
      if (cancelled || isReadyRef.current || hasStartedRef.current || reportedFailureRef.current) return;
      reportedFailureRef.current = true;
      handlersRef.current.onEmbedFailure?.('load_timeout', {
        playbackIdentity: handlersRef.current.playbackIdentity,
        sourceGeneration: handlersRef.current.sourceGeneration,
        platform: 'Spotify',
        externalTrackId: spotifyIdRef.current,
        message: 'Spotify player did not finish loading in time.',
      });
    }, SPOTIFY_READY_TIMEOUT_MS);

    loadSpotifyIframeApi()
      .then((api) => {
        if (cancelled || !targetRef.current || controllerRef.current) return;
        const initialUri = `spotify:track:${spotifyIdRef.current}`;
        loadedUriRef.current = initialUri;
        api.createController(
          targetRef.current,
          { uri: initialUri, width: '100%', height: '152' },
          (controller) => {
            if (cancelled) {
              controller.destroy?.();
              return;
            }
            controllerRef.current = controller;
            const desiredUri = () => `spotify:track:${spotifyIdRef.current}`;
            const syncToDesiredTrack = () => {
              const desired = desiredUri();
              if (!desired || loadedUriRef.current === desired || typeof controller.loadUri !== 'function') {
                return false;
              }
              loadedUriRef.current = desired;
              awaitingUriRef.current = true;
              kickCountRef.current = 0;
              controller.loadUri(desired);
              scheduleUriSettle(handlersRef.current.sourceGeneration);
              return true;
            };
            controller.addListener('playback_started', () => {
              if (cancelled || awaitingUriRef.current) return;
              isReadyRef.current = true;
              clearReadyTimer();
              hasStartedRef.current = true;
              endedRef.current = false;
              window.clearTimeout(playTimerRef.current);
              handlersRef.current.onPlaybackStateChange?.(true, handlersRef.current.playbackIdentity, handlersRef.current.sourceGeneration);
            });
            controller.addListener('playback_update', (event) => {
              if (cancelled) return;
              isReadyRef.current = true;
              clearReadyTimer();
              const data = event.data || {};
              const playingUri = data.playingURI || data.playingUri || data.uri || '';
              const currentId = spotifyIdRef.current;
              const uriMatches = !playingUri || (currentId && String(playingUri).includes(currentId));
              if (!uriMatches) return;
              const position = Number(data.position) || 0;
              const duration = Number(data.duration) || 0;
              const paused = typeof data.isPaused === 'boolean'
                ? data.isPaused
                : typeof data.paused === 'boolean'
                  ? data.paused
                  : typeof data.playing === 'boolean'
                    ? !data.playing
                    : null;

              if (awaitingUriRef.current) {
                const matchedExpectedUri = Boolean(playingUri && String(playingUri).includes(currentId));
                const settledWithoutUri = !playingUri && duration > 0 && position < 3000 && paused === false;
                if (!matchedExpectedUri && !settledWithoutUri) return;
                awaitingUriRef.current = false;
                endedRef.current = false;
                hasStartedRef.current = false;
                spotifyAutoStartRef.current = true;
                lastPositionRef.current = 0;
                lastPlayingUpdateAtRef.current = 0;
                kickCountRef.current = 0;
                lastKickAtRef.current = 0;
                const capturedGen = handlersRef.current.sourceGeneration;
                const t = window.setTimeout(() => {
                  if (!cancelled && handlersRef.current.sourceGeneration === capturedGen) kickPlay();
                }, 80);
                kickTimersRef.current.push(t);
              }
              if (endedRef.current) return;

              const identity = handlersRef.current.playbackIdentity;
              const gen = handlersRef.current.sourceGeneration;

              const durationSeconds = duration > 0 ? duration / 1000 : 0;
              const knownFull = trackKnownDurationRef.current;
              const isPreview = durationSeconds > 0 && durationSeconds <= 31 && knownFull > 45;
              const nowMs = Date.now();
              const atEnd = paused === true
                && lastPlayingUpdateAtRef.current > 0
                && position >= duration - 1500
                && lastPositionRef.current >= Math.max(0, duration - 10000);
              const wrappedToStart = lastPositionRef.current >= Math.max(0, duration - 2500)
                && position < 1000
                && lastPlayingUpdateAtRef.current > 0
                && nowMs - lastPlayingUpdateAtRef.current <= 10000;
              const reachedEnd = hasStartedRef.current
                && !isPreview
                && duration > 0
                && !awaitingUriRef.current
                && (atEnd || wrappedToStart);

              if (hasStartedRef.current && paused === false) {
                lastPlayingUpdateAtRef.current = nowMs;
                handlersRef.current.onProgress?.({
                  positionSeconds: position / 1000,
                  durationSeconds,
                  playbackIdentity: identity,
                  sourceGeneration: gen,
                  adapter: 'spotify_iframe',
                  adapterPlaying: true,
                  isPreview,
                });
              }

              if (reachedEnd) {
                endedRef.current = true;
                handlersRef.current.onProgress?.({
                  positionSeconds: (wrappedToStart ? duration : position) / 1000,
                  durationSeconds,
                  playbackIdentity: identity,
                  sourceGeneration: gen,
                  adapter: 'spotify_iframe',
                  adapterPlaying: false,
                  isPreview,
                });
                lastPositionRef.current = position;
                handlersRef.current.onEnded?.(identity, gen);
                return;
              }

              if (paused === false) {
                hasStartedRef.current = true;
                spotifyAutoStartRef.current = false;
                window.clearTimeout(playTimerRef.current);
                handlersRef.current.onPlaybackStateChange?.(true, identity, gen);
              } else if (paused === true) {
                if (isPlayingRef.current && spotifyAutoStartRef.current) {
                  if (Date.now() >= ignorePauseUntilRef.current) kickPlay();
                } else if (hasStartedRef.current && Date.now() >= ignorePauseUntilRef.current) {
                  handlersRef.current.onPlaybackStateChange?.(false, identity, gen);
                }
              } else if (isPlayingRef.current) {
                kickPlay();
              }
              lastPositionRef.current = position;
            });
            controller.addListener('ready', () => {
              if (cancelled) return;
              isReadyRef.current = true;
              clearReadyTimer();
              kickCountRef.current = 0;
              lastKickAtRef.current = 0;
              syncToDesiredTrack();
              if (isPlayingRef.current && !awaitingUriRef.current) kickPlay();
            });
          }
        );
      })
      .catch(() => {
        if (cancelled) return;
        clearReadyTimer();
        setApiFailed(true);
        if (!reportedFailureRef.current) {
          reportedFailureRef.current = true;
          handlersRef.current.onEmbedFailure?.('embed_error', {
            playbackIdentity: handlersRef.current.playbackIdentity,
            sourceGeneration: handlersRef.current.sourceGeneration,
            platform: 'Spotify',
            externalTrackId: spotifyIdRef.current,
            message: 'Spotify player controls could not be loaded.',
          });
        }
      });

    return () => {
      cancelled = true;
      clearReadyTimer();
      clearKickTimers();
      window.clearTimeout(playTimerRef.current);
      controllerRef.current?.destroy?.();
      controllerRef.current = null;
      loadedUriRef.current = '';
      awaitingUriRef.current = false;
      lastPositionRef.current = 0;
      lastPlayingUpdateAtRef.current = 0;
      endedRef.current = false;
      hasStartedRef.current = false;
      isReadyRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!stopSignal) return;
    isPlayingRef.current = false;
    spotifyAutoStartRef.current = false;
    clearReadyTimer();
    clearKickTimers();
    window.clearTimeout(playTimerRef.current);
    try {
      controllerRef.current?.pause?.();
    } catch {}
  }, [stopSignal]);

  useEffect(() => {
    const controller = controllerRef.current;
    const uri = spotifyId ? `spotify:track:${spotifyId}` : '';
    if (!controller || !uri || loadedUriRef.current === uri) {
      if (controller && isPlayingRef.current && !hasStartedRef.current && !endedRef.current) kickPlay();
      return undefined;
    }

    loadedUriRef.current = uri;
    awaitingUriRef.current = true;
    spotifyAutoStartRef.current = isPlayingRef.current;
    kickCountRef.current = 0;
    lastKickAtRef.current = 0;
    window.clearTimeout(playTimerRef.current);
    clearKickTimers();
    if (typeof controller.loadUri === 'function') controller.loadUri(uri);
    scheduleUriSettle(handlersRef.current.sourceGeneration);

    return () => {
      window.clearTimeout(playTimerRef.current);
      clearKickTimers();
    };
  }, [spotifyId]);

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller || replayToken === lastReplayRef.current) return;
    lastReplayRef.current = replayToken;
    endedRef.current = false;
    lastPositionRef.current = 0;
    const uri = spotifyIdRef.current ? `spotify:track:${spotifyIdRef.current}` : '';
    if (uri && typeof controller.loadUri === 'function') {
      controller.loadUri(uri);
    }
    if (isPlayingRef.current) kickPlay();
  }, [replayToken]);

  useEffect(() => {
    const controller = controllerRef.current;
    if (!controller) return;
    if (isPlaying) {
      if (!hasStartedRef.current && !endedRef.current) kickPlay();
      return;
    }
    window.clearTimeout(playTimerRef.current);
    if (!awaitingUriRef.current && !endedRef.current) controller.pause?.();
  }, [isPlaying]);

  return (
    <div className="persistent-host">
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
      {apiFailed && onRetryPlayback && (
        <div className="flex items-center justify-between gap-2 text-xs text-muted">
          <span>Spotify embed controls limited in this browser.</span>
          <button type="button" onClick={onRetryPlayback} className="btn btn-secondary btn-sm">
            Retry
          </button>
        </div>
      )}
    </div>
  );
}

function SoundCloudPlayer({
  track,
  stream,
  isPlaying,
  volume = 1,
  muted = false,
  initialSeekSeconds = null,
  onSeekApplied,
  replayToken = 0,
  playbackIdentity,
  sourceGeneration = 0,
  stopSignal = 0,
  onEnded,
  onPlaybackStateChange,
  onEmbedFailure,
  onProgress,
}) {
  const iframeRef = useRef(null);
  const widgetRef = useRef(null);
  const readyRef = useRef(false);
  const isPlayingRef = useRef(isPlaying);
  const volumeRef = useRef(muted ? 0 : volume);
  const initialSeekRef = useRef(initialSeekSeconds);
  const seekAppliedRef = useRef(false);
  const lastReplayRef = useRef(replayToken);
  const durationMsRef = useRef(0);
  const scPlayingRef = useRef(false);
  const endedRef = useRef(false);
  const reportedFailureRef = useRef(false);
  const handlersRef = useRef({ onEnded, onPlaybackStateChange, onEmbedFailure, onProgress, onSeekApplied, playbackIdentity, sourceGeneration });
  const [apiFailed, setApiFailed] = useState(false);

  isPlayingRef.current = isPlaying;
  volumeRef.current = muted ? 0 : volume;
  initialSeekRef.current = initialSeekSeconds;
  handlersRef.current = { onEnded, onPlaybackStateChange, onEmbedFailure, onProgress, onSeekApplied, playbackIdentity, sourceGeneration };

  function reportSoundCloudFailure(message) {
    if (reportedFailureRef.current) return;
    reportedFailureRef.current = true;
    scPlayingRef.current = false;
    handlersRef.current.onEmbedFailure?.('embed_error', {
      playbackIdentity: handlersRef.current.playbackIdentity,
      sourceGeneration: handlersRef.current.sourceGeneration,
      platform: 'SoundCloud',
      externalTrackId: stream.external_track_id || track?.external_id,
      message,
    });
  }

  useEffect(() => {
    let cancelled = false;
    reportedFailureRef.current = false;
    seekAppliedRef.current = false;
    endedRef.current = false;
    durationMsRef.current = 0;
    loadSoundCloudWidgetApi()
      .then((SC) => {
        if (cancelled || !iframeRef.current) return;
        const widget = SC.Widget(iframeRef.current);
        widgetRef.current = widget;
        widget.bind(SC.Widget.Events.READY, () => {
          if (cancelled) return;
          readyRef.current = true;
          try {
            widget.setVolume?.(Math.round(Math.min(Math.max(Number(volumeRef.current) || 0, 0), 1) * 100));
          } catch {
            // Ignore volume error
          }
          try {
            widget.getDuration?.((ms) => {
              if (!cancelled && Number.isFinite(ms) && ms > 0) durationMsRef.current = ms;
            });
          } catch {
            // Ignore duration error
          }
          if (!seekAppliedRef.current && Number.isFinite(initialSeekRef.current) && initialSeekRef.current > 0) {
            try {
              widget.seekTo?.(initialSeekRef.current * 1000);
            } catch {
              // Ignore seek error
            }
            seekAppliedRef.current = true;
            handlersRef.current.onSeekApplied?.(handlersRef.current.sourceGeneration);
          }
          if (isPlayingRef.current) widget.play();
        });
        widget.bind(SC.Widget.Events.PLAY, () => {
          if (!cancelled) {
            endedRef.current = false;
            scPlayingRef.current = true;
            handlersRef.current.onPlaybackStateChange?.(true, handlersRef.current.playbackIdentity, handlersRef.current.sourceGeneration);
          }
        });
        widget.bind(SC.Widget.Events.PAUSE, () => {
          if (!cancelled) {
            scPlayingRef.current = false;
            handlersRef.current.onPlaybackStateChange?.(false, handlersRef.current.playbackIdentity, handlersRef.current.sourceGeneration);
          }
        });
        if (SC.Widget.Events.PLAY_PROGRESS) {
          widget.bind(SC.Widget.Events.PLAY_PROGRESS, (event) => {
            if (cancelled) return;
            const posMs = Number(event?.currentPosition) || 0;
            const durMs = durationMsRef.current || 0;
            handlersRef.current.onProgress?.({
              positionSeconds: posMs / 1000,
              durationSeconds: durMs > 0 ? durMs / 1000 : 0,
              playbackIdentity: handlersRef.current.playbackIdentity,
              sourceGeneration: handlersRef.current.sourceGeneration,
              adapter: 'soundcloud_widget',
              adapterPlaying: scPlayingRef.current,
              isPreview: false,
            });
          });
        }
        widget.bind(SC.Widget.Events.FINISH, () => {
          if (cancelled || endedRef.current) return;
          endedRef.current = true;
          scPlayingRef.current = false;
          const durSec = durationMsRef.current > 0 ? durationMsRef.current / 1000 : 0;
          handlersRef.current.onProgress?.({
            positionSeconds: durSec,
            durationSeconds: durSec,
            playbackIdentity: handlersRef.current.playbackIdentity,
            sourceGeneration: handlersRef.current.sourceGeneration,
            adapter: 'soundcloud_widget',
            adapterPlaying: false,
            isPreview: false,
          });
          handlersRef.current.onEnded?.(handlersRef.current.playbackIdentity, handlersRef.current.sourceGeneration);
        });
        if (SC.Widget.Events.ERROR) {
          widget.bind(SC.Widget.Events.ERROR, () => {
            if (!cancelled) reportSoundCloudFailure('SoundCloud player reported a playback error.');
          });
        }
      })
      .catch(() => {
        if (cancelled) return;
        setApiFailed(true);
        reportSoundCloudFailure('SoundCloud widget controls could not be loaded.');
      });

    return () => {
      cancelled = true;
      scPlayingRef.current = false;
      const widget = widgetRef.current;
      if (widget && window.SC?.Widget?.Events) {
        Object.values(window.SC.Widget.Events).forEach((event) => widget.unbind(event));
      }
      widgetRef.current = null;
      readyRef.current = false;
    };
  }, [stream.embed_url]);

  useEffect(() => {
    const widget = widgetRef.current;
    if (!widget || !readyRef.current) return;
    try {
      const eff = muted ? 0 : Math.min(Math.max(Number(volume) || 0, 0), 1);
      widget.setVolume?.(Math.round(eff * 100));
    } catch {
      // Ignore volume error
    }
  }, [volume, muted]);

  useEffect(() => {
    const widget = widgetRef.current;
    if (!widget || replayToken === lastReplayRef.current) return;
    lastReplayRef.current = replayToken;
    endedRef.current = false;
    try {
      widget.seekTo?.(0);
      if (isPlayingRef.current) widget.play();
    } catch {
      // Ignore replay error
    }
  }, [replayToken]);

  useEffect(() => {
    if (!stopSignal) return;
    isPlayingRef.current = false;
    scPlayingRef.current = false;
    try {
      widgetRef.current?.pause?.();
    } catch {}
  }, [stopSignal]);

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
        onError={() => reportSoundCloudFailure('SoundCloud player failed to load.')}
      />
      {apiFailed && <span className="visually-hidden">SoundCloud transport controls are unavailable.</span>}
    </div>
  );
}

function ProviderEmbed({
  track,
  stream,
  isPlaying,
  volume,
  muted,
  initialSeekSeconds,
  onSeekApplied,
  replayToken,
  playbackIdentity,
  sourceGeneration,
  stopSignal = 0,
  onEnded,
  onPlaybackStateChange,
  onAutoplayBlocked,
  onEmbedFailure,
  onProgress,
  onRetryPlayback,
}) {
  const valid = Boolean(stream?.embed_url) && stream?.embed_valid !== false;
  if (!valid) return null;

  if (stream.platform === 'YouTube') {
    return (
      <YouTubePlayer
        track={track}
        stream={stream}
        isPlaying={isPlaying}
        volume={volume}
        muted={muted}
        initialSeekSeconds={initialSeekSeconds}
        onSeekApplied={onSeekApplied}
        replayToken={replayToken}
        playbackIdentity={playbackIdentity}
        sourceGeneration={sourceGeneration}
        stopSignal={stopSignal}
        onEnded={onEnded}
        onPlaybackStateChange={onPlaybackStateChange}
        onEmbedFailure={onEmbedFailure}
        onProgress={onProgress}
      />
    );
  }

  if (stream.platform === 'Spotify') {
    return (
      <SpotifyPlayer
        track={track}
        stream={stream}
        isPlaying={isPlaying}
        replayToken={replayToken}
        playbackIdentity={playbackIdentity}
        sourceGeneration={sourceGeneration}
        stopSignal={stopSignal}
        onEnded={onEnded}
        onPlaybackStateChange={onPlaybackStateChange}
        onEmbedFailure={onEmbedFailure}
        onProgress={onProgress}
        onRetryPlayback={onRetryPlayback}
      />
    );
  }

  if (stream.platform === 'SoundCloud') {
    return (
      <SoundCloudPlayer
        track={track}
        stream={stream}
        isPlaying={isPlaying}
        volume={volume}
        muted={muted}
        initialSeekSeconds={initialSeekSeconds}
        onSeekApplied={onSeekApplied}
        replayToken={replayToken}
        playbackIdentity={playbackIdentity}
        sourceGeneration={sourceGeneration}
        stopSignal={stopSignal}
        onEnded={onEnded}
        onPlaybackStateChange={onPlaybackStateChange}
        onEmbedFailure={onEmbedFailure}
        onProgress={onProgress}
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

const PersistentPlayerHost = forwardRef(function PersistentPlayerHost({
  track,
  stream,
  loading,
  fallbackLoading = false,
  error,
  fallbackExhausted = null,
  localAudioSrc,
  localNotice,
  preferredPlatform,
  onUseAutoSource,
  onRetryPlayback,
  onEmbedFailure,
  isPlaying,
  volume = 1,
  muted = false,
  initialSeekSeconds = null,
  onSeekApplied,
  replayToken = 0,
  playbackIdentity,
  sourceGeneration = 0,
  onTrackEnded,
  onPlaybackStateChange,
  onAutoplayBlocked,
  onProgress,
}, ref) {
  const [stopSignal, setStopSignal] = useState(0);
  const hostContainerRef = useRef(null);

  useImperativeHandle(ref, () => ({
    stopPlaybackNow() {
      // Synchronously pause any DOM audio element immediately before React re-renders
      try {
        hostContainerRef.current?.querySelectorAll('audio, video').forEach((el) => {
          try { el.pause?.(); } catch {}
        });
      } catch {}
      setStopSignal((s) => s + 1);
    },
  }), []);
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

  if (fallbackLoading) {
    return (
      <div className="persistent-loading">
        <SignalLoader label="Finding alternate source…" />
      </div>
    );
  }

  if (loading && !stream) {
    return (
      <div className="persistent-loading">
        <SignalLoader label="Resolving a source for this track…" />
      </div>
    );
  }

  if (fallbackExhausted) {
    const triedList = fallbackExhausted.triedPlatforms?.length
      ? `Tried: ${fallbackExhausted.triedPlatforms.map((p) => providerLabel(p) || p).join(', ')}.`
      : '';
    return (
      <div className="persistent-host">
        <div role="alert" className="alert alert-error">
          <p className="font-semibold">No playable alternate source found</p>
          <p className="mt-1">{fallbackExhausted.message}</p>
          {triedList && <p className="mt-1 text-xs opacity-90">{triedList}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {onRetryPlayback && (
            <button type="button" onClick={onRetryPlayback} className="btn btn-secondary btn-sm">
              Retry
            </button>
          )}
          {preferredPlatform && onUseAutoSource && (
            <button type="button" onClick={onUseAutoSource} className="btn btn-secondary btn-sm">
              Use Auto source
            </button>
          )}
          {fallbackExhausted.openUrl && (
            <a
              href={fallbackExhausted.openUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-secondary btn-sm"
            >
              Open on {providerLabel(fallbackExhausted.openPlatform) || 'provider'}
            </a>
          )}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="persistent-host">
        <div role="alert" className="alert alert-error">
          {error}
        </div>
        <div className="flex flex-wrap gap-2">
          {onRetryPlayback && (
            <button type="button" onClick={onRetryPlayback} className="btn btn-secondary btn-sm">
              Retry
            </button>
          )}
          {preferredPlatform && (
            <button type="button" onClick={onUseAutoSource} className="btn btn-secondary btn-sm">
              Use Auto source
            </button>
          )}
        </div>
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

  // Spotify keeps one controller across tracks so the next song can loadUri()
  // and start. Other sources get a fresh player when the media identity changes.
  const mediaKey = `${track.master_track_id || track.external_id || track.title}:${platform}:${stream.embed_url || stream.stream_uri || ''}`;
  const embedKey = platform === 'Spotify' ? 'spotify' : mediaKey;

  return (
    <div ref={hostContainerRef} className="persistent-host">
      {isLocal ? (
        localAudioSrc ? (
          <LocalAudio
            key={mediaKey}
            src={localAudioSrc}
            isPlaying={isPlaying}
            volume={volume}
            muted={muted}
            initialSeekSeconds={initialSeekSeconds}
            onSeekApplied={onSeekApplied}
            replayToken={replayToken}
            playbackIdentity={playbackIdentity}
            sourceGeneration={sourceGeneration}
            stopSignal={stopSignal}
            onEnded={onTrackEnded}
            onPlaybackStateChange={onPlaybackStateChange}
            onAutoplayBlocked={onAutoplayBlocked}
            onProgress={onProgress}
          />
        ) : (
          <div className="alert alert-warn" role="status">
            {localNotice || 'Preparing this upload…'}
          </div>
        )
      ) : hasEmbed ? (
        <ProviderEmbed
          key={embedKey}
          track={track}
          stream={stream}
          isPlaying={isPlaying}
          volume={volume}
          muted={muted}
          initialSeekSeconds={initialSeekSeconds}
          onSeekApplied={onSeekApplied}
          replayToken={replayToken}
          playbackIdentity={playbackIdentity}
          sourceGeneration={sourceGeneration}
          stopSignal={stopSignal}
          onEnded={onTrackEnded}
          onPlaybackStateChange={onPlaybackStateChange}
          onAutoplayBlocked={onAutoplayBlocked}
          onEmbedFailure={onEmbedFailure}
          onProgress={onProgress}
          onRetryPlayback={onRetryPlayback}
        />
      ) : (
        <UnavailableEmbed track={track} openUrl={openUrl} platform={platform} />
      )}
    </div>
  );
});

export default PersistentPlayerHost;
