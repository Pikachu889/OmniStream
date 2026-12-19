import { useMemo, useState } from 'react';
import SearchBar from './SearchBar';
import ProviderMark from './ui/ProviderMark';
import TrackArtwork from './ui/TrackArtwork';
import ContextMenu from './ui/ContextMenu';
import { ListPlusIcon, PlayIcon, QueueIcon, SearchIcon } from './ui/Icons';
import { formatCount, formatDuration, formatMilliseconds } from '../lib/format';

const TABS = [
  { key: 'all', label: 'All' },
  { key: 'local', label: 'Library' },
  { key: 'Spotify', label: 'Spotify' },
  { key: 'YouTube', label: 'YouTube' },
  { key: 'SoundCloud', label: 'SoundCloud' },
];

export default function SearchResultsView({
  searchState,
  onSearchStateChange,
  onPlayTrack,
  onPlayNext,
  onAddToQueue,
  onRequestAddToPlaylist,
  onSaveToLibrary,
  onFocusSearch,
  token = '',
}) {
  const [providerTab, setProviderTab] = useState('all');
  const { query, local_results = [], provider_results = [], provider_status = {}, loading, error } = searchState;

  const allItems = useMemo(
    () => [...local_results, ...provider_results],
    [local_results, provider_results]
  );

  const visibleItems = useMemo(() => {
    if (providerTab === 'all') return allItems;
    if (providerTab === 'local') return local_results;
    return provider_results.filter((item) => item.provider === providerTab);
  }, [allItems, local_results, provider_results, providerTab]);

  const statusEntries = Object.entries(provider_status).filter(
    ([, status]) => status && status.status !== 'ok'
  );

  return (
    <section aria-labelledby={query ? 'search-results-title' : undefined} className="center-inner">
      <div className="mb-4 md:hidden">
        <SearchBar
          onSelectTrack={onPlayTrack}
          onPlayNext={onPlayNext}
          onAddToQueue={onAddToQueue}
          onRequestAddToPlaylist={onRequestAddToPlaylist}
          onSaveToLibrary={onSaveToLibrary}
          onSearchStateChange={onSearchStateChange}
          token={token}
          inputId="omni-search-mobile"
          initialQuery={query}
          inSearchView
          skipInitialSearch
        />
      </div>

      {!query ? (
        <div className="state-block">
          <span className="state-icon">
            <SearchIcon />
          </span>
          <h1 className="state-title">Search across OmniStream</h1>
          <p className="state-text">
            Find tracks in your library and across Spotify, YouTube, and SoundCloud.
          </p>
          <div className="state-actions hidden md:flex">
            <button type="button" onClick={onFocusSearch} className="btn btn-primary btn-sm">
              Focus search
            </button>
          </div>
        </div>
      ) : (
        <>
          <header className="view-header">
            <div className="min-w-0">
              <p className="view-kicker">Cross-platform search</p>
              <h1 id="search-results-title" className="view-title">
                Results for “{query}”
              </h1>
              <p className="view-sub">
                {loading
                  ? 'Searching local index and live services…'
                  : `${formatCount(local_results.length)} in library · ${formatCount(provider_results.length)} across services`}
              </p>
            </div>
          </header>

          {statusEntries.length > 0 && !loading && (
            <div className="alert alert-info mt-4" role="status">
              {statusEntries.map(([name, info]) => {
                let label = 'unavailable';
                if (info.status === 'disabled') label = 'not configured';
                else if (info.status === 'rate_limited') {
                  label = info.retry_after_seconds
                    ? `rate limited (retry after ${info.retry_after_seconds}s)`
                    : 'rate limited';
                } else if (info.status === 'quota_exceeded') label = 'quota exceeded';
                else if (info.status === 'timeout') label = 'timed out';
                else if (info.status === 'forbidden') {
                  if (info.code === 'ACCOUNT_NOT_ALLOWED') label = 'account not allowed';
                  else if (info.code === 'MISSING_SCOPE') label = 'permission not granted';
                  else if (info.code === 'PROVIDER_NOT_ENABLED') label = 'API not enabled';
                  else label = 'access denied';
                }
                const detail = info.recovery || info.error || '';
                return (
                  <p key={name}>
                    <strong>{name}:</strong> {label}
                    {detail ? ` — ${detail}` : ''}
                  </p>
                );
              })}
            </div>
          )}

          {error && (
            <div role="alert" className="alert alert-error mt-4">
              {error}
            </div>
          )}

          {loading && !error && (
            <>
              <p className="visually-hidden" role="status" aria-live="polite">
                Searching local index and live services…
              </p>
              <div className="search-result-list search-result-skeleton mt-4" aria-hidden="true">
                {[0, 1, 2, 3, 4].map((row) => (
                  <div key={row} className="search-result-skeleton-row">
                    <span className="skeleton search-skeleton-mark" />
                    <span className="search-skeleton-lines">
                      <span className="skeleton skeleton-line" style={{ width: `${44 + row * 7}%` }} />
                      <span className="skeleton skeleton-line" style={{ width: `${28 + row * 5}%` }} />
                    </span>
                    <span className="skeleton search-skeleton-time" />
                  </div>
                ))}
              </div>
            </>
          )}

          {!loading && !error && (
            <>
              <div className="library-toolbar">
                <div className="chip-row" role="tablist" aria-label="Filter results by source">
                  {TABS.map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      role="tab"
                      aria-selected={providerTab === tab.key}
                      className="chip"
                      onClick={() => setProviderTab(tab.key)}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              {visibleItems.length === 0 ? (
                <div className="state-block">
                  <h2 className="state-title">No results in this view</h2>
                  <p className="state-text">Try another source filter or broaden your search query.</p>
                </div>
              ) : (
                <div className="search-result-list">
                  {visibleItems.map((item) => {
                    const isLive = item._kind === 'live';
                    const isLocalUpload =
                      !isLive &&
                      (item.is_local_upload === true ||
                        item.is_local_upload === 1 ||
                        item.source_scope === 'local_upload');
                    const isScraped = isLive && item.metadata_source === 'scrape';
                    const unavailable = isLive && item.playable === false;
                    const duration = isLive
                      ? formatMilliseconds(item.duration_ms)
                      : formatDuration(item.duration_seconds);
                    const key = isLive
                      ? `${item.provider}:${item.external_id}`
                      : `local:${item.master_track_id}`;

                    return (
                      <div key={key} className="search-result-row">
                        <TrackArtwork
                          src={isLive ? item.artwork_url : item.cover_art_url}
                          title={item.title}
                          artists={item.artists}
                          size={42}
                        />

                        <div className="min-w-0">
                          <div className="track-title-line">
                            <button
                              type="button"
                              onClick={() => onPlayTrack(item)}
                              className="track-title-btn"
                            >
                              {item.title}
                            </button>
                            {isScraped && (
                              <span className="badge badge-demo" title="Metadata parsed from public SoundCloud page">
                                Scraped
                              </span>
                            )}
                            {unavailable && <span className="badge badge-demo">Unavailable</span>}
                          </div>
                          <p className="track-sub">
                            {item.artists || (isLocalUpload ? 'Local upload' : 'Unknown artist')}
                            {item.genre_name ? ` · ${item.genre_name}` : ''}
                            {duration !== '0:00' ? ` · ${duration}` : ''}
                          </p>
                        </div>

                        <div className="search-result-provider">
                          {isLive ? (
                            <ProviderMark platform={item.provider} />
                          ) : (
                            <span className={`badge ${isLocalUpload ? 'badge-signal' : 'badge-muted'}`}>
                              {isLocalUpload ? 'Local upload' : 'Library'}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => onPlayTrack(item)}
                            className="icon-btn icon-btn-sm"
                            aria-label={`Play ${item.title}`}
                            title="Play"
                          >
                            <PlayIcon width={13} height={13} />
                          </button>
                          <ContextMenu
                            label={`Actions for ${item.title}`}
                            items={[
                              {
                                id: 'play',
                                label: 'Play now',
                                icon: <PlayIcon width={13} height={13} />,
                                onSelect: () => onPlayTrack(item),
                              },
                              {
                                id: 'play-next',
                                label: 'Play next',
                                icon: <QueueIcon width={14} height={14} />,
                                onSelect: () => onPlayNext(item),
                              },
                              {
                                id: 'add-queue',
                                label: 'Add to queue',
                                icon: <ListPlusIcon width={14} height={14} />,
                                onSelect: () => onAddToQueue(item),
                              },
                              ...(isLive ? [{
                                id: 'save-library',
                                label: 'Save to library',
                                icon: <ListPlusIcon width={14} height={14} />,
                                onSelect: () => onSaveToLibrary?.(item),
                              }] : []),
                              {
                                id: 'add-playlist',
                                label: 'Add to playlist',
                                icon: <ListPlusIcon width={14} height={14} />,
                                onSelect: () => onRequestAddToPlaylist?.(item),
                              },
                            ]}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
