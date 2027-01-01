import { useEffect, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import PersistentPlayerHost from './PersistentPlayerHost';
import LyricsPanel from './LyricsPanel';
import ProviderMark, { providerLabel } from './ui/ProviderMark';
import TrackArtwork from './ui/TrackArtwork';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import {
  CloseIcon,
  CollapseIcon,
  ExpandIcon,
  ExternalIcon,
  ListPlusIcon,
  RepeatIcon,
  ShuffleIcon,
  TrashIcon,
  VolumeIcon,
} from './ui/Icons';
import { displayArtists, formatDuration } from '../lib/format';
import { getTrackKey } from '../lib/queue';
import { deriveSourceDropdownOptions } from '../lib/sourceDiscovery';

const SOURCE_PLATFORMS = ['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload'];
const ROW_TRANSITION = {
  duration: 0.24,
  ease: [0.22, 1, 0.36, 1],
};

function GripIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="9" cy="6" r="1.8" />
      <circle cx="15" cy="6" r="1.8" />
      <circle cx="9" cy="12" r="1.8" />
      <circle cx="15" cy="12" r="1.8" />
      <circle cx="9" cy="18" r="1.8" />
      <circle cx="15" cy="18" r="1.8" />
    </svg>
  );
}

function ChevronMini({ dir = 'up' }) {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {dir === 'up' ? <path d="m6 15 6-6 6 6" /> : <path d="m6 9 6 6 6-6" />}
    </svg>
  );
}

function CreditsMiniIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </svg>
  );
}

export default function NowPlayingPanel({
  playerRef,
  mode,
  expanded,
  onChangeMode,
  onToggleExpand,
  onClose,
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
  onUseAutoSource,
  onRetryPlayback,
  onEmbedFailure,
  onOpenCredits,
  onMilestonesUnlocked,
  queue,
  queueIndex,
  onPlayQueueIndex,
  onRemoveQueueEntry,
  onReorderQueue,
  onClearQueue,
  autoQueue = [],
  autoQueueSourceStatus = null,
  autoContinue = false,
  onToggleAutoContinue,
  onPromoteAutoQueue,
  onDismissAutoQueue,
  queueAnnouncement = '',
  isPlaying,
  autoplayBlocked = false,
  onResumeAutoplay,
  onAutoplayBlocked,
  volume = 1,
  muted = false,
  onVolumeChange,
  onToggleMute,
  initialSeekSeconds = null,
  onSeekApplied,
  replayToken = 0,
  repeatMode = 'off',
  onCycleRepeat,
  shuffle = false,
  onToggleShuffle,
  positionSeconds = 0,
  durationSeconds = 0,
  activeTrackStats = null,
  authToken = '',
  onRequireAuth,
  onLikeError,
  playbackIdentity,
  sourceGeneration = 0,
  onTrackEnded,
  onPlaybackStateChange,
  onProgress,
}) {
  const [notesOpen, setNotesOpen] = useState(false);
  const [dragState, setDragState] = useState(null); // { fromIdx, overIdx, pointerId, offsetY, startY }
  const [keyboardGrabIdx, setKeyboardGrabIdx] = useState(-1);
  const [localAnnouncement, setLocalAnnouncement] = useState('');
  const queueListRef = useRef(null);
  const reduceMotion = useReducedMotion();
  const npVolumeWrapRef = useRef(null);
  const dragStateRef = useRef(null);
  dragStateRef.current = dragState;

  const isClosed = mode === 'closed' && !expanded;
  const showNowPlaying = mode === 'now-playing' || expanded;
  const showLyrics = mode === 'lyrics' && !expanded;
  const showQueue = mode === 'queue' && !expanded;

  const announce = (msg) => {
    setLocalAnnouncement('');
    window.requestAnimationFrame(() => setLocalAnnouncement(msg));
  };

  useEffect(() => {
    if (!dragState) return undefined;
    function onKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setDragState(null);
        announce('Reorder cancelled.');
      }
    }
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [Boolean(dragState)]);

  function findDropIndex(clientY) {
    const listEl = queueListRef.current;
    if (!listEl) return -1;
    const rows = Array.from(listEl.querySelectorAll('[data-queue-row-idx]'));
    if (rows.length === 0) return -1;
    for (let i = 0; i < rows.length; i += 1) {
      const rect = rows[i].getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        return i;
      }
    }
    return rows.length - 1;
  }

  function handleDragPointerDown(event, idx) {
    if (queue.length <= 1 || !onReorderQueue) return;
    if (event.button != null && event.button !== 0 && event.pointerType === 'mouse') return;
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {}
    setKeyboardGrabIdx(-1);
    setDragState({
      fromIdx: idx,
      overIdx: idx,
      pointerId: event.pointerId,
      startY: event.clientY,
      offsetY: 0,
    });
  }

  function handleDragPointerMove(event) {
    const active = dragStateRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    event.preventDefault();
    const overIdx = findDropIndex(event.clientY);
    setDragState((prev) => {
      if (!prev || prev.pointerId !== event.pointerId) return prev;
      return {
        ...prev,
        overIdx: overIdx >= 0 ? overIdx : prev.overIdx,
        offsetY: event.clientY - prev.startY,
      };
    });
  }

  function handleDragPointerUp(event) {
    const active = dragStateRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {}
    setDragState(null);
    if (active.overIdx >= 0 && active.overIdx !== active.fromIdx) {
      const movedTitle = queue[active.fromIdx]?.track?.title || 'Track';
      onReorderQueue?.(active.fromIdx, active.overIdx);
      announce(`Moved ${movedTitle} to position ${active.overIdx + 1} of ${queue.length}.`);
    }
  }

  function handleDragPointerCancel(event) {
    const active = dragStateRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {}
    setDragState(null);
    announce('Reorder cancelled.');
  }

  function moveRowBy(idx, delta) {
    if (!onReorderQueue) return;
    const toIdx = idx + delta;
    if (toIdx < 0 || toIdx >= queue.length) return;
    const movedTitle = queue[idx]?.track?.title || 'Track';
    onReorderQueue(idx, toIdx);
    announce(`Moved ${movedTitle} to position ${toIdx + 1} of ${queue.length}.`);
  }

  function handleHandleKeyDown(event, idx) {
    if (!onReorderQueue || queue.length <= 1) return;
    if (event.altKey && event.key === 'ArrowUp') {
      event.preventDefault();
      moveRowBy(idx, -1);
      return;
    }
    if (event.altKey && event.key === 'ArrowDown') {
      event.preventDefault();
      moveRowBy(idx, 1);
      return;
    }
    if (event.key === ' ' || event.key === 'Enter') {
      event.preventDefault();
      if (keyboardGrabIdx === idx) {
        setKeyboardGrabIdx(-1);
        announce(`Dropped ${queue[idx]?.track?.title || 'track'} at position ${idx + 1}.`);
      } else {
        setKeyboardGrabIdx(idx);
        announce(`Grabbed ${queue[idx]?.track?.title || 'track'} at position ${idx + 1}. Use Arrow Up or Down to move, Enter to drop, Escape to cancel.`);
      }
      return;
    }
    if (keyboardGrabIdx === idx) {
      if (event.key === 'ArrowUp' && idx > 0) {
        event.preventDefault();
        moveRowBy(idx, -1);
        setKeyboardGrabIdx(idx - 1);
      } else if (event.key === 'ArrowDown' && idx < queue.length - 1) {
        event.preventDefault();
        moveRowBy(idx, 1);
        setKeyboardGrabIdx(idx + 1);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        setKeyboardGrabIdx(-1);
        announce('Reorder cancelled.');
      }
    }
  }

  const platform = stream?.platform || '';
  const supportsVolume = platform === 'Local_Upload' || platform === 'YouTube' || platform === 'SoundCloud';
  const effectiveVolume = muted ? 0 : Math.min(Math.max(Number(volume) || 0, 0), 1);
  const volumeStateRef = useRef({ effectiveVolume, supportsVolume, onVolumeChange });
  volumeStateRef.current = { effectiveVolume, supportsVolume, onVolumeChange };

  useEffect(() => {
    const el = npVolumeWrapRef.current;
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
  }, [supportsVolume, onVolumeChange, showNowPlaying]);
  const openUrl =
    stream?.canonical_url ||
    (stream?.stream_uri?.startsWith('http') ? stream.stream_uri : null);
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
    ? (sourceDiscovery.error || 'Could not check alternate sources.')
    : '';
  const unavailableNames = unavailableProviders
    .map((entry) => providerLabel(entry.platform) || entry.platform.replace('_', ' '))
    .join(', ');

  const upcomingCount =
    queueIndex >= 0 ? Math.max(queue.length - queueIndex - 1, 0) : queue.length;

  return (
    <aside
      id="now-playing-panel"
      aria-label="Now playing, lyrics, and queue"
      aria-hidden={isClosed}
      inert={isClosed}
      className={`right-panel ${isClosed ? 'is-closed' : ''} ${expanded ? 'is-expanded' : ''}`.trim()}
    >
      <div className="right-panel-head">
        <div className="segmented" role="tablist" aria-label="Player panel view">
          <button
            type="button"
            role="tab"
            aria-selected={showNowPlaying}
            className="segment"
            onClick={() => onChangeMode('now-playing')}
          >
            Now playing
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={showLyrics}
            className="segment"
            onClick={() => {
              if (expanded) onToggleExpand();
              onChangeMode('lyrics');
            }}
          >
            Lyrics
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={showQueue}
            className="segment"
            onClick={() => {
              if (expanded) onToggleExpand();
              onChangeMode('queue');
            }}
          >
            Queue ({queue.length})
          </button>
        </div>

        <div className="flex items-center gap-1">
          {track && (
            <button
              type="button"
              onClick={onToggleExpand}
              className="icon-btn icon-btn-sm"
              aria-label={expanded ? 'Collapse theater stage' : 'Expand theater stage'}
              title={expanded ? 'Collapse stage' : 'Expand stage'}
            >
              {expanded ? <CollapseIcon /> : <ExpandIcon />}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              if (expanded) onToggleExpand();
              onClose();
            }}
            className="icon-btn icon-btn-sm"
            aria-label="Close panel"
            title="Close panel"
          >
            <CloseIcon width={15} height={15} />
          </button>
        </div>
      </div>

      <motion.div className="right-panel-scroll" layoutScroll>
        {/* Single persistent player container: hidden via CSS when viewing Lyrics, Queue, or closed so iframe/audio never unmounts */}
        <div
          className={`np-stage-slot ${showNowPlaying ? '' : 'is-hidden'}`.trim()}
          aria-hidden={!showNowPlaying}
          inert={!showNowPlaying}
        >
          <PersistentPlayerHost
            ref={playerRef}
            track={track}
            stream={stream}
            loading={loading}
            fallbackLoading={fallbackLoading}
            error={error}
            fallbackExhausted={fallbackExhausted}
            localAudioSrc={localAudioSrc}
            localNotice={localNotice}
            preferredPlatform={preferredPlatform}
            onUseAutoSource={onUseAutoSource}
            onRetryPlayback={onRetryPlayback}
            onEmbedFailure={onEmbedFailure}
            isPlaying={isPlaying}
            volume={effectiveVolume}
            muted={muted}
            initialSeekSeconds={initialSeekSeconds}
            onSeekApplied={onSeekApplied}
            replayToken={replayToken}
            playbackIdentity={playbackIdentity}
            sourceGeneration={sourceGeneration}
            onTrackEnded={onTrackEnded}
            onPlaybackStateChange={onPlaybackStateChange}
            onAutoplayBlocked={onAutoplayBlocked}
            onProgress={onProgress}
          />
        </div>

        {showNowPlaying && autoplayBlocked && track && (
          <div className="alert alert-warn flex flex-wrap items-center justify-between gap-2" role="status">
            <span>Browser blocked automatic playback. Press resume to continue listening.</span>
            {onResumeAutoplay && (
              <button type="button" className="btn btn-primary btn-sm" onClick={onResumeAutoplay}>
                Resume playback
              </button>
            )}
          </div>
        )}

        {showNowPlaying && track && (
          <div className="np-track-meta">
            <div className="flex items-start gap-3">
              <TrackArtwork
                src={track._kind === 'live' ? track.artwork_url : track.cover_art_url}
                title={track.title}
                artists={artists}
                size={52}
                active
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  {platform && <ProviderMark platform={platform} />}
                  {preferredPlatform && (
                    <span className="badge badge-signal">Manual source</span>
                  )}
                  {stream?.fallback_triggered && (
                    <span className="badge badge-demo">
                      Fallback · {providerLabel(platform) || platform}
                    </span>
                  )}
                  {track.is_demo && <span className="badge badge-demo">Demo</span>}
                </div>
                {stream?.fallback_triggered && stream?.fallback_from_platform && (
                  <p className="text-xs text-muted mt-1">
                    Switched from {providerLabel(stream.fallback_from_platform) || stream.fallback_from_platform}
                  </p>
                )}
                <div className="flex items-start justify-between gap-2 mt-1.5">
                  <div className="min-w-0">
                    <h2 className="np-track-title">{track.title}</h2>
                    <p className="np-track-artist">
                      {artists}
                      {track.album_title ? ` · ${track.album_title}` : ''}
                    </p>
                  </div>
                  <LikeButton
                    track={track}
                    authToken={authToken}
                    onRequireAuth={onRequireAuth}
                    onError={onLikeError}
                  />
                </div>
                {durationSeconds > 0 && (
                  <p className="text-xs text-muted mt-1 tabular">
                    {formatDuration(positionSeconds)} / {formatDuration(durationSeconds)}
                  </p>
                )}
                {activeTrackStats && (
                  <div className="mt-2">
                    <TrackStatsBadge stats={activeTrackStats} />
                  </div>
                )}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 mt-2">
              <label htmlFor="np-preferred-platform" className="visually-hidden">
                Preferred source
              </label>
              <select
                id="np-preferred-platform"
                value={preferredPlatform}
                onChange={(event) => onChangePlatform?.(event.target.value)}
                className="field dock-source-select"
                style={{ width: 'auto' }}
                aria-busy={isDiscoveringSources || undefined}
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
              {onOpenCredits && (
                <button
                  type="button"
                  onClick={() => onOpenCredits(track)}
                  className="btn btn-secondary btn-sm"
                >
                  <CreditsMiniIcon />
                  Credits
                </button>
              )}
              {openUrl && (
                <a
                  href={openUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-secondary btn-sm"
                >
                  Open on {providerLabel(platform) || 'provider'}
                  <ExternalIcon />
                </a>
              )}
              {preferredPlatform && (error || unavailablePreferred) && onUseAutoSource && (
                <button type="button" onClick={onUseAutoSource} className="btn btn-secondary btn-sm">
                  Use Auto source
                </button>
              )}
            </div>
            {(isDiscoveringSources || sourceDiscoveryError || unavailableNames) && (
              <div className="source-discovery-meta" aria-live="polite">
                {isDiscoveringSources && (
                  <span className="source-discovery-loading" role="status">
                    <span className="spinner" aria-hidden="true" />
                    Checking sources…
                  </span>
                )}
                {!isDiscoveringSources && sourceDiscoveryError && (
                  <span className="source-discovery-error" role="status">
                    {sourceDiscoveryError}
                  </span>
                )}
                {!isDiscoveringSources && !sourceDiscoveryError && unavailableNames && (
                  <span className="source-discovery-note">
                    Unavailable: {unavailableNames}
                  </span>
                )}
              </div>
            )}
            <div className="np-playback-controls mt-2">
              {onToggleShuffle && (
                <button
                  type="button"
                  onClick={onToggleShuffle}
                  aria-pressed={shuffle}
                  className="btn btn-ghost btn-sm"
                >
                  <ShuffleIcon width={14} height={14} />
                  {shuffle ? 'Shuffle on' : 'Shuffle'}
                </button>
              )}
              {onCycleRepeat && (
                <button
                  type="button"
                  onClick={onCycleRepeat}
                  aria-pressed={repeatMode !== 'off'}
                  className="btn btn-ghost btn-sm"
                >
                  <RepeatIcon mode={repeatMode} width={14} height={14} />
                  {repeatMode === 'one' ? 'Repeat one' : repeatMode === 'all' ? 'Repeat all' : 'Repeat off'}
                </button>
              )}
              {supportsVolume && onVolumeChange && (
                <div ref={npVolumeWrapRef} className="np-volume-row" aria-label="Volume control">
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    aria-label={muted || effectiveVolume === 0 ? 'Unmute volume' : 'Mute volume'}
                    aria-pressed={muted || effectiveVolume === 0}
                    onClick={() => (onToggleMute ? onToggleMute() : onVolumeChange(effectiveVolume === 0 ? 0.8 : 0))}
                  >
                    <VolumeIcon muted={muted || effectiveVolume === 0} low={effectiveVolume > 0 && effectiveVolume < 0.5} width={15} height={15} />
                  </button>
                  <label htmlFor="np-volume-slider" className="visually-hidden">Volume</label>
                  <input
                    id="np-volume-slider"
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
                  <span className="text-xs text-muted tabular">
                    {muted || effectiveVolume === 0 ? 'Muted' : `${Math.round(effectiveVolume * 100)}%`}
                  </span>
                </div>
              )}
              {platform === 'Spotify' && (
                <p className="text-xs text-muted">
                  Volume is controlled in Spotify or your device.
                </p>
              )}
            </div>
          </div>
        )}

        {showNowPlaying && (
          <div className="mt-auto pt-2">
            <button
              type="button"
              onClick={() => setNotesOpen((v) => !v)}
              aria-expanded={notesOpen}
              className="btn btn-ghost btn-sm"
            >
              {notesOpen ? 'Hide playback notes' : 'Playback notes'}
            </button>
            {notesOpen && (
              <div className="np-notes-box mt-2">
                <p>
                  Spotify, YouTube, and SoundCloud play inside their own provider player.
                  Your uploads stream securely from your authenticated library.
                </p>
                <div className="np-notes-providers">
                  {SOURCE_PLATFORMS.map((p) => (
                    <ProviderMark key={p} platform={p} />
                  ))}
                </div>
                <p>
                  Some tracks cannot be embedded. When that happens, use the external link to open the track on its provider.
                </p>
                <p className="mt-1.5">
                  Browser telemetry limits: unauthenticated Spotify 30-second previews and failed provider iframe APIs cannot verify full-track listening time. Listening XP and progress only accrue during active verified audio playback events.
                </p>
              </div>
            )}
          </div>
        )}

        {showLyrics && (
          <LyricsPanel
            active={showLyrics}
            track={track}
            stream={stream}
            positionSeconds={positionSeconds}
            authToken={authToken}
            onMilestonesUnlocked={onMilestonesUnlocked}
          />
        )}

        {showQueue && (
          <div className="queue-section">
            <div className="visually-hidden" role="status" aria-live="polite">
              {localAnnouncement || queueAnnouncement}
            </div>

            <div className="queue-head">
              <div>
                <h2 className="text-sm font-semibold text-paper">Up next</h2>
                <p className="text-xs text-muted">
                  {upcomingCount} track{upcomingCount === 1 ? '' : 's'} queued
                </p>
              </div>
              {queue.length > 0 && (
                <button
                  type="button"
                  onClick={onClearQueue}
                  className="btn btn-ghost btn-sm"
                >
                  Clear queue
                </button>
              )}
            </div>

            <p className="np-notes-box">
              Drag the grip handle (or use Alt+Arrow Up/Down) to reorder without interrupting playback.
            </p>

            {queue.length === 0 ? (
              <div className="state-block">
                <p className="state-text">
                  Your queue is empty. Use the menu on any track or click Play all on a playlist to build Up Next.
                </p>
              </div>
            ) : (
              <ol ref={queueListRef} className="queue-list" aria-label="Playback queue">
                {queue.map((entry, idx) => {
                  const isCurrent = idx === queueIndex;
                  const item = entry.track;
                  const itemArtists = displayArtists(item.artists);
                  const isDragging = dragState?.fromIdx === idx;
                  const isDropTargetBefore =
                    dragState && dragState.fromIdx !== idx && dragState.overIdx === idx && dragState.overIdx < dragState.fromIdx;
                  const isDropTargetAfter =
                    dragState && dragState.fromIdx !== idx && dragState.overIdx === idx && dragState.overIdx > dragState.fromIdx;
                  const isGrabbed = keyboardGrabIdx === idx;

                  return (
                    <motion.li
                      layout={reduceMotion || isDragging ? false : 'position'}
                      transition={reduceMotion ? { duration: 0 } : ROW_TRANSITION}
                      key={`${entry.uid}-${getTrackKey(item)}`}
                      data-queue-row-idx={idx}
                      style={
                        isDragging && !reduceMotion
                          ? { transform: `translateY(${Math.max(-160, Math.min(160, dragState.offsetY))}px)`, zIndex: 3 }
                          : undefined
                      }
                      className={`queue-row has-reorder ${isCurrent ? 'is-current' : ''} ${isDragging ? 'is-dragging' : ''} ${isDropTargetBefore ? 'drop-before' : ''} ${isDropTargetAfter ? 'drop-after' : ''} ${isGrabbed ? 'is-grabbed' : ''}`.trim()}
                    >
                      {onReorderQueue && (
                        <button
                          type="button"
                          className="queue-drag-handle"
                          aria-label={`Reorder ${item.title} (position ${idx + 1} of ${queue.length})`}
                          title="Drag to reorder or press Space/Enter then arrows"
                          aria-pressed={isGrabbed}
                          disabled={queue.length <= 1}
                          onPointerDown={(e) => handleDragPointerDown(e, idx)}
                          onPointerMove={handleDragPointerMove}
                          onPointerUp={handleDragPointerUp}
                          onPointerCancel={handleDragPointerCancel}
                          onKeyDown={(e) => handleHandleKeyDown(e, idx)}
                        >
                          <GripIcon />
                        </button>
                      )}
                      <TrackArtwork
                        src={item._kind === 'live' ? item.artwork_url : item.cover_art_url}
                        title={item.title}
                        artists={itemArtists}
                        size={34}
                        active={isCurrent}
                      />
                      <button
                        type="button"
                        onClick={() => onPlayQueueIndex(idx)}
                        className="queue-row-btn"
                        aria-current={isCurrent ? 'true' : undefined}
                      >
                        <span className="queue-row-title">
                          {isCurrent ? `Playing · ${item.title}` : item.title}
                        </span>
                        <span className="queue-row-sub">
                          {itemArtists}
                          {item._kind === 'live' && item.provider ? ` · ${item.provider}` : ''}
                        </span>
                      </button>
                      <div className="queue-row-actions">
                        {onReorderQueue && queue.length > 1 && (
                          <div className="queue-move-btns">
                            <button
                              type="button"
                              className="icon-btn icon-btn-xs"
                              aria-label={`Move ${item.title} up`}
                              title="Move up"
                              disabled={idx === 0}
                              onClick={() => moveRowBy(idx, -1)}
                            >
                              <ChevronMini dir="up" />
                            </button>
                            <button
                              type="button"
                              className="icon-btn icon-btn-xs"
                              aria-label={`Move ${item.title} down`}
                              title="Move down"
                              disabled={idx === queue.length - 1}
                              onClick={() => moveRowBy(idx, 1)}
                            >
                              <ChevronMini dir="down" />
                            </button>
                          </div>
                        )}
                        {onOpenCredits && (
                          <button
                            type="button"
                            onClick={() => onOpenCredits(item)}
                            className="icon-btn icon-btn-sm"
                            aria-label={`Song credits for ${item.title}`}
                            title="Song credits"
                          >
                            <CreditsMiniIcon />
                          </button>
                        )}
                        <LikeButton
                          track={item}
                          authToken={authToken}
                          onRequireAuth={onRequireAuth}
                          onError={onLikeError}
                          size={14}
                        />
                        <button
                          type="button"
                          onClick={() => onRemoveQueueEntry(entry.uid)}
                          className="icon-btn icon-btn-sm"
                          aria-label={`Remove ${item.title} from queue`}
                          title="Remove from queue"
                        >
                          <TrashIcon width={13} height={13} />
                        </button>
                      </div>
                    </motion.li>
                  );
                })}
              </ol>
            )}

            <section className="autoqueue-section" aria-label="Auto-queue suggestions">
              <div className="autoqueue-head">
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">
                    Auto-queue suggestions
                  </h3>
                  <p className="text-xs text-muted mt-0.5">
                    Separate from your manual queue. Auto-continue only plays when Repeat is off and your queue ends.
                  </p>
                </div>
                {onToggleAutoContinue && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoContinue}
                    onClick={onToggleAutoContinue}
                    className={`autoqueue-toggle ${autoContinue ? 'is-on' : ''}`.trim()}
                  >
                    {autoContinue ? 'Auto-continue on' : 'Auto-continue off'}
                  </button>
                )}
              </div>

              {autoQueue.length === 0 ? (
                <p className="text-xs text-muted py-2">
                  {autoQueueSourceStatus
                    ? `No additional suggestions right now (${autoQueueSourceStatus}).`
                    : 'No additional suggestions right now.'}
                </p>
              ) : (
                <ul className="autoqueue-list" aria-label="Suggested next tracks">
                  {autoQueue.map((item) => {
                    const t = item.track;
                    if (!t) return null;
                    const tKey = getTrackKey(t);
                    const tArtists = displayArtists(t.artists);
                    const firstReason = item.reasons?.[0]?.label || '';
                    return (
                      <li key={tKey} className="autoqueue-row">
                        <TrackArtwork
                          src={t._kind === 'live' ? t.artwork_url : t.cover_art_url}
                          title={t.title}
                          artists={tArtists}
                          size={32}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="queue-row-title">{t.title}</p>
                          <p className="queue-row-sub">
                            {tArtists}
                            {firstReason ? ` · ${firstReason}` : ''}
                          </p>
                        </div>
                        <div className="flex items-center gap-0.5">
                          {onPromoteAutoQueue && (
                            <button
                              type="button"
                              className="icon-btn icon-btn-sm"
                              aria-label={`Add ${t.title} to queue`}
                              title="Promote to queue"
                              onClick={() => onPromoteAutoQueue(item)}
                            >
                              <ListPlusIcon width={14} height={14} />
                            </button>
                          )}
                          {onOpenCredits && (
                            <button
                              type="button"
                              className="icon-btn icon-btn-sm"
                              aria-label={`Song credits for ${t.title}`}
                              title="Song credits"
                              onClick={() => onOpenCredits(t)}
                            >
                              <CreditsMiniIcon />
                            </button>
                          )}
                          {onDismissAutoQueue && (
                            <button
                              type="button"
                              className="icon-btn icon-btn-sm"
                              aria-label={`Dismiss suggestion ${t.title}`}
                              title="Dismiss for this session"
                              onClick={() => onDismissAutoQueue(tKey)}
                            >
                              <CloseIcon width={13} height={13} />
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        )}
      </motion.div>
    </aside>
  );
}
