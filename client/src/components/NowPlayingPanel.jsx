import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import LyricsPanel from './LyricsPanel';
import SuggestionShelf from './SuggestionShelf';
import ProviderMark, { providerLabel } from './ui/ProviderMark';
import TrackArtwork from './ui/TrackArtwork';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import {
  CloseIcon,
  CollapseIcon,
  ExpandIcon,
  ExternalIcon,
  TrashIcon,
} from './ui/Icons';
import { displayArtists, formatDuration } from '../lib/format';
import { getTrackKey } from '../lib/queue';
import { deriveSourceDropdownOptions } from '../lib/sourceDiscovery';
import { resolveUnifiedPlaybackStatus } from '../lib/playbackStateMachine';
import { computeQueueDragTilt } from '../lib/queueDragTilt';
import { getProviderStageDimensions } from '../lib/embedBounds';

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
  stageAnchorRef = null,
  measuredStageHeight = 0,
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
  preferredPlatform,
  sources = [],
  sourceDiscovery = null,
  onChangePlatform,
  onUseAutoSource,
  onRetryPlayback,
  onOpenCredits,
  onMilestonesUnlocked,
  queue,
  queueIndex,
  queueRevision = 0,
  onPlayTrack,
  onPlayNext,
  onAddToQueue,
  onReplaceUpcoming,
  onSwapUpcoming,
  onPlayQueueIndex,
  onRemoveQueueEntry,
  onReorderQueue,
  onClearQueue,
  autoContinue = false,
  onToggleAutoContinue,
  onQueueSuggestionsChange,
  queueAnnouncement = '',
  isPlaying,
  autoplayBlocked = false,
  onResumeAutoplay,
  observedState = 'idle',
  observedReason = '',
  unexpectedMute = null,
  onToggleMute,
  positionSeconds = 0,
  durationSeconds = 0,
  activeTrackStats = null,
  activeTrackStatsMeta = null,
  activeSourceStats = null,
  activeSourceStatsMeta = null,
  statsByKey = {},
  onRegisterVisibleTracks,
  authToken = '',
  accountScope = '',
  onRequireAuth,
  onLikeError,
}) {
  const [notesOpen, setNotesOpen] = useState(false);
  const [similarFallbackLabel, setSimilarFallbackLabel] = useState('');
  const [dragState, setDragState] = useState(null); // { fromIdx, overIdx, pointerId, offsetY, startY, pointerType }
  const [dragTiltDeg, setDragTiltDeg] = useState(0);
  const [keyboardGrabIdx, setKeyboardGrabIdx] = useState(-1);
  const [localAnnouncement, setLocalAnnouncement] = useState('');
  const queueListRef = useRef(null);
  const handleRefs = useRef({});
  const reorderingFocusUidRef = useRef(null);
  const lastDragSampleRef = useRef({ y: 0, t: 0 });
  const dragTiltRef = useRef(0);
  const tiltDecayTimerRef = useRef(0);
  const reduceMotion = useReducedMotion();
  const dragStateRef = useRef(null);
  dragStateRef.current = dragState;

  const clearDragTilt = () => {
    if (tiltDecayTimerRef.current) {
      window.clearTimeout(tiltDecayTimerRef.current);
      tiltDecayTimerRef.current = 0;
    }
    dragTiltRef.current = 0;
    setDragTiltDeg(0);
  };

  const isClosed = mode === 'closed' && !expanded;
  const showNowPlaying = mode === 'now-playing' || expanded;
  const showLyrics = mode === 'lyrics' && !expanded;
  const showQueue = mode === 'queue' && !expanded;

  const announce = (msg) => {
    setLocalAnnouncement('');
    window.requestAnimationFrame(() => setLocalAnnouncement(msg));
  };

  useEffect(() => {
    if (!showQueue || queue.length <= 1) {
      setDragState(null);
      clearDragTilt();
      setKeyboardGrabIdx(-1);
      reorderingFocusUidRef.current = null;
    }
  }, [showQueue, queue.length]);

  useEffect(() => {
    if (reduceMotion) clearDragTilt();
  }, [reduceMotion]);

  useEffect(() => () => {
    clearDragTilt();
    reorderingFocusUidRef.current = null;
  }, []);

  useEffect(() => {
    if (!dragState) return undefined;
    function onKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setDragState(null);
        clearDragTilt();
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
    clearDragTilt();
    lastDragSampleRef.current = { y: event.clientY, t: performance.now() };
    setDragState({
      fromIdx: idx,
      overIdx: idx,
      pointerId: event.pointerId,
      pointerType: event.pointerType || '',
      startY: event.clientY,
      offsetY: 0,
    });
  }

  function handleDragPointerMove(event) {
    const active = dragStateRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    event.preventDefault();
    const now = performance.now();
    const prevSample = lastDragSampleRef.current;
    const nextTilt = computeQueueDragTilt({
      deltaY: event.clientY - prevSample.y,
      deltaTimeMs: now - prevSample.t,
      pointerType: event.pointerType || active.pointerType || '',
      reduceMotion,
      prevTiltDeg: dragTiltRef.current,
    });
    lastDragSampleRef.current = { y: event.clientY, t: now };
    dragTiltRef.current = nextTilt;
    setDragTiltDeg(nextTilt);
    if (tiltDecayTimerRef.current) window.clearTimeout(tiltDecayTimerRef.current);
    if (nextTilt !== 0) {
      tiltDecayTimerRef.current = window.setTimeout(() => {
        dragTiltRef.current = 0;
        setDragTiltDeg(0);
        tiltDecayTimerRef.current = 0;
      }, 90);
    }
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
    clearDragTilt();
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
    clearDragTilt();
    announce('Reorder cancelled.');
  }

  function restoreMovedHandleFocus(entryUid) {
    if (entryUid == null) return;
    reorderingFocusUidRef.current = entryUid;
    window.requestAnimationFrame(() => {
      const target = handleRefs.current[entryUid];
      target?.focus?.();
      window.requestAnimationFrame(() => {
        if (reorderingFocusUidRef.current === entryUid) {
          reorderingFocusUidRef.current = null;
        }
      });
    });
  }

  function moveRowBy(idx, delta, { restoreFocus = false } = {}) {
    if (!onReorderQueue) return;
    const toIdx = idx + delta;
    if (toIdx < 0 || toIdx >= queue.length) return;
    const movedEntry = queue[idx];
    const movedTitle = movedEntry?.track?.title || 'Track';
    if (restoreFocus && movedEntry?.uid != null) {
      reorderingFocusUidRef.current = movedEntry.uid;
    }
    onReorderQueue(idx, toIdx);
    announce(`Moved ${movedTitle} to position ${toIdx + 1} of ${queue.length}.`);
    if (restoreFocus && movedEntry?.uid != null) {
      restoreMovedHandleFocus(movedEntry.uid);
    }
  }

  function handleHandleKeyDown(event, idx) {
    if (!onReorderQueue || queue.length <= 1) return;
    if (event.altKey && event.key === 'ArrowUp') {
      event.preventDefault();
      moveRowBy(idx, -1, { restoreFocus: true });
      return;
    }
    if (event.altKey && event.key === 'ArrowDown') {
      event.preventDefault();
      moveRowBy(idx, 1, { restoreFocus: true });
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
        moveRowBy(idx, -1, { restoreFocus: true });
        setKeyboardGrabIdx(idx - 1);
      } else if (event.key === 'ArrowDown' && idx < queue.length - 1) {
        event.preventDefault();
        moveRowBy(idx, 1, { restoreFocus: true });
        setKeyboardGrabIdx(idx + 1);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        setKeyboardGrabIdx(-1);
        announce('Reorder cancelled.');
      }
    }
  }

  const platform = stream?.platform || '';
  const hasEmbed = Boolean(stream?.embed_url) && stream?.embed_valid !== false;
  const supportsVolume = platform === 'Local_Upload' || (hasEmbed && (platform === 'YouTube' || platform === 'SoundCloud'));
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
  const upcomingQueueEntries = useMemo(
    () => (queueIndex >= 0 ? queue.slice(queueIndex + 1) : queue),
    [queue, queueIndex]
  );
  const queueExcludeTracks = useMemo(
    () => [...(track ? [track] : []), ...queue.map((e) => e.track).filter(Boolean)],
    [track, queue]
  );
  const queueTracksOnly = useMemo(
    () => queue.map((e) => e.track).filter(Boolean),
    [queue]
  );
  const trackContextKey = useMemo(
    () => (track ? `track|${getTrackKey(track)}` : 'track|none'),
    [track]
  );
  const handleTrackSuggestionsChange = useCallback((items, meta) => {
    const refreshFallback = meta?.refresh?.fallback_used ? (meta?.refresh?.fallback_label || 'Showing familiar picks while similar tracks are unavailable.') : '';
    const hasFamiliarItem = Array.isArray(items) && items.length > 0 && items.every((item) => item?.is_familiar_fallback);
    if (refreshFallback) {
      setSimilarFallbackLabel(refreshFallback);
    } else if (hasFamiliarItem) {
      setSimilarFallbackLabel('Showing familiar picks from your listening profile.');
    } else {
      setSimilarFallbackLabel('');
    }
  }, []);
  useEffect(() => {
    setSimilarFallbackLabel('');
  }, [trackContextKey]);
  const queueTailTrack = queue.length > 0 ? queue[queue.length - 1]?.track : null;
  const { text: statusLabel, tone: statusTone } = resolveUnifiedPlaybackStatus({
    track,
    stream,
    loading,
    error,
    hasEmbed,
    supportsVolume,
    unexpectedMute,
    observedState,
    observedReason,
    isPlaying,
    preferredPlatform,
    isDiscoveringSources,
    sourceDiscoveryError,
    platformLabel: platform ? providerLabel(platform) : '',
  });
  const computedStageDims = getProviderStageDimensions({
    platform: track ? platform : '',
    expanded,
    containerWidth: expanded ? 896 : 320,
  });
  const stageAnchorHeight = measuredStageHeight >= 40 && track
    ? measuredStageHeight
    : computedStageDims.height;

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
        {/* Anchor slot for the single root-mounted PersistentPlayerHost so the iframe/audio DOM node never moves or unmounts */}
        {showNowPlaying && (
          <div
            ref={stageAnchorRef}
            className="np-stage-anchor"
            style={{ minHeight: `${stageAnchorHeight}px` }}
            aria-label="Active media player stage"
          />
        )}

        {/* Single normal-flow status & action region directly below anchor so alerts are never clipped or duplicated */}
        {showNowPlaying && track && !fallbackLoading && fallbackExhausted && (
          <div className="np-status-stack" role="alert">
            <div className="alert alert-error">
              <p className="font-semibold">No playable alternate source found</p>
              <p className="mt-1">{fallbackExhausted.message}</p>
              {fallbackExhausted.triedPlatforms?.length > 0 && (
                <p className="mt-1 text-xs opacity-90">
                  Tried: {fallbackExhausted.triedPlatforms.map((p) => providerLabel(p) || p).join(', ')}.
                </p>
              )}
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
        )}

        {showNowPlaying && track && !fallbackLoading && !fallbackExhausted && error && (
          <div className="np-status-stack" role="alert">
            <div className="alert alert-error">{error}</div>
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
            </div>
          </div>
        )}

        {showNowPlaying && track && !error && !fallbackExhausted && autoplayBlocked && (
          <div className="alert alert-warn flex flex-wrap items-center justify-between gap-2" role="status">
            <span>Browser blocked automatic playback. Press resume to continue listening.</span>
            {onResumeAutoplay && (
              <button type="button" className="btn btn-primary btn-sm" onClick={onResumeAutoplay}>
                Resume playback
              </button>
            )}
          </div>
        )}

        {showNowPlaying && track && !error && !fallbackExhausted && ['stalled', 'recovering', 'error'].includes(observedState) && (
          <div className="alert alert-warn flex flex-wrap items-center justify-between gap-2" role="status">
            <span>{observedReason || (observedState === 'recovering' ? 'Recovering playback…' : 'Playback stalled without forward progress.')}</span>
            {onRetryPlayback && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={onRetryPlayback}>
                Retry
              </button>
            )}
          </div>
        )}

        {showNowPlaying && track && unexpectedMute === true && (
          <div className="alert alert-info flex flex-wrap items-center justify-between gap-2" role="status">
            <span>Player audio appears muted unexpectedly.</span>
            {onToggleMute && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={onToggleMute}>
                Unmute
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
                  {statusLabel && (
                    <span className={`badge ${observedState === 'playing' ? 'badge-ok' : statusTone === 'is-error' || statusTone === 'is-warn' ? 'badge-demo' : 'badge-muted'}`}>
                      {statusLabel}
                    </span>
                  )}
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
                {(activeTrackStats || activeSourceStats) && (
                  <div className="mt-2">
                    <TrackStatsBadge
                      stats={activeTrackStats}
                      meta={activeTrackStatsMeta}
                      activePlatform={stream?.platform || ''}
                      activeExternalId={stream?.external_track_id || ''}
                      activeSourceStats={activeSourceStats}
                      activeSourceStatsMeta={activeSourceStatsMeta}
                    />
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
              {preferredPlatform && unavailablePreferred && !error && !fallbackExhausted && onUseAutoSource && (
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
          </div>
        )}

        {showNowPlaying && track && (
          <SuggestionShelf
            surface="track"
            seed={track}
            contextKey={trackContextKey}
            excludeTracks={queueExcludeTracks}
            queueTracks={queueTracksOnly}
            limit={6}
            variant="compact"
            title="Similar tracks"
            subtitle={similarFallbackLabel || 'Seeded by what is playing now'}
            token={authToken}
            accountScope={accountScope}
            queueRevision={queueRevision}
            statsByKey={statsByKey}
            onRegisterVisibleTracks={onRegisterVisibleTracks}
            onSuggestionsChange={handleTrackSuggestionsChange}
            onPlayTrack={onPlayTrack}
            onPlayNext={onPlayNext}
            onAddToQueue={onAddToQueue}
            onOpenCredits={onOpenCredits}
            onRequireAuth={onRequireAuth}
            onLikeError={onLikeError}
          />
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

                  const rowTiltStyle = isDragging && !reduceMotion
                    ? { '--queue-drag-tilt': `${dragTiltDeg.toFixed(2)}deg` }
                    : undefined;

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
                      <div className="queue-row-inner" style={rowTiltStyle}>
                      {onReorderQueue && (
                        <button
                          ref={(el) => {
                            if (el) handleRefs.current[entry.uid] = el;
                            else delete handleRefs.current[entry.uid];
                          }}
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
                          onLostPointerCapture={handleDragPointerCancel}
                          onBlur={() => {
                            if (reorderingFocusUidRef.current === entry.uid) return;
                            setKeyboardGrabIdx((prev) => (prev === idx ? -1 : prev));
                          }}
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
                      </div>
                    </motion.li>
                  );
                })}
              </ol>
            )}

            <section className="autoqueue-section" aria-label="Auto-queue suggestions">
              <div className="autoqueue-head">
                <div>
                  <p className="text-xs text-muted">
                    Suggested tracks stay separate from your manual queue until you promote, append, swap, or replace upcoming. Auto-continue only runs when Repeat is off and your queue ends.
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

              <SuggestionShelf
                surface="queue"
                seed={track || queueTailTrack}
                excludeTracks={queueExcludeTracks}
                queueTracks={queueTracksOnly}
                limit={8}
                variant="compact"
                title="Auto-queue suggestions"
                subtitle="Refresh anytime without touching the current track"
                token={authToken}
                accountScope={accountScope}
                queueRevision={queueRevision}
                statsByKey={statsByKey}
                onRegisterVisibleTracks={onRegisterVisibleTracks}
                onSuggestionsChange={onQueueSuggestionsChange}
                onPlayTrack={onPlayTrack}
                onPlayNext={onPlayNext}
                onAddToQueue={onAddToQueue}
                onReplaceUpcoming={onReplaceUpcoming}
                onSwapUpcoming={onSwapUpcoming}
                upcomingQueueEntries={upcomingQueueEntries}
                onOpenCredits={onOpenCredits}
                onRequireAuth={onRequireAuth}
                onLikeError={onLikeError}
              />
            </section>
          </div>
        )}
      </motion.div>
    </aside>
  );
}
