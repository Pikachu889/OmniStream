import { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { providerLabel } from './ui/ProviderMark';
import SignalLoader from './ui/SignalLoader';
import { AlertIcon, MusicIcon } from './ui/Icons';
import { createAdapterFence } from '../lib/playbackStateMachine';
import { computeEmbedHostBounds, getProviderStageDimensions } from '../lib/embedBounds';
import { getOverlayStackSize, subscribeOverlayStack } from '../lib/overlayStack';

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

function isCommandFenceMatch(currentFence, commandFence) {
  if (!currentFence || !commandFence) return false;
  return (
    String(commandFence.playbackIdentity || '') === String(currentFence.playbackIdentity || '') &&
    (Number(commandFence.sourceGeneration) || 0) === (Number(currentFence.sourceGeneration) || 0) &&
    (Number(commandFence.ownerEpoch) || 0) === (Number(currentFence.ownerEpoch) || 0)
  );
}

const LocalAudio = forwardRef(function LocalAudio({
  src,
  isPlaying,
  volume = 1,
  muted = false,
  volumeSyncToken = 0,
  initialSeekSeconds = null,
  onSeekApplied,
  replayToken = 0,
  resyncToken = 0,
  fence,
  stopSignal = 0,
  onEnded,
  onPlaybackStateChange,
  onAutoplayBlocked,
  onProgress,
  onStatusChange,
  onMuteState,
  onSeekCapabilityChange,
}, ref) {
  const audioRef = useRef(null);
  const seekAppliedRef = useRef(false);
  const endedRef = useRef(false);
  const readyRef = useRef(false);
  const lastReplayRef = useRef(replayToken);
  const lastResyncRef = useRef(resyncToken);
  const handlersRef = useRef({
    onEnded,
    onPlaybackStateChange,
    onAutoplayBlocked,
    onProgress,
    onSeekApplied,
    onStatusChange,
    onMuteState,
    onSeekCapabilityChange,
    fence,
  });
  handlersRef.current = {
    onEnded,
    onPlaybackStateChange,
    onAutoplayBlocked,
    onProgress,
    onSeekApplied,
    onStatusChange,
    onMuteState,
    onSeekCapabilityChange,
    fence,
  };

  function emitSeekCapability(canSeek, durationSeconds = 0, reason = '') {
    handlersRef.current.onSeekCapabilityChange?.({
      canSeek: Boolean(canSeek && durationSeconds > 0),
      platform: 'Local_Upload',
      isPreview: false,
      durationSeconds: Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0,
      reason: canSeek ? '' : reason,
      fence: handlersRef.current.fence,
    });
  }

  useImperativeHandle(ref, () => ({
    seekTo(targetSeconds, commandFence) {
      const f = handlersRef.current.fence;
      if (!isCommandFenceMatch(f, commandFence)) return false;
      const audio = audioRef.current;
      if (!audio || !readyRef.current || audio.readyState < 1) return false;
      const dur = Number(audio.duration);
      if (!Number.isFinite(dur) || dur <= 0) return false;
      const target = Number(targetSeconds);
      if (!Number.isFinite(target)) return false;
      const clamped = Math.min(Math.max(target, 0), dur);
      try {
        audio.currentTime = clamped;
        return true;
      } catch {
        return false;
      }
    },
  }), []);

  useEffect(() => {
    if (!stopSignal) return;
    try {
      audioRef.current?.pause?.();
    } catch {}
  }, [stopSignal]);

  useEffect(() => {
    seekAppliedRef.current = false;
    endedRef.current = false;
    readyRef.current = false;
    emitSeekCapability(false, 0, 'Audio is loading…');
  }, [src, fence.sourceGeneration]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    const clamped = Math.min(Math.max(Number.isFinite(volume) ? volume : 1, 0), 1);
    audio.volume = clamped;
    audio.muted = Boolean(muted || clamped === 0);
  }, [src, volume, muted, volumeSyncToken]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    if (isPlaying) {
      const f = handlersRef.current.fence;
      audio.play().catch((err) => {
        if (handlersRef.current.fence !== f) return;
        if (err?.name === 'NotAllowedError') {
          handlersRef.current.onAutoplayBlocked?.(f.playbackIdentity, f.sourceGeneration, f);
          handlersRef.current.onStatusChange?.('autoplay_blocked', f, { reason: 'Browser blocked autoplay.' });
        }
        handlersRef.current.onPlaybackStateChange?.(false, f.playbackIdentity, f.sourceGeneration, f);
      });
    } else {
      audio.pause();
    }
  }, [src, isPlaying, fence.playbackIdentity, fence.sourceGeneration]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || replayToken === lastReplayRef.current) return;
    lastReplayRef.current = replayToken;
    endedRef.current = false;
    try {
      audio.currentTime = 0;
      if (isPlaying) {
        const f = handlersRef.current.fence;
        audio.play().catch((err) => {
          if (handlersRef.current.fence !== f) return;
          if (err?.name === 'NotAllowedError') {
            handlersRef.current.onAutoplayBlocked?.(f.playbackIdentity, f.sourceGeneration, f);
          }
        });
      }
    } catch {
      // Ignore seek errors before metadata
    }
  }, [replayToken, isPlaying]);

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || resyncToken === lastResyncRef.current) return;
    lastResyncRef.current = resyncToken;
    if (isPlaying && !endedRef.current) {
      try {
        audio.play().catch(() => {});
      } catch {}
    }
  }, [resyncToken, isPlaying]);

  function handleLoadedMetadata() {
    const audio = audioRef.current;
    if (!audio) return;
    const f = handlersRef.current.fence;
    readyRef.current = true;
    const loadedDur = Number(audio.duration);
    emitSeekCapability(audio.readyState >= 1 && Number.isFinite(loadedDur) && loadedDur > 0, loadedDur, 'Duration unknown.');
    handlersRef.current.onStatusChange?.('ready', f);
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
      handlersRef.current.onSeekApplied?.(f.sourceGeneration);
    }
    handlersRef.current.onMuteState?.({
      platform: 'Local_Upload',
      muted: Boolean(audio.muted || audio.volume === 0),
      fence: f,
    });
  }

  function handleTimeUpdate() {
    const audio = audioRef.current;
    if (!audio) return;
    const f = handlersRef.current.fence;
    const isReady = audio.readyState >= 2;
    const adapterPlaying = isReady && !audio.paused && !audio.ended;
    handlersRef.current.onProgress?.({
      positionSeconds: Number(audio.currentTime) || 0,
      durationSeconds: Number.isFinite(audio.duration) ? Number(audio.duration) : 0,
      playbackIdentity: f.playbackIdentity,
      sourceGeneration: f.sourceGeneration,
      ownerEpoch: f.ownerEpoch,
      fence: f,
      adapter: 'html5_audio',
      platform: 'Local_Upload',
      observedMuted: audio.muted || audio.volume === 0,
      adapterReady: isReady,
      adapterPlaying,
      isPreview: false,
    });
  }

  function handleSeeked() {
    const audio = audioRef.current;
    if (!audio) return;
    const f = handlersRef.current.fence;
    handlersRef.current.onProgress?.({
      positionSeconds: Number(audio.currentTime) || 0,
      durationSeconds: Number.isFinite(audio.duration) ? Number(audio.duration) : 0,
      playbackIdentity: f.playbackIdentity,
      sourceGeneration: f.sourceGeneration,
      ownerEpoch: f.ownerEpoch,
      fence: f,
      adapter: 'html5_audio',
      adapterReady: audio.readyState >= 2,
      adapterPlaying: false,
      seekAck: true,
      isPreview: false,
    });
  }

  function handleEnded() {
    if (endedRef.current) return;
    endedRef.current = true;
    const audio = audioRef.current;
    const f = handlersRef.current.fence;
    if (audio) {
      const dur = Number.isFinite(audio.duration) ? Number(audio.duration) : 0;
      const pos = Number(audio.currentTime) || dur || 0;
      handlersRef.current.onProgress?.({
        positionSeconds: pos,
        durationSeconds: dur,
        playbackIdentity: f.playbackIdentity,
        sourceGeneration: f.sourceGeneration,
        ownerEpoch: f.ownerEpoch,
        fence: f,
        adapter: 'html5_audio',
        adapterReady: true,
        adapterPlaying: false,
        ended: true,
        isPreview: false,
      });
    }
    handlersRef.current.onEnded?.(f.playbackIdentity, f.sourceGeneration, f);
  }

  return (
    <div className="audio-frame">
      <audio
        ref={audioRef}
        controls
        preload="metadata"
        src={src}
        onLoadedMetadata={handleLoadedMetadata}
        onCanPlay={() => {
          readyRef.current = true;
          const dur = Number(audioRef.current?.duration);
          emitSeekCapability(Number.isFinite(dur) && dur > 0, dur, 'Duration unknown.');
          handlersRef.current.onStatusChange?.('ready', handlersRef.current.fence);
        }}
        onWaiting={() => handlersRef.current.onStatusChange?.('buffering', handlersRef.current.fence)}
        onStalled={() => handlersRef.current.onStatusChange?.('stalled', handlersRef.current.fence)}
        onVolumeChange={(e) => {
          const el = e.currentTarget;
          handlersRef.current.onMuteState?.({
            platform: 'Local_Upload',
            muted: Boolean(el.muted || el.volume === 0),
            fence: handlersRef.current.fence,
          });
        }}
        onSeeked={handleSeeked}
        onTimeUpdate={handleTimeUpdate}
        onEnded={handleEnded}
        onPlaying={() => {
          endedRef.current = false;
          const f = handlersRef.current.fence;
          handlersRef.current.onStatusChange?.('playing', f);
          handlersRef.current.onPlaybackStateChange?.(true, f.playbackIdentity, f.sourceGeneration, f);
        }}
        onPause={() => {
          const f = handlersRef.current.fence;
          if (!endedRef.current) {
            handlersRef.current.onStatusChange?.('paused', f);
          }
          handlersRef.current.onPlaybackStateChange?.(false, f.playbackIdentity, f.sourceGeneration, f);
        }}
      >
        Your browser can&apos;t play this audio file.
      </audio>
    </div>
  );
});

const YOUTUBE_ERROR_CODES = new Set([2, 5, 100, 101, 150]);
const SPOTIFY_READY_TIMEOUT_MS = 12000;

const YouTubePlayer = forwardRef(function YouTubePlayer({
  track,
  stream,
  isPlaying,
  volume = 1,
  muted = false,
  volumeSyncToken = 0,
  initialSeekSeconds = null,
  onSeekApplied,
  replayToken = 0,
  resyncToken = 0,
  fence,
  stopSignal = 0,
  onEnded,
  onPlaybackStateChange,
  onEmbedFailure,
  onProgress,
  onStatusChange,
  onMuteState,
  onSeekCapabilityChange,
}, ref) {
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
  const lastResyncRef = useRef(resyncToken);
  const endedRef = useRef(false);
  const hasStartedRef = useRef(false);
  const reportedFailureRef = useRef(false);
  const playTimersRef = useRef([]);
  const progressTimerRef = useRef(0);
  const ignorePauseUntilRef = useRef(0);
  const handlersRef = useRef({
    onEnded,
    onPlaybackStateChange,
    onEmbedFailure,
    onProgress,
    onSeekApplied,
    onStatusChange,
    onMuteState,
    onSeekCapabilityChange,
    fence,
  });
  const [apiFailed, setApiFailed] = useState(false);
  const seekConfirmTimerRef = useRef(0);
  const lastCapDurRef = useRef(0);
  const videoId = stream.external_track_id || track?.external_id;
  const fallbackSrc = `${stream.embed_url}${stream.embed_url.includes('?') ? '&' : '?'}enablejsapi=1&autoplay=${isPlaying ? 1 : 0}&origin=${encodeURIComponent(window.location.origin)}`;

  isPlayingRef.current = isPlaying;
  volumeRef.current = volume;
  mutedRef.current = muted;
  initialSeekRef.current = initialSeekSeconds;
  handlersRef.current = {
    onEnded,
    onPlaybackStateChange,
    onEmbedFailure,
    onProgress,
    onSeekApplied,
    onStatusChange,
    onMuteState,
    onSeekCapabilityChange,
    fence,
  };

  function emitYouTubeCapability(canSeek, durationSeconds = 0, reason = '') {
    lastCapDurRef.current = durationSeconds > 0 ? durationSeconds : 0;
    handlersRef.current.onSeekCapabilityChange?.({
      canSeek: Boolean(canSeek && durationSeconds > 0),
      platform: 'YouTube',
      isPreview: false,
      durationSeconds: lastCapDurRef.current,
      reason: canSeek ? '' : reason,
      fence: handlersRef.current.fence,
    });
  }

  useImperativeHandle(ref, () => ({
    seekTo(targetSeconds, commandFence) {
      const f = handlersRef.current.fence;
      if (!isCommandFenceMatch(f, commandFence)) return false;
      const player = playerRef.current;
      if (!player || !readyRef.current) return false;
      let dur = 0;
      try { dur = Number(player.getDuration?.()) || 0; } catch { dur = 0; }
      if (!Number.isFinite(dur) || dur <= 0) return false;
      const target = Number(targetSeconds);
      if (!Number.isFinite(target)) return false;
      const clamped = Math.min(Math.max(target, 0), dur);
      try {
        player.seekTo?.(clamped, true);
        if (seekConfirmTimerRef.current) window.clearTimeout(seekConfirmTimerRef.current);
        const capturedFence = f;
        seekConfirmTimerRef.current = window.setTimeout(() => {
          if (!playerRef.current || !isCommandFenceMatch(handlersRef.current.fence, capturedFence)) return;
          try {
            const confirmedPos = Number(playerRef.current.getCurrentTime?.());
            const confirmedDur = Number(playerRef.current.getDuration?.()) || dur;
            if (Number.isFinite(confirmedPos) && confirmedPos >= 0) {
              handlersRef.current.onProgress?.({
                positionSeconds: confirmedPos,
                durationSeconds: confirmedDur,
                playbackIdentity: capturedFence.playbackIdentity,
                sourceGeneration: capturedFence.sourceGeneration,
                ownerEpoch: capturedFence.ownerEpoch,
                fence: capturedFence,
                adapter: 'youtube_iframe',
                platform: 'YouTube',
                adapterReady: readyRef.current,
                adapterPlaying: false,
                seekAck: true,
                isPreview: false,
              });
            }
          } catch {}
        }, 120);
        return true;
      } catch {
        return false;
      }
    },
  }), []);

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
        const f = handlersRef.current.fence;
        const pos = Number(playerRef.current.getCurrentTime?.()) || 0;
        const dur = Number(playerRef.current.getDuration?.()) || 0;
        const state = playerRef.current.getPlayerState?.();
        const adapterPlaying = window.YT?.PlayerState?.PLAYING != null && state === window.YT.PlayerState.PLAYING;
        const observedMuted = typeof playerRef.current.isMuted === 'function'
          ? Boolean(playerRef.current.isMuted() || playerRef.current.getVolume?.() === 0)
          : null;
        if (observedMuted != null) {
          handlersRef.current.onMuteState?.({
            platform: 'YouTube',
            muted: observedMuted,
            fence: f,
          });
        }
        handlersRef.current.onProgress?.({
          positionSeconds: pos,
          durationSeconds: dur,
          playbackIdentity: f.playbackIdentity,
          sourceGeneration: f.sourceGeneration,
          ownerEpoch: f.ownerEpoch,
          fence: f,
          adapter: 'youtube_iframe',
          platform: 'YouTube',
          observedMuted,
          adapterReady: readyRef.current,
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
    readyRef.current = false;
    handlersRef.current.onStatusChange?.('loading', handlersRef.current.fence);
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
              const f = handlersRef.current.fence;
              const target = event.target;
              try {
                const eff = Math.min(Math.max(Number(volumeRef.current) || 0, 0), 1);
                target.setVolume?.(Math.round(eff * 100));
                if (mutedRef.current || eff === 0) target.mute?.();
                else target.unMute?.();
              } catch {
                // Ignore volume error
              }
              handlersRef.current.onStatusChange?.('ready', f);
              try {
                const readyDur = Number(target.getDuration?.()) || 0;
                emitYouTubeCapability(readyDur > 0, readyDur, 'Duration unknown.');
              } catch {
                emitYouTubeCapability(false, 0, 'Duration unknown.');
              }
              if (!seekAppliedRef.current && Number.isFinite(initialSeekRef.current) && initialSeekRef.current > 0) {
                try {
                  target.seekTo?.(initialSeekRef.current, true);
                } catch {
                  // Ignore seek error
                }
                seekAppliedRef.current = true;
                handlersRef.current.onSeekApplied?.(f.sourceGeneration);
              }
              if (isPlayingRef.current) schedulePlay(target);
            },
            onError: (event) => {
              if (cancelled || reportedFailureRef.current) return;
              const code = Number(event?.data);
              if (!YOUTUBE_ERROR_CODES.has(code)) return;
              stopProgressPolling();
              reportedFailureRef.current = true;
              const f = handlersRef.current.fence;
              handlersRef.current.onStatusChange?.('error', f, { reason: `YouTube error (${code}).` });
              handlersRef.current.onEmbedFailure?.('embed_error', {
                playbackIdentity: f.playbackIdentity,
                sourceGeneration: f.sourceGeneration,
                ownerEpoch: f.ownerEpoch,
                fence: f,
                platform: 'YouTube',
                externalTrackId: videoId,
                code,
              });
            },
            onStateChange: (event) => {
              if (cancelled) return;
              const states = window.YT?.PlayerState || {};
              const f = handlersRef.current.fence;
              if (event.data === states.BUFFERING) {
                handlersRef.current.onStatusChange?.('buffering', f);
              } else if (event.data === states.PLAYING) {
                endedRef.current = false;
                hasStartedRef.current = true;
                readyRef.current = true;
                try {
                  const playingDur = Number(playerRef.current?.getDuration?.()) || 0;
                  if (playingDur > 0 && playingDur !== lastCapDurRef.current) {
                    emitYouTubeCapability(true, playingDur, '');
                  }
                } catch {}
                startProgressPolling(() => cancelled);
                handlersRef.current.onStatusChange?.('playing', f);
                handlersRef.current.onPlaybackStateChange?.(true, f.playbackIdentity, f.sourceGeneration, f);
              } else if (event.data === states.CUED && isPlayingRef.current) {
                event.target.playVideo?.();
              } else if (event.data === states.PAUSED && hasStartedRef.current && !endedRef.current) {
                stopProgressPolling();
                if (Date.now() < ignorePauseUntilRef.current && isPlayingRef.current) return;
                handlersRef.current.onStatusChange?.('paused', f);
                handlersRef.current.onPlaybackStateChange?.(false, f.playbackIdentity, f.sourceGeneration, f);
              } else if (event.data === states.ENDED && !endedRef.current) {
                endedRef.current = true;
                stopProgressPolling();
                try {
                  const pos = Number(playerRef.current?.getCurrentTime?.()) || 0;
                  const dur = Number(playerRef.current?.getDuration?.()) || 0;
                  handlersRef.current.onProgress?.({
                    positionSeconds: dur > 0 ? Math.max(pos, dur) : pos,
                    durationSeconds: dur,
                    playbackIdentity: f.playbackIdentity,
                    sourceGeneration: f.sourceGeneration,
                    ownerEpoch: f.ownerEpoch,
                    fence: f,
                    adapter: 'youtube_iframe',
                    adapterReady: true,
                    adapterPlaying: false,
                    ended: true,
                    isPreview: false,
                  });
                } catch {
                  // Ignore terminal sample error
                }
                handlersRef.current.onStatusChange?.('ended', f);
                handlersRef.current.onEnded?.(f.playbackIdentity, f.sourceGeneration, f);
              }
            },
          },
        });
      })
      .catch(() => {
        if (!cancelled) {
          setApiFailed(true);
          handlersRef.current.onStatusChange?.('error', handlersRef.current.fence, {
            reason: 'YouTube controls could not be loaded.',
          });
        }
      });

    return () => {
      cancelled = true;
      clearPlayTimers();
      if (seekConfirmTimerRef.current) window.clearTimeout(seekConfirmTimerRef.current);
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
  }, [volume, muted, volumeSyncToken]);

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
    const player = playerRef.current;
    if (!player || resyncToken === lastResyncRef.current) return;
    lastResyncRef.current = resyncToken;
    if (isPlayingRef.current && !endedRef.current) {
      schedulePlay(player);
    }
  }, [resyncToken]);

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
  );
});

const SpotifyPlayer = forwardRef(function SpotifyPlayer({
  track,
  stream,
  isPlaying,
  replayToken = 0,
  resyncToken = 0,
  fence,
  stopSignal = 0,
  onEnded,
  onPlaybackStateChange,
  onEmbedFailure,
  onProgress,
  onStatusChange,
  onRetryPlayback,
  onSeekCapabilityChange,
}, ref) {
  const title = track?.title || 'Selected track';
  const targetRef = useRef(null);
  const controllerRef = useRef(null);
  const isPlayingRef = useRef(isPlaying);
  const lastReplayRef = useRef(replayToken);
  const lastResyncRef = useRef(resyncToken);
  const handlersRef = useRef({
    onEnded,
    onPlaybackStateChange,
    onEmbedFailure,
    onProgress,
    onStatusChange,
    onSeekCapabilityChange,
    fence,
  });
  const trackKnownDurationRef = useRef(0);
  const lastDurationSecondsRef = useRef(0);
  const isPreviewRef = useRef(false);
  const pendingSeekFenceRef = useRef(null);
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
  handlersRef.current = {
    onEnded,
    onPlaybackStateChange,
    onEmbedFailure,
    onProgress,
    onStatusChange,
    onSeekCapabilityChange,
    fence,
  };

  function emitSpotifyCapability(durationSeconds = lastDurationSecondsRef.current, isPreview = isPreviewRef.current) {
    const canCallSeek = Boolean(
      isReadyRef.current &&
      typeof controllerRef.current?.seek === 'function' &&
      !isPreview &&
      durationSeconds > 0
    );
    const reason = isPreview
      ? 'Preview clips cannot be scrubbed.'
      : typeof controllerRef.current?.seek !== 'function'
        ? 'Seeking unavailable in Spotify embed.'
        : durationSeconds <= 0
          ? 'Duration unknown.'
          : '';
    handlersRef.current.onSeekCapabilityChange?.({
      canSeek: canCallSeek,
      platform: 'Spotify',
      isPreview: Boolean(isPreview),
      durationSeconds: durationSeconds > 0 ? durationSeconds : 0,
      reason,
      fence: handlersRef.current.fence,
    });
  }

  useImperativeHandle(ref, () => ({
    seekTo(targetSeconds, commandFence) {
      const f = handlersRef.current.fence;
      if (!isCommandFenceMatch(f, commandFence)) return false;
      const controller = controllerRef.current;
      if (
        !isReadyRef.current ||
        !controller ||
        typeof controller.seek !== 'function' ||
        isPreviewRef.current ||
        lastDurationSecondsRef.current <= 0
      ) {
        return false;
      }
      const target = Number(targetSeconds);
      if (!Number.isFinite(target)) return false;
      const clamped = Math.min(Math.max(target, 0), lastDurationSecondsRef.current);
      try {
        pendingSeekFenceRef.current = f;
        controller.seek(Math.floor(clamped));
        return true;
      } catch {
        pendingSeekFenceRef.current = null;
        return false;
      }
    },
  }), []);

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
      if (handlersRef.current.fence.sourceGeneration !== capturedGen) return;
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
        if (handlersRef.current.fence.sourceGeneration === capturedGen) kickPlay();
      }, 500);
      const t2 = window.setTimeout(() => {
        if (handlersRef.current.fence.sourceGeneration === capturedGen) kickPlay();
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
    handlersRef.current.onStatusChange?.('loading', handlersRef.current.fence);
    readyTimerRef.current = window.setTimeout(() => {
      if (cancelled || isReadyRef.current || hasStartedRef.current || reportedFailureRef.current) return;
      reportedFailureRef.current = true;
      const f = handlersRef.current.fence;
      handlersRef.current.onStatusChange?.('error', f, { reason: 'Spotify player did not finish loading in time.' });
      handlersRef.current.onEmbedFailure?.('load_timeout', {
        playbackIdentity: f.playbackIdentity,
        sourceGeneration: f.sourceGeneration,
        ownerEpoch: f.ownerEpoch,
        fence: f,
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
              scheduleUriSettle(handlersRef.current.fence.sourceGeneration);
              return true;
            };
            controller.addListener('playback_started', () => {
              if (cancelled || awaitingUriRef.current) return;
              isReadyRef.current = true;
              clearReadyTimer();
              hasStartedRef.current = true;
              endedRef.current = false;
              window.clearTimeout(playTimerRef.current);
              const f = handlersRef.current.fence;
              handlersRef.current.onStatusChange?.('playing', f);
              handlersRef.current.onPlaybackStateChange?.(true, f.playbackIdentity, f.sourceGeneration, f);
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

              const f = handlersRef.current.fence;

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
                const capturedGen = f.sourceGeneration;
                const t = window.setTimeout(() => {
                  if (!cancelled && handlersRef.current.fence.sourceGeneration === capturedGen) kickPlay();
                }, 80);
                kickTimersRef.current.push(t);
              }
              if (endedRef.current) return;

              const durationSeconds = duration > 0 ? duration / 1000 : 0;
              const knownFull = trackKnownDurationRef.current;
              const isPreview = durationSeconds > 0 && durationSeconds <= 31 && knownFull > 45;
              const capChanged = durationSeconds !== lastDurationSecondsRef.current || isPreview !== isPreviewRef.current;
              lastDurationSecondsRef.current = durationSeconds;
              isPreviewRef.current = isPreview;
              if (capChanged) emitSpotifyCapability(durationSeconds, isPreview);

              if (pendingSeekFenceRef.current && isCommandFenceMatch(f, pendingSeekFenceRef.current)) {
                pendingSeekFenceRef.current = null;
                handlersRef.current.onProgress?.({
                  positionSeconds: position / 1000,
                  durationSeconds,
                  playbackIdentity: f.playbackIdentity,
                  sourceGeneration: f.sourceGeneration,
                  ownerEpoch: f.ownerEpoch,
                  fence: f,
                  adapter: 'spotify_iframe',
                  adapterReady: isReadyRef.current,
                  adapterPlaying: false,
                  seekAck: true,
                  isPreview,
                });
              }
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
                  playbackIdentity: f.playbackIdentity,
                  sourceGeneration: f.sourceGeneration,
                  ownerEpoch: f.ownerEpoch,
                  fence: f,
                  adapter: 'spotify_iframe',
                  adapterReady: isReadyRef.current,
                  adapterPlaying: true,
                  isPreview,
                });
              }

              if (reachedEnd) {
                endedRef.current = true;
                handlersRef.current.onProgress?.({
                  positionSeconds: (wrappedToStart ? duration : position) / 1000,
                  durationSeconds,
                  playbackIdentity: f.playbackIdentity,
                  sourceGeneration: f.sourceGeneration,
                  ownerEpoch: f.ownerEpoch,
                  fence: f,
                  adapter: 'spotify_iframe',
                  adapterReady: true,
                  adapterPlaying: false,
                  ended: true,
                  isPreview,
                });
                lastPositionRef.current = position;
                handlersRef.current.onStatusChange?.('ended', f);
                handlersRef.current.onEnded?.(f.playbackIdentity, f.sourceGeneration, f);
                return;
              }

              if (paused === false) {
                hasStartedRef.current = true;
                spotifyAutoStartRef.current = false;
                window.clearTimeout(playTimerRef.current);
                handlersRef.current.onStatusChange?.('playing', f);
                handlersRef.current.onPlaybackStateChange?.(true, f.playbackIdentity, f.sourceGeneration, f);
              } else if (paused === true) {
                if (isPlayingRef.current && spotifyAutoStartRef.current) {
                  if (Date.now() >= ignorePauseUntilRef.current) kickPlay();
                } else if (hasStartedRef.current && Date.now() >= ignorePauseUntilRef.current) {
                  handlersRef.current.onStatusChange?.('paused', f);
                  handlersRef.current.onPlaybackStateChange?.(false, f.playbackIdentity, f.sourceGeneration, f);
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
              handlersRef.current.onStatusChange?.('ready', handlersRef.current.fence);
              emitSpotifyCapability(lastDurationSecondsRef.current, isPreviewRef.current);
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
          const f = handlersRef.current.fence;
          handlersRef.current.onStatusChange?.('error', f, { reason: 'Spotify player controls could not be loaded.' });
          handlersRef.current.onEmbedFailure?.('embed_error', {
            playbackIdentity: f.playbackIdentity,
            sourceGeneration: f.sourceGeneration,
            ownerEpoch: f.ownerEpoch,
            fence: f,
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
      pendingSeekFenceRef.current = null;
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
    scheduleUriSettle(handlersRef.current.fence.sourceGeneration);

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
    if (!controller || resyncToken === lastResyncRef.current) return;
    lastResyncRef.current = resyncToken;
    if (isPlayingRef.current && !endedRef.current) {
      kickCountRef.current = 0;
      kickPlay();
    }
  }, [resyncToken]);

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
});

const SoundCloudPlayer = forwardRef(function SoundCloudPlayer({
  track,
  stream,
  isPlaying,
  volume = 1,
  muted = false,
  volumeSyncToken = 0,
  initialSeekSeconds = null,
  onSeekApplied,
  replayToken = 0,
  resyncToken = 0,
  fence,
  stopSignal = 0,
  onEnded,
  onPlaybackStateChange,
  onEmbedFailure,
  onProgress,
  onStatusChange,
  onMuteState,
  onSeekCapabilityChange,
}, ref) {
  const iframeRef = useRef(null);
  const widgetRef = useRef(null);
  const readyRef = useRef(false);
  const isPlayingRef = useRef(isPlaying);
  const volumeRef = useRef(muted ? 0 : volume);
  const initialSeekRef = useRef(initialSeekSeconds);
  const seekAppliedRef = useRef(false);
  const lastReplayRef = useRef(replayToken);
  const lastResyncRef = useRef(resyncToken);
  const durationMsRef = useRef(0);
  const observedMutedRef = useRef(null);
  const lastVolumeCheckAtRef = useRef(0);
  const scPlayingRef = useRef(false);
  const endedRef = useRef(false);
  const reportedFailureRef = useRef(false);
  const handlersRef = useRef({
    onEnded,
    onPlaybackStateChange,
    onEmbedFailure,
    onProgress,
    onSeekApplied,
    onStatusChange,
    onMuteState,
    onSeekCapabilityChange,
    fence,
  });
  const [apiFailed, setApiFailed] = useState(false);

  isPlayingRef.current = isPlaying;
  volumeRef.current = muted ? 0 : volume;
  initialSeekRef.current = initialSeekSeconds;
  handlersRef.current = {
    onEnded,
    onPlaybackStateChange,
    onEmbedFailure,
    onProgress,
    onSeekApplied,
    onStatusChange,
    onMuteState,
    onSeekCapabilityChange,
    fence,
  };

  function emitSoundCloudCapability(canSeek, durationMs = durationMsRef.current, reason = '') {
    const durSec = durationMs > 0 ? durationMs / 1000 : 0;
    handlersRef.current.onSeekCapabilityChange?.({
      canSeek: Boolean(canSeek && durSec > 0),
      platform: 'SoundCloud',
      isPreview: false,
      durationSeconds: durSec,
      reason: canSeek ? '' : reason,
      fence: handlersRef.current.fence,
    });
  }

  useImperativeHandle(ref, () => ({
    seekTo(targetSeconds, commandFence) {
      const f = handlersRef.current.fence;
      if (!isCommandFenceMatch(f, commandFence)) return false;
      const widget = widgetRef.current;
      if (!widget || !readyRef.current || durationMsRef.current <= 0) return false;
      const target = Number(targetSeconds);
      if (!Number.isFinite(target)) return false;
      const clampedMs = Math.min(Math.max(target * 1000, 0), durationMsRef.current);
      try {
        widget.seekTo?.(clampedMs);
        const capturedFence = f;
        window.setTimeout(() => {
          if (!widgetRef.current || !isCommandFenceMatch(handlersRef.current.fence, capturedFence)) return;
          try {
            widgetRef.current.getPosition?.((posMs) => {
              if (!isCommandFenceMatch(handlersRef.current.fence, capturedFence)) return;
              if (Number.isFinite(posMs) && posMs >= 0) {
                handlersRef.current.onProgress?.({
                  positionSeconds: posMs / 1000,
                  durationSeconds: durationMsRef.current > 0 ? durationMsRef.current / 1000 : 0,
                  playbackIdentity: capturedFence.playbackIdentity,
                  sourceGeneration: capturedFence.sourceGeneration,
                  ownerEpoch: capturedFence.ownerEpoch,
                  fence: capturedFence,
                  adapter: 'soundcloud_widget',
                  platform: 'SoundCloud',
                  adapterReady: readyRef.current,
                  adapterPlaying: false,
                  seekAck: true,
                  isPreview: false,
                });
              }
            });
          } catch {}
        }, 120);
        return true;
      } catch {
        return false;
      }
    },
  }), []);

  function reportSoundCloudFailure(message) {
    if (reportedFailureRef.current) return;
    reportedFailureRef.current = true;
    scPlayingRef.current = false;
    const f = handlersRef.current.fence;
    handlersRef.current.onStatusChange?.('error', f, { reason: message });
    handlersRef.current.onEmbedFailure?.('embed_error', {
      playbackIdentity: f.playbackIdentity,
      sourceGeneration: f.sourceGeneration,
      ownerEpoch: f.ownerEpoch,
      fence: f,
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
    readyRef.current = false;
    durationMsRef.current = 0;
    handlersRef.current.onStatusChange?.('loading', handlersRef.current.fence);
    loadSoundCloudWidgetApi()
      .then((SC) => {
        if (cancelled || !iframeRef.current) return;
        const widget = SC.Widget(iframeRef.current);
        widgetRef.current = widget;
        widget.bind(SC.Widget.Events.READY, () => {
          if (cancelled) return;
          readyRef.current = true;
          const f = handlersRef.current.fence;
          try {
            const eff = Math.round(Math.min(Math.max(Number(volumeRef.current) || 0, 0), 1) * 100);
            widget.setVolume?.(eff);
          } catch {
            // Ignore volume error
          }
          try {
            widget.getDuration?.((ms) => {
              if (!cancelled && Number.isFinite(ms) && ms > 0) {
                durationMsRef.current = ms;
                emitSoundCloudCapability(true, ms, '');
              }
            });
          } catch {
            // Ignore duration error
          }
          handlersRef.current.onStatusChange?.('ready', f);
          if (SC.Widget.Events.SEEK) {
            widget.bind(SC.Widget.Events.SEEK, (event) => {
              if (cancelled) return;
              const cf = handlersRef.current.fence;
              const posMs = Number(event?.currentPosition);
              if (!Number.isFinite(posMs) || posMs < 0) return;
              handlersRef.current.onProgress?.({
                positionSeconds: posMs / 1000,
                durationSeconds: durationMsRef.current > 0 ? durationMsRef.current / 1000 : 0,
                playbackIdentity: cf.playbackIdentity,
                sourceGeneration: cf.sourceGeneration,
                ownerEpoch: cf.ownerEpoch,
                fence: cf,
                adapter: 'soundcloud_widget',
                platform: 'SoundCloud',
                adapterReady: readyRef.current,
                adapterPlaying: false,
                seekAck: true,
                isPreview: false,
              });
            });
          }
          if (!seekAppliedRef.current && Number.isFinite(initialSeekRef.current) && initialSeekRef.current > 0) {
            try {
              widget.seekTo?.(initialSeekRef.current * 1000);
            } catch {
              // Ignore seek error
            }
            seekAppliedRef.current = true;
            handlersRef.current.onSeekApplied?.(f.sourceGeneration);
          }
          if (isPlayingRef.current) widget.play();
        });
        widget.bind(SC.Widget.Events.PLAY, () => {
          if (!cancelled) {
            endedRef.current = false;
            scPlayingRef.current = true;
            readyRef.current = true;
            const f = handlersRef.current.fence;
            handlersRef.current.onStatusChange?.('playing', f);
            handlersRef.current.onPlaybackStateChange?.(true, f.playbackIdentity, f.sourceGeneration, f);
          }
        });
        widget.bind(SC.Widget.Events.PAUSE, () => {
          if (!cancelled) {
            scPlayingRef.current = false;
            const f = handlersRef.current.fence;
            handlersRef.current.onStatusChange?.('paused', f);
            handlersRef.current.onPlaybackStateChange?.(false, f.playbackIdentity, f.sourceGeneration, f);
          }
        });
        if (SC.Widget.Events.PLAY_PROGRESS) {
          widget.bind(SC.Widget.Events.PLAY_PROGRESS, (event) => {
            if (cancelled) return;
            const f = handlersRef.current.fence;
            const posMs = Number(event?.currentPosition) || 0;
            const durMs = durationMsRef.current || 0;
            handlersRef.current.onProgress?.({
              positionSeconds: posMs / 1000,
              durationSeconds: durMs > 0 ? durMs / 1000 : 0,
              playbackIdentity: f.playbackIdentity,
              sourceGeneration: f.sourceGeneration,
              ownerEpoch: f.ownerEpoch,
              fence: f,
              adapter: 'soundcloud_widget',
              platform: 'SoundCloud',
              observedMuted: observedMutedRef.current,
              adapterReady: readyRef.current,
              adapterPlaying: scPlayingRef.current,
              isPreview: false,
            });
            const now = Date.now();
            if (now - lastVolumeCheckAtRef.current >= 1000) {
              lastVolumeCheckAtRef.current = now;
              widget.getVolume?.((effective) => {
                if (cancelled || handlersRef.current.fence !== f || typeof effective !== 'number') return;
                const observedMuted = effective === 0;
                if (observedMutedRef.current === observedMuted) return;
                observedMutedRef.current = observedMuted;
                handlersRef.current.onMuteState?.({ platform: 'SoundCloud', muted: observedMuted, fence: f });
              });
            }
          });
        }
        widget.bind(SC.Widget.Events.FINISH, () => {
          if (cancelled || endedRef.current) return;
          endedRef.current = true;
          scPlayingRef.current = false;
          const f = handlersRef.current.fence;
          const durSec = durationMsRef.current > 0 ? durationMsRef.current / 1000 : 0;
          handlersRef.current.onProgress?.({
            positionSeconds: durSec,
            durationSeconds: durSec,
            playbackIdentity: f.playbackIdentity,
            sourceGeneration: f.sourceGeneration,
            ownerEpoch: f.ownerEpoch,
            fence: f,
            adapter: 'soundcloud_widget',
            adapterReady: true,
            adapterPlaying: false,
            ended: true,
            isPreview: false,
          });
          handlersRef.current.onStatusChange?.('ended', f);
          handlersRef.current.onEnded?.(f.playbackIdentity, f.sourceGeneration, f);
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
      observedMutedRef.current = null;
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
  }, [volume, muted, volumeSyncToken]);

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
    const widget = widgetRef.current;
    if (!widget || resyncToken === lastResyncRef.current) return;
    lastResyncRef.current = resyncToken;
    if (isPlayingRef.current && !endedRef.current) {
      try {
        widget.play();
      } catch {}
    }
  }, [resyncToken]);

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
});

function deriveAdapterStableKey(track, stream, retryGeneration = 0) {
  const platform = stream?.platform || '';
  const retry = Number(retryGeneration) || 0;
  if (platform === 'Spotify') {
    const spotifyId = stream?.external_track_id || stream?.embed_url?.match(/\/track\/([^/?]+)/)?.[1]
      || track?.external_id || track?.master_track_id || 'unknown';
    return `spotify:${spotifyId}:${retry}`;
  }
  if (platform === 'YouTube') {
    const videoId = stream?.external_track_id || track?.external_id || track?.master_track_id || 'unknown';
    return `yt:${videoId}:${retry}`;
  }
  if (platform === 'SoundCloud') {
    const scId = stream?.external_track_id || track?.external_id || stream?.canonical_url || track?.master_track_id || 'unknown';
    return `sc:${scId}:${retry}`;
  }
  if (platform === 'Local_Upload') {
    const uploadMatch = typeof stream?.stream_uri === 'string'
      ? stream.stream_uri.match(/^\/api\/uploads\/(\d+)\/stream$/)
      : null;
    const localId = uploadMatch ? uploadMatch[1] : (track?.master_track_id || track?.external_id || 'unknown');
    return `local:${localId}:${retry}`;
  }
  return `${platform || 'none'}:${track?.master_track_id || track?.external_id || 'none'}:${retry}`;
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
  anchorRef = null,
  isStageVisible = true,
  expanded = false,
  isNarrowOverlayPanel = false,
  hasBlockingOverlay = false,
  onMeasuredStageHeight = null,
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
  autoplayBlocked = false,
  onResumeAutoplay,
  observedState = 'idle',
  observedReason = '',
  unexpectedMute = null,
  volume = 1,
  muted = false,
  initialSeekSeconds = null,
  onSeekApplied,
  replayToken = 0,
  playbackIdentity,
  sourceGeneration = 0,
  ownerEpoch = 0,
  retryGeneration = 0,
  onTrackEnded,
  onPlaybackStateChange,
  onAutoplayBlocked,
  onProgress,
  onStatusChange,
  onMuteState,
  onStallTick,
  onUnmute,
  onSeekCapabilityChange,
}, ref) {
  const [stopSignal, setStopSignal] = useState(0);
  const [resyncToken, setResyncToken] = useState(0);
  const [volumeSyncToken, setVolumeSyncToken] = useState(0);
  const [overlayStackSize, setOverlayStackSize] = useState(() => getOverlayStackSize());
  const [hostBounds, setHostBounds] = useState(() => ({
    parked: true,
    reason: 'init',
    top: 0,
    left: -9999,
    width: 340,
    height: 192,
    clipPath: 'none',
    zIndex: 0,
  }));
  const hostContainerRef = useRef(null);
  const mediaLayerRef = useRef(null);
  const retainedMediaRef = useRef(null);
  const activeAdapterRef = useRef(null);
  const lastReportedHeightRef = useRef(0);

  // Keep live overlayStack membership synced so any menu/dialog/sheet immediately parks & inerts the iframe host
  useEffect(() => {
    setOverlayStackSize(getOverlayStackSize());
    return subscribeOverlayStack((size) => {
      setOverlayStackSize(size);
    });
  }, []);

  const effectivelyBlocked = Boolean(hasBlockingOverlay || overlayStackSize > 0);

  const fence = useMemo(
    () => createAdapterFence({ playbackIdentity, sourceGeneration, ownerEpoch }),
    [playbackIdentity, sourceGeneration, ownerEpoch]
  );

  // Reset seek capability whenever track, stream, or fence changes
  useEffect(() => {
    if (!track || !stream || error || fallbackExhausted) {
      onSeekCapabilityChange?.({
        canSeek: false,
        platform: stream?.platform || '',
        isPreview: false,
        durationSeconds: 0,
        reason: error || 'No seekable source ready.',
        fence,
      });
      return;
    }
    onSeekCapabilityChange?.({
      canSeek: false,
      platform: stream.platform || '',
      isPreview: false,
      durationSeconds: 0,
      reason: 'Waiting for player to finish loading…',
      fence,
    });
  }, [track, stream?.platform, stream?.external_track_id, error, fallbackExhausted, fence, onSeekCapabilityChange]);

  // Stall watchdog: only triggers when play intent is active and no error/end/autoplay block
  useEffect(() => {
    if (!isPlaying || !track || !stream || error || fallbackExhausted || autoplayBlocked || unexpectedMute) {
      return undefined;
    }
    const id = window.setInterval(() => {
      if (observedState === 'stalled') {
        onStatusChange?.('recovering', fence);
        setResyncToken((n) => n + 1);
      } else {
        onStallTick?.(Date.now());
      }
    }, 2000);
    return () => window.clearInterval(id);
  }, [isPlaying, track, stream, error, fallbackExhausted, autoplayBlocked, unexpectedMute, observedState, fence, onStallTick, onStatusChange]);

  // Track anchor, scroll container, visual viewport, and occluders so host clips cleanly without stretching or bleeding over UI
  useLayoutEffect(() => {
    if (!isStageVisible || !anchorRef?.current) {
      setHostBounds((prev) => (prev.parked ? prev : {
        parked: true,
        reason: 'hidden',
        top: 0,
        left: -9999,
        width: 340,
        height: 192,
        clipPath: 'none',
        zIndex: 0,
      }));
      return undefined;
    }
    const el = anchorRef.current;
    const scrollContainer = typeof el.closest === 'function' ? el.closest('.right-panel-scroll') : null;
    let rafId = 0;

    const getViewportRect = () => {
      const vv = typeof window !== 'undefined' ? window.visualViewport : null;
      if (vv && vv.width > 0 && vv.height > 0) {
        return {
          top: vv.offsetTop || 0,
          left: vv.offsetLeft || 0,
          width: vv.width,
          height: vv.height,
        };
      }
      return {
        top: 0,
        left: 0,
        width: typeof window !== 'undefined' ? window.innerWidth : 1280,
        height: typeof window !== 'undefined' ? window.innerHeight : 800,
      };
    };

    const getOccluderRects = () => {
      if (expanded || typeof document === 'undefined') return [];
      const rects = [];
      const selectors = ['.shell-header', '.player-dock', '.mobile-nav', '.library-sidebar.is-drawer-open'];
      for (const selector of selectors) {
        const node = document.querySelector(selector);
        if (!node) continue;
        // Skip occluders on the same panel overlay layer when narrow panel sits above them
        if (isNarrowOverlayPanel && (selector === '.shell-header' || selector === '.player-dock')) {
          continue;
        }
        const rect = node.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          rects.push(rect);
        }
      }
      return rects;
    };

    const measure = () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = window.requestAnimationFrame(() => {
        const anchorRect = el.getBoundingClientRect();
        const scrollContainerRect = scrollContainer ? scrollContainer.getBoundingClientRect() : null;
        const viewportRect = getViewportRect();
        const occluderRects = getOccluderRects();

        // Sync reserved stage height to NowPlayingPanel so anchor never overlaps metadata below
        const activePlatform = track ? (stream?.platform || '') : '';
        const stageDims = getProviderStageDimensions({
          platform: activePlatform,
          expanded,
          containerWidth: anchorRect.width || 320,
        });
        const mediaRect = !effectivelyBlocked
          ? mediaLayerRef.current?.getBoundingClientRect?.()
          : null;
        const desiredHeight = mediaRect && mediaRect.height >= 40 && track && stream
          ? Math.round(mediaRect.height)
          : stageDims.height;
        if (onMeasuredStageHeight && desiredHeight > 0 && desiredHeight !== lastReportedHeightRef.current) {
          lastReportedHeightRef.current = desiredHeight;
          onMeasuredStageHeight(desiredHeight);
        }

        const nextBounds = computeEmbedHostBounds({
          anchorRect,
          scrollContainerRect,
          viewportRect,
          occluderRects,
          hasBlockingOverlay: effectivelyBlocked,
          expanded,
          isNarrowOverlayPanel,
        });

        setHostBounds((prev) => {
          if (
            prev.parked === nextBounds.parked &&
            prev.top === nextBounds.top &&
            prev.left === nextBounds.left &&
            prev.width === nextBounds.width &&
            prev.height === nextBounds.height &&
            prev.clipPath === nextBounds.clipPath &&
            prev.zIndex === nextBounds.zIndex
          ) {
            return prev;
          }
          return nextBounds;
        });
      });
    };

    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    if (scrollContainer) ro?.observe(scrollContainer);
    if (mediaLayerRef.current) ro?.observe(mediaLayerRef.current);
    scrollContainer?.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure, { passive: true });
    window.addEventListener('scroll', measure, { passive: true, capture: true });
    window.visualViewport?.addEventListener('resize', measure, { passive: true });
    window.visualViewport?.addEventListener('scroll', measure, { passive: true });
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      ro?.disconnect();
      scrollContainer?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, { capture: true });
      window.visualViewport?.removeEventListener('resize', measure);
      window.visualViewport?.removeEventListener('scroll', measure);
    };
  }, [
    isStageVisible,
    anchorRef,
    track,
    stream?.platform,
    loading,
    fallbackLoading,
    error,
    expanded,
    isNarrowOverlayPanel,
    effectivelyBlocked,
    onMeasuredStageHeight,
  ]);

  useImperativeHandle(ref, () => ({
    stopPlaybackNow() {
      try {
        hostContainerRef.current?.querySelectorAll('audio, video').forEach((el) => {
          try { el.pause?.(); } catch {}
        });
      } catch {}
      setStopSignal((s) => s + 1);
    },
    recoverPlayback() {
      setResyncToken((n) => n + 1);
    },
    syncVolume() {
      setVolumeSyncToken((n) => n + 1);
    },
    seekTo(targetSeconds, commandFence) {
      if (!isCommandFenceMatch(fence, commandFence)) return false;
      const adapter = activeAdapterRef.current;
      if (!adapter || typeof adapter.seekTo !== 'function') return false;
      return adapter.seekTo(targetSeconds, commandFence);
    },
  }), [fence]);

  const currentKey = deriveAdapterStableKey(track, stream, retryGeneration);
  const mediaScope = `${sourceGeneration}:${retryGeneration}`;
  const retained = retainedMediaRef.current;
  const streamReady = stream?.platform === 'Local_Upload'
    ? Boolean(localAudioSrc)
    : Boolean(stream?.embed_url && stream?.embed_valid !== false);
  if (!track) retainedMediaRef.current = null;
  if (
    track && streamReady
    && (retained?.scope !== mediaScope || retained?.key !== currentKey)
  ) {
    retainedMediaRef.current = { scope: mediaScope, key: currentKey, stream, localAudioSrc };
  }
  const retainedMedia = retainedMediaRef.current?.scope === mediaScope
    && (!stream?.platform || retainedMediaRef.current.key === currentKey)
    ? retainedMediaRef.current
    : null;
  const mediaStream = retainedMedia?.stream || stream;
  const mediaAudioSrc = retainedMedia?.localAudioSrc || localAudioSrc;
  const platform = mediaStream?.platform || '';
  const isLocal = platform === 'Local_Upload';
  const hasEmbed = Boolean(mediaStream?.embed_url) && mediaStream?.embed_valid !== false;
  const openUrl =
    stream?.canonical_url ||
    (stream?.stream_uri?.startsWith('http') ? stream.stream_uri : null);
  const stableAdapterKey = retainedMedia?.key || currentKey;

  // Position cleanly over NowPlayingPanel anchor when visible; otherwise park offscreen with nonzero geometry!
  const parkedOffscreen = !isStageVisible || hostBounds.parked;
  const wrapperStyle = parkedOffscreen
    ? {
        position: 'fixed',
        left: '-9999px',
        top: 0,
        width: '340px',
        height: '192px',
        visibility: 'hidden',
        pointerEvents: 'none',
        overflow: 'hidden',
        zIndex: 0,
      }
    : {
        position: 'fixed',
        top: `${hostBounds.top}px`,
        left: `${hostBounds.left}px`,
        width: `${hostBounds.width}px`,
        visibility: 'visible',
        pointerEvents: 'auto',
        ...(hostBounds.clipPath && hostBounds.clipPath !== 'none' ? { clipPath: hostBounds.clipPath } : {}),
        zIndex: hostBounds.zIndex,
      };

  // Overlay layer strictly handles in-stage non-iframe states (no duplicate autoplay/mute/retry/error alerts!)
  const showOverlay = Boolean(
    !track ||
    fallbackLoading ||
    (loading && !stream) ||
    (!fallbackLoading && !loading && !error && !fallbackExhausted && !stream) ||
    (isLocal && !localAudioSrc) ||
    (!isLocal && !hasEmbed && !error && !fallbackExhausted)
  );

  // Keep reference to onUnmute prop so playback unmute wiring stays explicit across components
  void onUnmute;

  return (
    <div
      ref={hostContainerRef}
      className={`persistent-root-host ${parkedOffscreen ? 'is-parked' : 'is-anchored'} ${expanded ? 'is-expanded' : ''}`.trim()}
      style={wrapperStyle}
      aria-hidden={parkedOffscreen || undefined}
      inert={parkedOffscreen || undefined}
      data-adapter-key={stableAdapterKey}
    >
      {/* Persistent media layer: NEVER unmounted during transient loading, error, fallback-loading, or recovery */}
      <div ref={mediaLayerRef} className="persistent-media-layer">
        {track && mediaStream && isLocal && mediaAudioSrc && (
          <LocalAudio
            ref={activeAdapterRef}
            key={stableAdapterKey}
            src={mediaAudioSrc}
            isPlaying={isPlaying}
            volume={volume}
            muted={muted}
            volumeSyncToken={volumeSyncToken}
            initialSeekSeconds={initialSeekSeconds}
            onSeekApplied={onSeekApplied}
            replayToken={replayToken}
            resyncToken={resyncToken}
            fence={fence}
            stopSignal={stopSignal}
            onEnded={onTrackEnded}
            onPlaybackStateChange={onPlaybackStateChange}
            onAutoplayBlocked={onAutoplayBlocked}
            onProgress={onProgress}
            onStatusChange={onStatusChange}
            onMuteState={onMuteState}
            onSeekCapabilityChange={onSeekCapabilityChange}
          />
        )}

        {track && mediaStream && !isLocal && hasEmbed && platform === 'YouTube' && (
          <YouTubePlayer
            ref={activeAdapterRef}
            key={stableAdapterKey}
            track={track}
            stream={mediaStream}
            isPlaying={isPlaying}
            volume={volume}
            muted={muted}
            volumeSyncToken={volumeSyncToken}
            initialSeekSeconds={initialSeekSeconds}
            onSeekApplied={onSeekApplied}
            replayToken={replayToken}
            resyncToken={resyncToken}
            fence={fence}
            stopSignal={stopSignal}
            onEnded={onTrackEnded}
            onPlaybackStateChange={onPlaybackStateChange}
            onEmbedFailure={onEmbedFailure}
            onProgress={onProgress}
            onStatusChange={onStatusChange}
            onMuteState={onMuteState}
            onSeekCapabilityChange={onSeekCapabilityChange}
          />
        )}

        {track && mediaStream && !isLocal && hasEmbed && platform === 'Spotify' && (
          <SpotifyPlayer
            ref={activeAdapterRef}
            key={stableAdapterKey}
            track={track}
            stream={mediaStream}
            isPlaying={isPlaying}
            replayToken={replayToken}
            resyncToken={resyncToken}
            fence={fence}
            stopSignal={stopSignal}
            onEnded={onTrackEnded}
            onPlaybackStateChange={onPlaybackStateChange}
            onEmbedFailure={onEmbedFailure}
            onProgress={onProgress}
            onStatusChange={onStatusChange}
            onRetryPlayback={onRetryPlayback}
            onSeekCapabilityChange={onSeekCapabilityChange}
          />
        )}

        {track && mediaStream && !isLocal && hasEmbed && platform === 'SoundCloud' && (
          <SoundCloudPlayer
            ref={activeAdapterRef}
            key={stableAdapterKey}
            track={track}
            stream={mediaStream}
            isPlaying={isPlaying}
            volume={volume}
            muted={muted}
            volumeSyncToken={volumeSyncToken}
            initialSeekSeconds={initialSeekSeconds}
            onSeekApplied={onSeekApplied}
            replayToken={replayToken}
            resyncToken={resyncToken}
            fence={fence}
            stopSignal={stopSignal}
            onEnded={onTrackEnded}
            onPlaybackStateChange={onPlaybackStateChange}
            onEmbedFailure={onEmbedFailure}
            onProgress={onProgress}
            onStatusChange={onStatusChange}
            onMuteState={onMuteState}
            onSeekCapabilityChange={onSeekCapabilityChange}
          />
        )}
      </div>

      {/* Sibling in-stage overlay strictly for empty/resolving/unavailable states; alerts live in normal flow below .np-stage-anchor */}
      {showOverlay && !parkedOffscreen && (
        <div className="persistent-overlay-layer">
          {!track && (
            <div className="state-block">
              <span className="state-icon">
                <MusicIcon />
              </span>
              <p className="state-text">
                Select a track from Home, Library, Search, or a Playlist to load its source player.
              </p>
            </div>
          )}

          {track && fallbackLoading && (
            <div className="persistent-loading">
              <SignalLoader label="Finding alternate source…" />
            </div>
          )}

          {track && !fallbackLoading && loading && !stream && (
            <div className="persistent-loading">
              <SignalLoader label="Resolving a source for this track…" />
            </div>
          )}

          {track && !fallbackLoading && !loading && !error && !fallbackExhausted && !stream && (
            <p className="text-xs text-muted">No source has been resolved for this track yet.</p>
          )}

          {track && stream && isLocal && !localAudioSrc && (
            <div className="alert alert-warn" role="status">
              {localNotice || 'Preparing this upload…'}
            </div>
          )}

          {track && stream && !isLocal && !hasEmbed && !error && !fallbackExhausted && (
            <UnavailableEmbed track={track} openUrl={openUrl} platform={platform} />
          )}
        </div>
      )}
    </div>
  );
});

export { deriveAdapterStableKey };
export default PersistentPlayerHost;
