import { useEffect, useMemo, useRef, useState } from 'react';
import TrackArtwork from './ui/TrackArtwork';
import ContextMenu from './ui/ContextMenu';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import SuggestionShelf from './SuggestionShelf';
import {
  AlertIcon,
  ListPlusIcon,
  PlayIcon,
  QueueIcon,
  RefreshIcon,
  SearchIcon,
  SignalBars,
  SparkIcon,
  UploadIcon,
} from './ui/Icons';
import { formatCatalogDuration, formatCount, isDbTrue } from '../lib/format';
import { buildStatsKey } from '../lib/listeningOccurrence';
import { filterAndRankTracks } from '../lib/trackFilter';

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
    <div className="track-table-wrap" aria-hidden="true">
      {[0, 1, 2, 3, 4, 5].map((row) => (
        <div key={row} className="skeleton-row">
          <span className="skeleton skeleton-line w-4" />
          <span className="skeleton skeleton-line" style={{ width: `${55 + ((row * 11) % 30)}%` }} />
          <span className="skeleton skeleton-line w-16" />
          <span className="skeleton skeleton-line w-8" />
          <span className="skeleton h-7 w-7 rounded-full" />
        </div>
      ))}
    </div>
  );
}

const FILTER_OPTIONS = [
  { key: 'all', label: 'All' },
  { key: 'playable', label: 'With sources' },
  { key: 'non-demo', label: 'Non-demo' },
  { key: 'demo', label: 'Demo only' },
];

export default function TrackList({
  tracks,
  loading,
  error,
  activeTrackId,
  onPlayTrack,
  onPlayNext,
  onAddToQueue,
  onOpenCredits,
  onRequestAddToPlaylist,
  playlists = [],
  scope = 'saved',
  onScopeChange,
  onRemoveSaved,
  onBatchAddToPlaylist,
  onRetry,
  onUpload,
  onImport,
  onSearchFocus,
  onSelectArtist,
  authToken = '',
  accountScope = '',
  onRequireAuth,
  onLikeError,
  statsByKey = {},
  queueTracks = [],
  queueRevision = 0,
  onRegisterVisibleTracks,
}) {
  const [filterMode, setFilterMode] = useState('all');
  const [filterText, setFilterText] = useState('');
  const [genreFilter, setGenreFilter] = useState('');
  const [sortMode, setSortMode] = useState('title');
  const [selectedIds, setSelectedIds] = useState([]);
  const [bulkPlaylistId, setBulkPlaylistId] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const checkboxRefs = useRef({});
  const lastToggledIdRef = useRef(null);
  const filterInputRef = useRef(null);

  useEffect(() => {
    const validIds = new Set(tracks.map((track) => Number(track.master_track_id)));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => validIds.has(Number(id)));
      return next.length === prev.length ? prev : next;
    });
  }, [tracks]);

  function restoreSelectionFocus(preferredId = lastToggledIdRef.current) {
    window.requestAnimationFrame(() => {
      const target = preferredId != null ? checkboxRefs.current[preferredId] : null;
      if (target && document.contains(target)) {
        target.focus();
        return;
      }
      const fallback = filterInputRef.current || document.getElementById('library-filter-text');
      fallback?.focus?.();
    });
  }

  function clearSelectionAndFocus() {
    const lastId = lastToggledIdRef.current;
    setSelectedIds([]);
    restoreSelectionFocus(lastId);
  }

  async function handleBulkRemoveSaved() {
    if (bulkBusy || selectedIds.length === 0) return;
    const lastId = lastToggledIdRef.current;
    setBulkBusy(true);
    try {
      await onRemoveSaved?.(selectedIds);
      setSelectedIds([]);
    } finally {
      setBulkBusy(false);
      restoreSelectionFocus(lastId);
    }
  }

  async function handleBulkAddToPlaylist() {
    if (bulkBusy || !bulkPlaylistId || selectedIds.length === 0) return;
    const lastId = lastToggledIdRef.current;
    setBulkBusy(true);
    try {
      await onBatchAddToPlaylist?.(selectedIds, Number(bulkPlaylistId));
      setSelectedIds([]);
    } finally {
      setBulkBusy(false);
      restoreSelectionFocus(lastId);
    }
  }

  const sourceTotal = tracks.reduce(
    (total, track) => total + (Number(track.available_sources) || 0),
    0
  );
  const fixtureCatalog = tracks.length > 0 && tracks.every((track) => isDbTrue(track.is_demo));

  const genres = useMemo(() => [...new Set(tracks.map((track) => track.genre_name).filter(Boolean))].sort(), [tracks]);
  const filteredTracks = useMemo(() => {
    const compareBySortMode = (a, b) => {
      if (sortMode === 'artist') return String(a.artists || '').localeCompare(String(b.artists || ''));
      if (sortMode === 'duration') return Number(a.duration_seconds || 0) - Number(b.duration_seconds || 0);
      if (sortMode === 'recent') return Number(b.master_track_id) - Number(a.master_track_id);
      return String(a.title || '').localeCompare(String(b.title || ''));
    };

    const base = tracks.filter((track) => {
      if (filterMode === 'playable' && (Number(track.available_sources) || 0) <= 0) return false;
      if (filterMode === 'non-demo' && isDbTrue(track.is_demo)) return false;
      if (filterMode === 'demo' && !isDbTrue(track.is_demo)) return false;
      if (genreFilter && track.genre_name !== genreFilter) return false;
      return true;
    });

    const trimmedQuery = filterText.trim();
    if (!trimmedQuery) {
      return [...base].sort(compareBySortMode);
    }

    return filterAndRankTracks(trimmedQuery, base, compareBySortMode);
  }, [tracks, filterMode, filterText, genreFilter, sortMode]);

  return (
    <section id="library" aria-labelledby="library-title" className="center-inner">
      <header className="view-header">
        <div className="min-w-0">
          <p className="view-kicker">{fixtureCatalog ? 'Database sample data' : 'Unified index'}</p>
          <h1 id="library-title" className="view-title">
            Library
          </h1>
          <p className="view-sub">
            {loading
              ? 'Loading tracks…'
              : `${formatCount(tracks.length)} track${tracks.length === 1 ? '' : 's'} · ${formatCount(sourceTotal)} linked source${sourceTotal === 1 ? '' : 's'}`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onUpload}
            className="btn btn-secondary btn-sm"
          >
            <UploadIcon width={14} height={14} />
            Upload
          </button>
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
        <div className="mt-4">
          <p className="visually-hidden" role="status" aria-live="polite">
            Loading the library…
          </p>
          <LibrarySkeleton />
        </div>
      )}

      {!loading && error && (
        <div className="state-block" role="alert">
          <span className="state-icon">
            <AlertIcon />
          </span>
          <h2 className="state-title">Could not load the library</h2>
          <p className="state-text">
            The library request failed. Retry to load your tracks, or search the
            provider catalogs while you wait.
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
        <>
          <div className="state-block">
            <span className="state-icon">
              <SparkIcon />
            </span>
            <h2 className="state-title">Nothing in the library yet</h2>
            <p className="state-text">
              Upload audio you have permission to use, import a playlist, or
              search a connected provider to find your first track.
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
          <SuggestionShelf
            surface="library"
            excludeTracks={queueTracks}
            queueTracks={queueTracks}
            limit={12}
            variant="grid"
            title="Suggested tracks to start your library"
            subtitle="Play directly or add to your queue"
            token={authToken}
            accountScope={accountScope}
            queueRevision={queueRevision}
            statsByKey={statsByKey}
            onRegisterVisibleTracks={onRegisterVisibleTracks}
            onPlayTrack={onPlayTrack}
            onPlayNext={onPlayNext}
            onAddToQueue={onAddToQueue}
            onAddToPlaylist={onRequestAddToPlaylist}
            onOpenCredits={onOpenCredits}
            onRequireAuth={onRequireAuth}
            onLikeError={onLikeError}
          />
        </>
      )}

      {!loading && !error && tracks.length > 0 && (
        <>
          <div className="library-toolbar">
            <div className="chip-row" role="group" aria-label="Library scope">
              {['all', 'saved'].map((value) => (
                <button key={value} type="button" className="chip" aria-pressed={scope === value}
                  onClick={() => { setSelectedIds([]); onScopeChange?.(value); }}>
                  {value === 'all' ? 'All' : 'Saved'}
                </button>
              ))}
            </div>
            <div className="chip-row" role="group" aria-label="Filter library tracks">
              {FILTER_OPTIONS.map((opt) => (
                <button key={opt.key} type="button" className="chip" aria-pressed={filterMode === opt.key}
                  onClick={() => setFilterMode(opt.key)}>{opt.label}</button>
              ))}
            </div>
            <div className="flex flex-wrap gap-2">
              <label className="visually-hidden" htmlFor="library-filter-genre">Filter by genre</label>
              <select id="library-filter-genre" className="field" value={genreFilter} onChange={(event) => setGenreFilter(event.target.value)}>
                <option value="">All genres</option>
                {genres.map((genre) => <option key={genre} value={genre}>{genre}</option>)}
              </select>
              <label className="visually-hidden" htmlFor="library-sort">Sort tracks</label>
              <select id="library-sort" className="field" value={sortMode} onChange={(event) => setSortMode(event.target.value)}>
                <option value="title">Title</option><option value="artist">Artist</option><option value="duration">Duration</option><option value="recent">Recently added</option>
              </select>
              <label className="visually-hidden" htmlFor="library-filter-text">Filter tracks in library</label>
              <input ref={filterInputRef} id="library-filter-text" type="search" value={filterText} onChange={(e) => setFilterText(e.target.value)} placeholder="Filter library…" className="library-filter-input" />
            </div>
          </div>

          {selectedIds.length > 0 && (
            <div className="library-selection-bar" role="region" aria-label="Selected track actions">
              <span className="field-hint library-selection-count">{selectedIds.length} selected</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleBulkRemoveSaved}
                disabled={bulkBusy || !tracks.some((track) => selectedIds.includes(Number(track.master_track_id)) && isDbTrue(track.is_saved))}
              >
                Remove saved
              </button>
              <select
                className="field library-selection-select"
                aria-label="Choose playlist for selected tracks"
                value={bulkPlaylistId}
                disabled={bulkBusy}
                onChange={(event) => setBulkPlaylistId(event.target.value)}
              >
                <option value="">Choose playlist…</option>
                {playlists.map((playlist) => <option key={playlist.playlist_id} value={playlist.playlist_id}>{playlist.title}</option>)}
              </select>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={bulkBusy || !bulkPlaylistId}
                onClick={handleBulkAddToPlaylist}
              >
                Add selected
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={bulkBusy}
                onClick={clearSelectionAndFocus}
              >
                Clear selection
              </button>
            </div>
          )}

          {fixtureCatalog && (
            <p className="fixture-note">
              These sample tracks do not have playable provider links. Try a live example on Home or search a provider catalog.
            </p>
          )}

          {filteredTracks.length === 0 ? (
            <div className="state-block">
              <h2 className="state-title">No matching tracks</h2>
              <p className="state-text">Adjust your library filter or search across live providers.</p>
              <div className="state-actions">
                <button
                  type="button"
                  onClick={() => {
                    setFilterMode('all');
                    setFilterText('');
                    setGenreFilter('');
                  }}
                  className="btn btn-secondary btn-sm"
                >
                  Clear filters
                </button>
              </div>
            </div>
          ) : (
            <div className="track-table-wrap">
              <div className="track-columns" aria-hidden="true">
                <span className="text-center">#</span>
                <span>Track</span>
                <span>Sources</span>
                <span className="track-col-genre">Genre</span>
                <span className="text-right">Time</span>
                <span />
              </div>
              <ol aria-label="Unified track library">
                {filteredTracks.map((track, index) => {
                  const isActive = track.master_track_id === activeTrackId;
                  const artists = track.artists || 'Unknown artist';
                  const sources = Number(track.available_sources) || 0;
                  const statsKey = buildStatsKey(track);
                  const stats = statsKey ? statsByKey[statsKey] : null;
                  const playLabel = isActive
                    ? `Play ${track.title} again`
                    : `Play ${track.title} by ${artists}`;

                  return (
                    <li key={track.master_track_id}>
                      <div className={`track-row ${isActive ? 'is-active' : ''}`}>
                        <div className="track-index-cell">
                          <input
                            ref={(el) => {
                              const id = Number(track.master_track_id);
                              if (el) checkboxRefs.current[id] = el;
                              else delete checkboxRefs.current[id];
                            }}
                            type="checkbox"
                            aria-label={`Select ${track.title}`}
                            checked={selectedIds.includes(Number(track.master_track_id))}
                            onChange={(event) => {
                              const id = Number(track.master_track_id);
                              lastToggledIdRef.current = id;
                              setSelectedIds((previous) => event.target.checked
                                ? [...new Set([...previous, id])]
                                : previous.filter((item) => item !== id));
                            }}
                          />
                          {isActive ? (
                            <SignalBars />
                          ) : (
                            <span className="track-index" aria-hidden="true">
                              {index + 1}
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => onPlayTrack(track)}
                            className="track-hover-play"
                            aria-label={playLabel}
                            title={isActive ? 'Play again' : 'Play'}
                          >
                            <PlayIcon />
                          </button>
                        </div>

                        <div className="track-main">
                          <TrackArtwork
                            src={track.cover_art_url}
                            title={track.title}
                            artists={artists}
                            size={40}
                            active={isActive}
                          />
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
                              {artists !== 'Unknown artist' && onSelectArtist ? (
                                <button
                                  type="button"
                                  onClick={() => onSelectArtist(artists.split(',')[0].trim())}
                                  className="track-artist-link"
                                >
                                  {artists}
                                </button>
                              ) : (
                                artists
                              )}
                              {track.album_title ? ` · ${track.album_title}` : ''}
                              <span className="track-mobile-meta">
                                {' '}
                                · {sources} source{sources === 1 ? '' : 's'}
                              </span>
                            </p>
                            {track.import_origins && (
                              <p className="track-sub text-xs">Source: {track.import_origins}</p>
                            )}
                            {stats && (
                              <div className="mt-1">
                                <TrackStatsBadge stats={stats} compact />
                              </div>
                            )}
                          </div>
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

                        <span className="track-time">{formatCatalogDuration(track.duration_seconds, '—')}</span>

                        <div className="flex items-center justify-end gap-0.5">
                          <LikeButton
                            track={track}
                            authToken={authToken}
                            onRequireAuth={onRequireAuth}
                            onError={onLikeError}
                          />
                          <ContextMenu
                          label={`Actions for ${track.title}`}
                          items={[
                            {
                              id: 'play',
                              label: isActive ? 'Play again' : 'Play now',
                              icon: <PlayIcon width={13} height={13} />,
                              onSelect: () => onPlayTrack(track),
                            },
                            {
                              id: 'play-next',
                              label: 'Play next',
                              icon: <QueueIcon width={14} height={14} />,
                              onSelect: () => onPlayNext(track),
                            },
                            {
                              id: 'add-queue',
                              label: 'Add to queue',
                              icon: <ListPlusIcon width={14} height={14} />,
                              onSelect: () => onAddToQueue(track),
                            },
                            {
                              id: 'add-playlist',
                              label: 'Add to playlist',
                              icon: <ListPlusIcon width={14} height={14} />,
                              onSelect: () => onRequestAddToPlaylist?.(track),
                            },
                            ...(onOpenCredits ? [{
                              id: 'credits',
                              label: 'Song credits',
                              icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>,
                              onSelect: () => onOpenCredits(track),
                            }] : []),
                          ]}
                        />
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
          )}

          <SuggestionShelf
            surface="library"
            seed={tracks[0] || null}
            excludeTracks={[...tracks, ...queueTracks]}
            queueTracks={queueTracks}
            limit={10}
            variant="grid"
            title="Expand your library"
            subtitle="Fresh picks excluding tracks already in your library"
            token={authToken}
            accountScope={accountScope}
            queueRevision={queueRevision}
            statsByKey={statsByKey}
            onRegisterVisibleTracks={onRegisterVisibleTracks}
            onPlayTrack={onPlayTrack}
            onPlayNext={onPlayNext}
            onAddToQueue={onAddToQueue}
            onAddToPlaylist={onRequestAddToPlaylist}
            onOpenCredits={onOpenCredits}
            onRequireAuth={onRequireAuth}
            onLikeError={onLikeError}
          />
        </>
      )}
    </section>
  );
}
