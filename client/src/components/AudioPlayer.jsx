import { providerLabel } from './ui/ProviderMark';
import TrackArtwork from './ui/TrackArtwork';
import LikeButton from './ui/LikeButton';
import {
  ExpandIcon,
  PanelRightIcon,
  QueueIcon,
  PauseIcon,
  PlayIcon,
  RepeatIcon,
  ShuffleIcon,
  SkipBackIcon,
  SkipForwardIcon,
  VolumeIcon,
} from './ui/Icons';
import { displayArtists, formatDuration } from '../lib/format';
import { resolveUnifiedPlaybackStatus } from '../lib/playbackStateMachine';
import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';

export default function AudioPlayer({
  track,
  stream,
  loading,
  fallbackLoading = false,
  error,
  fallbackExhausted = null,
  localAudioSrc,
  localNotice,
  preferredPlatform,
  sourceDiscovery = null,
  onChangePlatform,
  onRetryPlayback,
  rightPanelMode,
  stageExpanded,
  onToggleRightPanel,
  onToggleExpand,
  isPlaying,
  onTogglePlay,
  canGoPrev,
  canGoNext,
  queueCount,
  onPrev,
  onNext,
  repeatMode = 'off',
  onCycleRepeat,
  shuffle = false,
  onToggleShuffle,
  volume = 1,
  muted = false,
  onVolumeChange,
  onToggleMute,
  positionSeconds = 0,
  durationSeconds = 0,
  canSeek = false,
  seekReason = '',
  onSeek,
  restoredPaused = false,
  observedState = 'idle',
  observedReason = '',
  unexpectedMute = null,
  authToken = '',
  onRequireAuth,
  onLikeError,
}) {
  const platform = stream?.platform || '';
  const isLocal = platform === 'Local_Upload';
  const hasEmbed = Boolean(stream?.embed_url) && stream?.embed_valid !== false;
  const supportsVolume =
    isLocal ||
    (hasEmbed && (platform === 'YouTube' || platform === 'SoundCloud'));
  const isSpotify = hasEmbed && platform === 'Spotify';
  const effectiveVolume = muted ? 0 : Math.min(Math.max(Number(volume) || 0, 0), 1);
  const volumeWrapRef = useRef(null);
  const volumeStateRef = useRef({ effectiveVolume, supportsVolume, onVolumeChange });
  volumeStateRef.current = { effectiveVolume, supportsVolume, onVolumeChange };

  // Transient local scrubber drag state: confirmed display position ONLY moves from adapter samples!
  const reduceMotion = useReducedMotion();
  const [shufflePulse, setShufflePulse] = useState(0);
  const [repeatPulse, setRepeatPulse] = useState(0);
  const [scrubValue, setScrubValue] = useState(null);
  const isScrubbingRef = useRef(false);
  const trackIdentityRef = useRef('');
  const currentTrackIdentity = `${track?.master_track_id || track?.external_id || ''}|${platform}|${stream?.external_track_id || ''}`;

  useEffect(() => {
    if (reduceMotion) {
      setShufflePulse(0);
      setRepeatPulse(0);
    }
  }, [reduceMotion]);

  useEffect(() => {
    if (trackIdentityRef.current !== currentTrackIdentity) {
      trackIdentityRef.current = currentTrackIdentity;
      isScrubbingRef.current = false;
      setScrubValue(null);
    }
  }, [currentTrackIdentity]);

  useEffect(() => {
    if (!canSeek && isScrubbingRef.current) {
      isScrubbingRef.current = false;
      setScrubValue(null);
    }
  }, [canSeek]);

  useEffect(() => {
    const el = volumeWrapRef.current;
    if (!el || !supportsVolume || !onVolumeChange) return undefined;
    function handleWheel(event) {
      if (!volumeStateRef.current.supportsVolume || !volumeStateRef.current.onVolumeChange) return;
      event.preventDefault();
      event.stopPropagation();
      const delta = event.deltaY < 0 ? 0.04 : -0.04;
      const next = Math.min(Math.max(Math.round((volumeStateRef.current.effectiveVolume + delta) * 100) / 100, 0), 1);
      volumeStateRef.current.onVolumeChange(next);
    }
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [supportsVolume, onVolumeChange]);

  const artists = displayArtists(track?.artists);
  const isDiscoveringSources = sourceDiscovery?.status === 'loading';
  const sourceDiscoveryError = sourceDiscovery?.status === 'error'
    ? (sourceDiscovery.error || 'Could not check sources.')
    : '';
  const { text: statusText, tone: statusTone } = resolveUnifiedPlaybackStatus({
    track,
    stream,
    loading,
    fallbackLoading,
    error,
    fallbackExhausted,
    localAudioSrc,
    localNotice,
    hasEmbed,
    supportsVolume,
    unexpectedMute,
    observedState,
    observedReason,
    isPlaying,
    restoredPaused,
    preferredPlatform,
    isDiscoveringSources,
    sourceDiscoveryError,
    platformLabel: platform ? providerLabel(platform) : '',
  });

  const safeDuration = Number.isFinite(Number(durationSeconds)) && Number(durationSeconds) > 0
    ? Number(durationSeconds)
    : 0;
  const safePosition = Number.isFinite(Number(positionSeconds)) && Number(positionSeconds) >= 0
    ? (safeDuration > 0 ? Math.min(Number(positionSeconds), safeDuration) : Number(positionSeconds))
    : 0;
  const interactiveSeek = Boolean(canSeek && safeDuration > 0 && typeof onSeek === 'function');
  const displayPosition = isScrubbingRef.current && scrubValue != null ? scrubValue : safePosition;
  const progressPct = safeDuration > 0 ? Math.min(100, Math.max(0, (displayPosition / safeDuration) * 100)) : 0;

  function commitScrub(value) {
    const num = Number(value);
    isScrubbingRef.current = false;
    setScrubValue(null);
    if (!interactiveSeek || !Number.isFinite(num)) return;
    const clamped = Math.min(Math.max(num, 0), safeDuration);
    onSeek(clamped);
  }

  const repeatLabel =
    repeatMode === 'one'
      ? 'Repeat one (click to turn off)'
      : repeatMode === 'all'
        ? 'Repeat all (click for repeat one)'
        : 'Repeat off (click for repeat all)';

  return (
    <section className="player-dock" aria-label="Playback dock">
      <div className="dock-inner">
        <div className="dock-identity">
          <TrackArtwork
            src={track?._kind === 'live' ? track.artwork_url : track?.cover_art_url}
            title={track?.title || 'OmniStream'}
            artists={artists}
            size={44}
            active={Boolean(track)}
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className="dock-title-btn"
                disabled={!track}
                onClick={() => onToggleRightPanel('now-playing')}
                title={track ? 'Open Now Playing panel' : undefined}
              >
                {track?.title || 'No track selected'}
              </button>
              {track && platform && (
                <span className="badge badge-muted">{providerLabel(platform)}</span>
              )}
              {preferredPlatform && (
                <span className="badge badge-signal" title="Locked to manual source selection">
                  Manual
                </span>
              )}
              {stream?.fallback_triggered && (
                <span className="badge badge-demo">
                  Fallback · {providerLabel(platform) || platform}
                </span>
              )}
            </div>
            <p className="dock-sub">
              {track ? artists : 'Search or select a track from your library.'}
            </p>
            <p className={`dock-status ${statusTone}`.trim()} aria-live="polite">
              {statusText}
            </p>
          </div>
          {track && (
            <LikeButton
              track={track}
              authToken={authToken}
              onRequireAuth={onRequireAuth}
              onError={onLikeError}
              className="dock-like-btn"
            />
          )}
        </div>

        <div className="dock-center-col">
          <div className="dock-transport">
            {onToggleShuffle && (
              <button
                type="button"
                onClick={() => {
                  if (!reduceMotion) setShufflePulse((n) => n + 1);
                  onToggleShuffle();
                }}
                aria-pressed={shuffle}
                className="icon-btn icon-btn-sm dock-mode-btn"
                aria-label={shuffle ? 'Disable shuffle' : 'Enable shuffle'}
                title={shuffle ? 'Shuffle on' : 'Shuffle off'}
              >
                <span
                  key={`shuffle-icon-${shufflePulse}`}
                  className={`toggle-squash-icon${shufflePulse > 0 && !reduceMotion ? ' is-squashing' : ''}`}
                  aria-hidden="true"
                  onAnimationEnd={() => setShufflePulse(0)}
                >
                  <ShuffleIcon />
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={onPrev}
              disabled={!canGoPrev}
              className="icon-btn icon-btn-sm"
              aria-label="Previous track in queue"
              title="Previous in queue"
            >
              <SkipBackIcon />
            </button>

            <button
              type="button"
              onClick={onTogglePlay}
              disabled={!track}
              className="icon-btn icon-btn-sm dock-play-btn"
              aria-label={isPlaying ? 'Pause playback' : 'Start playback'}
              title={isPlaying ? 'Pause' : 'Play'}
            >
              {isPlaying ? <PauseIcon /> : <PlayIcon />}
            </button>

            <button
              type="button"
              onClick={onNext}
              disabled={!canGoNext}
              className="icon-btn icon-btn-sm"
              aria-label="Next track in queue"
              title="Next in queue"
            >
              <SkipForwardIcon />
            </button>

            {onCycleRepeat && (
              <button
                type="button"
                onClick={() => {
                  if (!reduceMotion) setRepeatPulse((n) => n + 1);
                  onCycleRepeat();
                }}
                aria-pressed={repeatMode !== 'off'}
                className="icon-btn icon-btn-sm dock-mode-btn"
                aria-label={repeatLabel}
                title={repeatLabel}
              >
                <span
                  key={`repeat-icon-${repeatPulse}`}
                  className={`toggle-squash-icon${repeatPulse > 0 && !reduceMotion ? ' is-squashing' : ''}`}
                  aria-hidden="true"
                  onAnimationEnd={() => setRepeatPulse(0)}
                >
                  <RepeatIcon mode={repeatMode} />
                </span>
              </button>
            )}

            {(fallbackExhausted || error) && onRetryPlayback && (
              <button
                type="button"
                onClick={onRetryPlayback}
                className="btn btn-secondary btn-sm"
              >
                Retry
              </button>
            )}

            {error && preferredPlatform && onChangePlatform && (
              <button
                type="button"
                onClick={() => onChangePlatform('')}
                className="btn btn-secondary btn-sm"
              >
                Use Auto source
              </button>
            )}
          </div>

          {track && (
            <div className="dock-progress-row">
              <span className="dock-time tabular" aria-label="Elapsed time">
                {formatDuration(displayPosition)}
              </span>
              {interactiveSeek ? (
                <input
                  type="range"
                  className="dock-seek-slider"
                  min={0}
                  max={safeDuration}
                  step={0.5}
                  value={displayPosition}
                  aria-label="Seek playback position"
                  aria-valuetext={`${formatDuration(displayPosition)} of ${formatDuration(safeDuration)}`}
                  onPointerDown={() => { isScrubbingRef.current = true; }}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (isScrubbingRef.current) {
                      setScrubValue(val);
                    } else {
                      commitScrub(val);
                    }
                  }}
                  onPointerUp={(e) => commitScrub(e.currentTarget.value)}
                  onPointerCancel={() => {
                    isScrubbingRef.current = false;
                    setScrubValue(null);
                  }}
                  onBlur={() => {
                    if (isScrubbingRef.current) {
                      isScrubbingRef.current = false;
                      setScrubValue(null);
                    }
                  }}
                />
              ) : (
                <div
                  className="dock-progress-readonly"
                  role={safeDuration > 0 ? 'progressbar' : undefined}
                  aria-label={seekReason || 'Playback progress (read-only)'}
                  aria-valuemin={safeDuration > 0 ? 0 : undefined}
                  aria-valuemax={safeDuration > 0 ? Math.round(safeDuration) : undefined}
                  aria-valuenow={safeDuration > 0 ? Math.round(safePosition) : undefined}
                  aria-valuetext={safeDuration > 0 ? `${formatDuration(safePosition)} of ${formatDuration(safeDuration)}` : undefined}
                  title={seekReason || (safeDuration > 0 ? 'Seeking unavailable for this source state' : 'Duration unknown')}
                >
                  <span className="dock-progress-fill" style={{ width: `${progressPct}%` }} />
                </div>
              )}
              <span className="dock-time tabular" aria-label="Track duration">
                {safeDuration > 0 ? formatDuration(safeDuration) : '—'}
              </span>
            </div>
          )}
        </div>

        <div className="dock-actions">
          {supportsVolume && onVolumeChange && (
            <div ref={volumeWrapRef} className="dock-volume" aria-label="Volume control">
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label={muted || effectiveVolume === 0 ? 'Unmute volume' : 'Mute volume'}
                aria-pressed={muted || effectiveVolume === 0}
                onClick={() => (onToggleMute ? onToggleMute() : onVolumeChange(effectiveVolume === 0 ? 0.8 : 0))}
              >
                <VolumeIcon muted={muted || effectiveVolume === 0} low={effectiveVolume > 0 && effectiveVolume < 0.5} width={15} height={15} />
              </button>
              <label htmlFor="dock-volume-slider" className="visually-hidden">
                Volume
              </label>
              <input
                id="dock-volume-slider"
                type="range"
                min="0"
                max="1"
                step="0.02"
                value={effectiveVolume}
                aria-label="Volume"
                aria-valuetext={muted || effectiveVolume === 0 ? 'Muted' : `${Math.round(effectiveVolume * 100)} percent`}
                onChange={(e) => onVolumeChange(Number(e.target.value))}
                className="volume-slider"
              />
            </div>
          )}
          {isSpotify && (
            <span className="dock-spotify-vol-note" title="Volume is controlled in Spotify or your device">
              Volume in Spotify / device
            </span>
          )}

          <button
            type="button"
            onClick={() => onToggleRightPanel('now-playing')}
            aria-pressed={rightPanelMode === 'now-playing'}
            aria-controls="now-playing-panel"
            className="icon-btn dock-panel-btn"
            aria-label="Toggle Now Playing panel"
            title="Now Playing"
          >
            <PanelRightIcon width={16} height={16} />
          </button>

          <button
            type="button"
            onClick={() => onToggleRightPanel('queue')}
            aria-pressed={rightPanelMode === 'queue'}
            aria-controls="now-playing-panel"
            className="btn btn-ghost btn-sm dock-queue-btn"
            aria-label={`Toggle Queue (${queueCount})`}
            title="Queue"
          >
            <QueueIcon width={15} height={15} />
            <span className="tabular">{queueCount}</span>
          </button>

          {track && (
            <button
              type="button"
              onClick={onToggleExpand}
              aria-pressed={stageExpanded}
              className="icon-btn dock-expand-btn"
              aria-label={stageExpanded ? 'Collapse theater stage' : 'Expand theater stage'}
              title={stageExpanded ? 'Collapse stage' : 'Expand stage'}
            >
              <ExpandIcon />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
