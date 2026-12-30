import { providerLabel } from './ui/ProviderMark';
import TrackArtwork from './ui/TrackArtwork';
import {
  ExpandIcon,
  ExternalIcon,
  PanelRightIcon,
  QueueIcon,
  PauseIcon,
  PlayIcon,
  SkipBackIcon,
  SkipForwardIcon,
} from './ui/Icons';
import { displayArtists } from '../lib/format';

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
}) {
  const platform = stream?.platform || '';
  const isLocal = platform === 'Local_Upload';
  const hasEmbed = Boolean(stream?.embed_url) && stream?.embed_valid !== false;
  const openUrl =
    stream?.canonical_url ||
    (stream?.stream_uri?.startsWith('http') ? stream.stream_uri : null) ||
    fallbackExhausted?.openUrl ||
    null;
  const openPlatform = platform || fallbackExhausted?.openPlatform || '';
  const artists = displayArtists(track?.artists);
  const sourceOptions = [...new Map(sources.map((source) => [source.platform, source])).values()];
  const sourceIsAvailable = (source) => source?.is_available === true || source?.is_available === 1 || source?.is_available === '1';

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
    } else if (isLocal) {
      statusText = localAudioSrc
        ? 'Your upload is ready in Now Playing.'
        : localNotice || 'Preparing your upload…';
      if (!localAudioSrc) statusTone = 'is-warn';
    } else if (hasEmbed) {
      statusText = stream.fallback_triggered
        ? stream.fallback_from_platform
          ? `Switched from ${providerLabel(stream.fallback_from_platform) || stream.fallback_from_platform} to ${providerLabel(platform) || platform}.`
          : `Fallback source ready in ${providerLabel(platform)}.`
        : `Ready in the ${providerLabel(platform)} player.`;
    } else {
      statusText = 'No in-room player for this source.';
      statusTone = 'is-warn';
    }
  }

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
          <div className="min-w-0">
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
        </div>

        <div className="dock-transport">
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

          <label htmlFor="preferred-platform" className="visually-hidden">
            Preferred source
          </label>
          <select
            id="preferred-platform"
            value={preferredPlatform}
            onChange={(event) => onChangePlatform(event.target.value)}
            className="field dock-source-select"
            disabled={!track}
          >
            <option value="">Auto source</option>
            {sourceOptions.map((source) => (
              <option key={source.platform} value={source.platform} disabled={!sourceIsAvailable(source)}>
                {source.platform.replace('_', ' ')}{sourceIsAvailable(source) ? '' : ' · unavailable'}
              </option>
            ))}
            {sourceOptions.length === 0 && <option value={platform} disabled>{platform || 'No source'} · unavailable</option>}
          </select>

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

          {error && preferredPlatform && (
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
