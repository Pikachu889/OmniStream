import { useEffect, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import PersistentPlayerHost from './PersistentPlayerHost';
import ProviderMark, { providerLabel } from './ui/ProviderMark';
import TrackArtwork from './ui/TrackArtwork';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import {
  CloseIcon,
  CollapseIcon,
  ExpandIcon,
  ExternalIcon,
  RepeatIcon,
  ShuffleIcon,
  TrashIcon,
  VolumeIcon,
} from './ui/Icons';
import { displayArtists, formatDuration } from '../lib/format';
import { getTrackKey } from '../lib/queue';

const SOURCE_PLATFORMS = ['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload'];
const ROW_TRANSITION = {
  duration: 0.24,
  ease: [0.22, 1, 0.36, 1],
};

export default function NowPlayingPanel({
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
  onChangePlatform,
  onUseAutoSource,
  onRetryPlayback,
  onEmbedFailure,
  queue,
  queueIndex,
  onPlayQueueIndex,
  onRemoveQueueEntry,
  onClearQueue,
  isPlaying,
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
  const reduceMotion = useReducedMotion();
  const npVolumeWrapRef = useRef(null);

  const isClosed = mode === 'closed' && !expanded;
  const showNowPlaying = mode === 'now-playing' || expanded;
  const showQueue = mode === 'queue' && !expanded;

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

  const upcomingCount =
    queueIndex >= 0 ? Math.max(queue.length - queueIndex - 1, 0) : queue.length;

  return (
    <aside
      id="now-playing-panel"
      aria-label="Now playing and queue"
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
        {/* Single persistent player container: hidden via CSS when viewing Queue or closed so iframe/audio never unmounts */}
        <div
          className={`np-stage-slot ${showNowPlaying ? '' : 'is-hidden'}`.trim()}
          aria-hidden={!showNowPlaying}
          inert={!showNowPlaying}
        >
          <PersistentPlayerHost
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
            onProgress={onProgress}
          />
        </div>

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
              >
                <option value="">Auto source</option>
                {(() => {
                  const npOptions = sources.length > 0
                    ? [...new Map(
                        [
                          ...sources,
                          ...(track?._kind === 'live'
                            ? ['Spotify', 'YouTube', 'SoundCloud'].map((p) => ({ platform: p, is_available: true }))
                            : []),
                        ]
                          .filter((source) => Boolean(source?.platform))
                          .map((source) => [source.platform, source])
                      ).values()]
                    : [
                        { platform: 'Spotify', is_available: true },
                        { platform: 'YouTube', is_available: true },
                        { platform: 'SoundCloud', is_available: true },
                        ...(track?._kind === 'live' ? [] : [{ platform: 'Local_Upload', is_available: true }]),
                      ];
                  const hasPreferred = !preferredPlatform || npOptions.some((s) => s.platform === preferredPlatform);
                  return (
                    <>
                      {npOptions.map((source) => {
                        const available = source?.is_available === true || source?.is_available === 1 || source?.is_available === '1';
                        return (
                          <option key={source.platform} value={source.platform} disabled={!available}>
                            {providerLabel(source.platform) || source.platform}{available ? '' : ' · unavailable'}
                          </option>
                        );
                      })}
                      {!hasPreferred && (
                        <option value={preferredPlatform}>
                          {providerLabel(preferredPlatform) || preferredPlatform.replace('_', ' ')}
                        </option>
                      )}
                    </>
                  );
                })()}
              </select>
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
              {preferredPlatform && error && onUseAutoSource && (
                <button type="button" onClick={onUseAutoSource} className="btn btn-secondary btn-sm">
                  Use Auto source
                </button>
              )}
            </div>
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
              </div>
            )}
          </div>
        )}

        {showQueue && (
          <div className="queue-section">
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
              Provider embeds control their own playback. Use Next / Previous in the dock or select a queued track below to advance.
            </p>

            {queue.length === 0 ? (
              <div className="state-block">
                <p className="state-text">
                  Your queue is empty. Use the menu on any track or click Play all on a playlist to build Up Next.
                </p>
              </div>
            ) : (
              <ol className="queue-list" aria-label="Playback queue">
                {queue.map((entry, idx) => {
                  const isCurrent = idx === queueIndex;
                  const item = entry.track;
                  const itemArtists = displayArtists(item.artists);
                  return (
                    <motion.li
                      layout={reduceMotion ? false : 'position'}
                      transition={reduceMotion ? { duration: 0 } : ROW_TRANSITION}
                      key={`${entry.uid}-${getTrackKey(item)}`}
                      className={`queue-row ${isCurrent ? 'is-current' : ''}`}
                    >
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
                      <div className="flex items-center gap-0.5">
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
          </div>
        )}
      </motion.div>
    </aside>
  );
}
