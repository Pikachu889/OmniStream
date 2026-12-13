import ProviderMark from './ui/ProviderMark';
import {
  AlertIcon,
  PlayIcon,
  RefreshIcon,
  SearchIcon,
  SparkIcon,
  UploadIcon,
} from './ui/Icons';
import { formatCount, formatDuration, isDbTrue } from '../lib/format';

function SourceChain({ count }) {
  const safe = Math.max(Number(count) || 0, 0);
  const dots = Math.min(Math.max(safe, 0), 4);
  const label = safe === 0 ? 'No linked source' : `${safe} linked source${safe === 1 ? '' : 's'}`;
  return (
    <span className="source-chain" data-empty={safe === 0} aria-label={label}>
      <span className="source-dots" aria-hidden="true">
        {Array.from({ length: dots || 1 }).map((_, index) => (
          <span key={index} className="source-dot" />
        ))}
      </span>
      <span>{safe === 0 ? 'No source' : `${formatCount(safe)} source${safe === 1 ? '' : 's'}`}</span>
    </span>
  );
}

function LibrarySkeleton() {
  return (
    <div aria-hidden="true">
      {[0, 1, 2, 3, 4, 5].map((row) => (
        <div key={row} className="skeleton-row">
          <span className="skeleton skeleton-line w-4" />
          <span className="skeleton skeleton-line" style={{ width: `${58 + ((row * 11) % 30)}%` }} />
          <span className="skeleton skeleton-line w-16" />
          <span className="skeleton skeleton-line w-8" />
          <span className="skeleton h-8 w-8 rounded-full" />
        </div>
      ))}
    </div>
  );
}

export default function TrackList({
  tracks,
  loading,
  error,
  activeTrackId,
  onPlayTrack,
  onRetry,
  onUpload,
  onImport,
  onSearchFocus,
}) {
  const sourceTotal = tracks.reduce(
    (total, track) => total + (Number(track.available_sources) || 0),
    0
  );
  const fixtureCatalog = tracks.length > 0 && tracks.every((track) => isDbTrue(track.is_demo));

  return (
    <section id="library" aria-labelledby="library-title" className="panel workspace-section">
      <header className="panel-head">
        <div className="min-w-0">
          <p className="panel-kicker">{fixtureCatalog ? 'Database sample data' : 'Unified index'}</p>
          <h2 id="library-title" className="panel-title">
            Library
            <span className="panel-count">{loading ? '—' : formatCount(tracks.length)}</span>
          </h2>
        </div>
        <div className="panel-meta">
          {!loading && !error && (
            <span>
              {formatCount(sourceTotal)} linked source{sourceTotal === 1 ? '' : 's'}
            </span>
          )}
          <button
            type="button"
            onClick={onRetry}
            disabled={loading}
            className="icon-btn"
            aria-label="Refresh the library"
            title="Refresh the library"
          >
            <RefreshIcon />
          </button>
        </div>
      </header>

      {loading && (
        <>
          <p className="visually-hidden" role="status" aria-live="polite">
            Loading the library…
          </p>
          <LibrarySkeleton />
        </>
      )}

      {!loading && error && (
        <div className="state-block" role="alert">
          <span className="state-icon">
            <AlertIcon />
          </span>
          <h3 className="state-title">The library went quiet</h3>
          <p className="state-text">
            OmniStream could not reach the unified track index. Nothing has been
            replaced with placeholder tracks.
          </p>
          <p className="state-error-text">{error}</p>
          <div className="state-actions">
            <button type="button" onClick={onRetry} className="btn btn-primary">
              Try again
            </button>
            <button type="button" onClick={onSearchFocus} className="btn btn-secondary">
              <SearchIcon width={15} height={15} />
              Search services
            </button>
          </div>
        </div>
      )}

      {!loading && !error && tracks.length === 0 && (
        <div className="state-block">
          <span className="state-icon">
            <SparkIcon />
          </span>
          <h3 className="state-title">Nothing in the library yet</h3>
          <p className="state-text">
            Add your own audio, import a playlist from a connected service, or
            search the live atlas to find a first track.
          </p>
          <div className="state-actions">
            <button type="button" onClick={onUpload} className="btn btn-primary">
              <UploadIcon width={15} height={15} />
              Upload audio
            </button>
            <button type="button" onClick={onImport} className="btn btn-secondary">
              Import a playlist
            </button>
            <button type="button" onClick={onSearchFocus} className="btn btn-ghost">
              Search services
            </button>
          </div>
        </div>
      )}

      {!loading && !error && tracks.length > 0 && (
        <>
          {fixtureCatalog && (
            <p className="fixture-note">
              These rows are seeded demo records with placeholder provider IDs. Use the real-track picks above or search a connected catalog for playable provider links.
            </p>
          )}
          <div className="track-columns" aria-hidden="true">
            <span>#</span>
            <span>Track</span>
            <span>Sources</span>
            <span className="track-col-genre">Genre</span>
            <span className="text-right">Time</span>
            <span />
          </div>
          <ol aria-label="Unified track library">
            {tracks.map((track, index) => {
              const isActive = track.master_track_id === activeTrackId;
              const artists = track.artists || 'Unknown artist';
              const sources = Number(track.available_sources) || 0;
              const playLabel = isActive
                ? `Play ${track.title} again`
                : `Play ${track.title} by ${artists}`;

              return (
                <li key={track.master_track_id}>
                  <div className={`track-row ${isActive ? 'is-active' : ''}`}>
                    <span className="track-index" aria-hidden="true">
                      {String(index + 1).padStart(2, '0')}
                    </span>

                    <div className="min-w-0">
                      <div className="track-title-line">
                        <button
                          type="button"
                          onClick={() => onPlayTrack(track)}
                          className="track-title-btn"
                          aria-label={playLabel}
                        >
                          {track.title}
                        </button>
                        {isActive && <span className="badge badge-signal">In player</span>}
                        {isDbTrue(track.is_demo) && (
                          <span className="badge badge-demo" aria-label="Demo track">
                            Demo
                          </span>
                        )}
                      </div>
                      <p className="track-sub">
                        {artists}
                        {track.album_title ? ` · ${track.album_title}` : ''}
                        <span className="track-mobile-meta">
                          {' '}
                          · {sources} source{sources === 1 ? '' : 's'}
                        </span>
                      </p>
                    </div>

                    <div className="track-sources">
                      <SourceChain count={sources} />
                    </div>

                    <div className="track-genre">
                      {track.genre_name ? (
                        <span className="badge badge-muted">{track.genre_name}</span>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </div>

                    <span className="track-time">{formatDuration(track.duration_seconds)}</span>

                    <button
                      type="button"
                      onClick={() => onPlayTrack(track)}
                      className="play-btn"
                      aria-label={playLabel}
                      title={isActive ? 'Play again' : 'Play'}
                    >
                      <PlayIcon />
                    </button>
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}
