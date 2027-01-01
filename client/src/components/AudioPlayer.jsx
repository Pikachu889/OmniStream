import { useEffect, useRef } from 'react';
import { providerLabel } from './ui/ProviderMark';
import TrackArtwork from './ui/TrackArtwork';
import LikeButton from './ui/LikeButton';
import {
  ExpandIcon,
  ExternalIcon,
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
import { deriveSourceDropdownOptions } from '../lib/sourceDiscovery';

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
  sources = [],
  sourceDiscovery = null,
  onChangePlatform,
  onRetryPlayback,
  rightPanelMode,
  stageExpanded,
  onToggleRightPanel,
  onToggleExpand,
  onOpenCredits,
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
  const openUrl =
    stream?.canonical_url ||
    (stream?.stream_uri?.startsWith('http') ? stream.stream_uri : null) ||
    fallbackExhausted?.openUrl ||
    null;
  const openPlatform = platform || fallbackExhausted?.openPlatform || '';
  const artists = displayArtists(track?.artists);
  const {
    options: sourceOptions,
    defaultPlatform,
    unavailablePreferred,
    unavailableProviders,
  } = deriveSourceDropdownOptions({
    discovery: sourceDiscovery,
    fallbackSources: sources,
    preferredPlatform,
  });
  const isDiscoveringSources = sourceDiscovery?.status === 'loading';
  const sourceDiscoveryError = sourceDiscovery?.status === 'error'
    ? (sourceDiscovery.error || 'Could not check sources.')
    : '';
  const unavailableNames = unavailableProviders
    .map((entry) => providerLabel(entry.platform) || entry.platform.replace('_', ' '))
    .join(', ');

  let statusText = 'Choose a track to start listening.';
  let statusTone = '';
  if (track) {
    if (fallbackLoading) {
      statusText = 'Finding alternate source…';
    } else if (loading) {
      statusText = 'Finding a source…';
    } else if (fallbackExhausted) {
      statusText = fallbackExhausted.message || 'No alternate playable source found.';
      statusTone = 'is-error';
    } else if (error) {
      statusText = error;
      statusTone = 'is-error';
    } else if (!stream) {
      statusText = 'No source resolved yet.';
      statusTone = 'is-warn';
    } else if (observedState === 'autoplay_blocked') {
      statusText = 'Tap to play · browser blocked autoplay.';
      statusTone = 'is-warn';
    } else if (supportsVolume && unexpectedMute === true) {
      statusText = `Muted unexpectedly · ${providerLabel(platform)}`;
      statusTone = 'is-warn';
    } else if (observedState === 'stalled' || observedState === 'recovering' || observedState === 'error') {
      statusText = observedReason || 'Playback stalled.';
      statusTone = 'is-warn';
    } else if (isDiscoveringSources) {
      statusText = `Checking sources… (${providerLabel(platform) || 'active'})`;
    } else if (sourceDiscoveryError) {
      statusText = sourceDiscoveryError;
      statusTone = 'is-warn';
    } else if (isLocal) {
      statusText = localAudioSrc
        ? (restoredPaused ? 'Session restored paused · press Play to resume.' : 'Your upload is ready in Now Playing.')
        : localNotice || 'Preparing your upload…';
      if (!localAudioSrc) statusTone = 'is-warn';
    } else if (hasEmbed) {
      if (observedState === 'buffering') {
        statusText = `Buffering · ${providerLabel(platform)}`;
      } else if (restoredPaused && !isPlaying) {
        statusText = `Restored paused · ${providerLabel(platform)}`;
      } else if (preferredPlatform) {
        statusText = `Manual source · ${providerLabel(platform)}`;
      } else if (stream.fallback_triggered) {
        statusText = stream.fallback_from_platform
          ? `Switched from ${providerLabel(stream.fallback_from_platform) || stream.fallback_from_platform} to ${providerLabel(platform) || platform}.`
          : `Fallback source ready in ${providerLabel(platform)}.`;
      } else {
        statusText = observedState === 'playing'
          ? `Playing in ${providerLabel(platform)}`
          : `Ready in the ${providerLabel(platform)} player.`;
      }
    } else {
      statusText = 'No in-room player for this source.';
      statusTone = 'is-warn';
    }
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
              {track && durationSeconds > 0
                ? ` · ${formatDuration(positionSeconds)} / ${formatDuration(durationSeconds)}`
                : ''}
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

        <div className="dock-transport">
          {onToggleShuffle && (
            <button
              type="button"
              onClick={onToggleShuffle}
              aria-pressed={shuffle}
              className="icon-btn icon-btn-sm dock-mode-btn"
              aria-label={shuffle ? 'Disable shuffle' : 'Enable shuffle'}
              title={shuffle ? 'Shuffle on' : 'Shuffle off'}
            >
              <ShuffleIcon />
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
            className="icon-btn icon-btn-sm"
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
              onClick={onCycleRepeat}
              aria-pressed={repeatMode !== 'off'}
              className="icon-btn icon-btn-sm dock-mode-btn"
              aria-label={repeatLabel}
              title={repeatLabel}
            >
              <RepeatIcon mode={repeatMode} />
            </button>
          )}

          <label htmlFor="preferred-platform" className="visually-hidden">
            Preferred source
          </label>
          <select
            id="preferred-platform"
            value={preferredPlatform}
            onChange={(event) => onChangePlatform(event.target.value)}
            className="field dock-source-select"
            disabled={!track}
            aria-busy={isDiscoveringSources || undefined}
            title={
              isDiscoveringSources
                ? 'Checking available sources…'
                : unavailableNames
                  ? `Unavailable: ${unavailableNames}`
                  : undefined
            }
          >
            <option value="">
              {defaultPlatform
                ? `Auto source (${providerLabel(defaultPlatform) || defaultPlatform})`
                : 'Auto source'}
            </option>
            {sourceOptions.map((source) => (
              <option key={source.platform} value={source.platform}>
                {providerLabel(source.platform) || source.platform.replace('_', ' ')}
              </option>
            ))}
            {unavailablePreferred && (
              <option value={preferredPlatform} disabled>
                {providerLabel(preferredPlatform) || preferredPlatform.replace('_', ' ')} · unavailable
              </option>
            )}
          </select>

          <button
            type="button"
            onClick={() => onToggleRightPanel('now-playing')}
            className="icon-btn icon-btn-sm md:hidden"
            aria-label="Open Now Playing and Queue"
            title="Now Playing"
          >
            <PanelRightIcon width={15} height={15} />
          </button>

          {(fallbackExhausted || error) && onRetryPlayback && (
            <button
              type="button"
              onClick={onRetryPlayback}
              className="btn btn-secondary btn-sm"
            >
              Retry
            </button>
          )}

          {(error || unavailablePreferred) && preferredPlatform && (
            <button
              type="button"
              onClick={() => onChangePlatform('')}
              className="btn btn-secondary btn-sm"
            >
              Use Auto source
            </button>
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

          {openUrl && (
            <a
              href={openUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-secondary btn-sm"
              aria-label={`Open this track on ${providerLabel(openPlatform) || 'the provider'}`}
            >
              <span className="dock-open-label">Open</span>
              <ExternalIcon />
            </a>
          )}

          {track && onOpenCredits && (
            <button
              type="button"
              onClick={() => onOpenCredits(track)}
              className="btn btn-ghost btn-sm"
              aria-label={`Song credits for ${track.title}`}
              title="Song credits"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 11v5M12 8h.01" />
              </svg>
              <span className="dock-open-label">Credits</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => onToggleRightPanel('lyrics')}
            aria-pressed={rightPanelMode === 'lyrics'}
            aria-controls="now-playing-panel"
            className="btn btn-ghost btn-sm"
            aria-label="Toggle Lyrics panel"
            title="Lyrics"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 6h16M4 11h12M4 16h9" />
              <circle cx="18" cy="16" r="2.2" />
              <path d="M20.2 16V9" />
            </svg>
            <span className="dock-open-label">Lyrics</span>
          </button>

          <button
            type="button"
            onClick={() => onToggleRightPanel('now-playing')}
            aria-pressed={rightPanelMode === 'now-playing'}
            aria-controls="now-playing-panel"
            className="icon-btn"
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
            className="btn btn-ghost btn-sm"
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
              className="icon-btn"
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
