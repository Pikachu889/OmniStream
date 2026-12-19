import { Fragment, useEffect, useRef, useState } from 'react';
import { searchCatalog } from '../api';
import {
  CloseIcon,
  LibraryIcon,
  ListPlusIcon,
  PlayIcon,
  QueueIcon,
  SearchIcon,
} from './ui/Icons';
import ProviderMark from './ui/ProviderMark';
import { formatDuration, formatMilliseconds } from '../lib/format';
import { apiErrorText } from '../lib/providerMessages';

function LocalMark() {
  return (
    <span className="provider provider-local">
      <span className="provider-tile" aria-hidden="true">
        OS
      </span>
      <span className="visually-hidden">In your library</span>
    </span>
  );
}

export default function SearchBar({
  onSelectTrack,
  onPlayNext,
  onAddToQueue,
  onRequestAddToPlaylist,
  onSaveToLibrary,
  onSearchStateChange,
  onOpenFullSearch,
  onBrowseLibrary,
  isLibraryActive = false,
  token = '',
  inputId = 'omni-search',
  initialQuery = '',
  inSearchView = false,
  skipInitialSearch = false,
}) {
  const [query, setQuery] = useState(initialQuery);
  const [suggestions, setSuggestions] = useState([]);
  const [providerStatus, setProviderStatus] = useState({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const containerRef = useRef(null);
  const inputRef = useRef(null);
  const skipInitialSearchQueryRef = useRef(skipInitialSearch ? initialQuery.trim() : null);
  const stateCbRef = useRef(onSearchStateChange);
  stateCbRef.current = onSearchStateChange;

  useEffect(() => {
    const trimmed = query.trim();
    if (skipInitialSearchQueryRef.current !== null) {
      if (trimmed === skipInitialSearchQueryRef.current) return undefined;
      skipInitialSearchQueryRef.current = null;
    }
    if (!trimmed) {
      setSuggestions([]);
      setProviderStatus({});
      setError('');
      setLoading(false);
      setOpen(false);
      stateCbRef.current?.({
        query: '',
        local_results: [],
        provider_results: [],
        provider_status: {},
        loading: false,
        error: '',
      });
      return undefined;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      setError('');
      setOpen(true);
      stateCbRef.current?.({
        query: trimmed,
        local_results: [],
        provider_results: [],
        provider_status: {},
        loading: true,
        error: '',
      });
      try {
        const data = await searchCatalog(trimmed, controller.signal, token);
        const local = (data.local_results || []).map((item) => ({
          ...item,
          _kind: 'local',
        }));
        const live = (data.provider_results || []).map((item) => ({
          ...item,
          _kind: 'live',
          artists: Array.isArray(item.artists) ? item.artists.join(', ') : item.artists,
        }));
        const status = data.provider_status || {};
        setSuggestions([...local, ...live].slice(0, 10));
        setProviderStatus(status);
        setActiveIdx(-1);
        stateCbRef.current?.({
          query: trimmed,
          local_results: local,
          provider_results: live,
          provider_status: status,
          loading: false,
          error: '',
        });
      } catch (err) {
        if (err.name !== 'AbortError') {
          const message = apiErrorText(err, 'Search is unavailable right now.');
          setError(message);
          setSuggestions([]);
          setProviderStatus({});
          setOpen(true);
          stateCbRef.current?.({
            query: trimmed,
            local_results: [],
            provider_results: [],
            provider_status: {},
            loading: false,
            error: message,
          });
        }
      } finally {
        setLoading(false);
      }
    }, 400);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, token]);

  useEffect(() => {
    function handleOutside(e) {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, []);

  function selectItem(item) {
    onSelectTrack(item);
    setOpen(false);
    setActiveIdx(-1);
  }

  function runSuggestionAction(action, item) {
    action?.(item);
    setOpen(false);
    setActiveIdx(-1);
  }

  function openFullView() {
    if (!query.trim()) return;
    setOpen(false);
    setActiveIdx(-1);
    onOpenFullSearch?.();
  }

  function handleKeyDown(e) {
    if (e.key === 'Escape') {
      setOpen(false);
      setActiveIdx(-1);
      return;
    }
    if (e.key === 'Enter' && activeIdx < 0 && query.trim()) {
      e.preventDefault();
      if (!inSearchView) openFullView();
      return;
    }
    if (!open || suggestions.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((prev) => (prev + 1) % suggestions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIdx(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIdx(suggestions.length - 1);
    } else if (e.key === 'Enter' && activeIdx >= 0) {
      e.preventDefault();
      selectItem(suggestions[activeIdx]);
    }
  }

  function clearSearch() {
    setQuery('');
    setSuggestions([]);
    setProviderStatus({});
    setError('');
    setActiveIdx(-1);
    setOpen(false);
    inputRef.current?.focus();
  }

  const issues = Object.entries(providerStatus).filter(
    ([, status]) => status && status.status !== 'ok'
  );
  const hardIssues = issues.filter(([, status]) => status.status === 'rate_limited' || status.status === 'error');
  const note = hardIssues.length
    ? 'Some live services did not respond. Showing what is available.'
    : issues.length > 0
      ? 'Some live services are not configured; library results still work.'
      : 'Library results open in this room. Live results play on the provider.';

  const resultsId = `${inputId}-results`;
  const optionId = (index) => `${inputId}-option-${index}`;

  return (
    <div ref={containerRef} className="search-root">
      <label htmlFor={inputId} className="visually-hidden">
        Search tracks, artists and services
      </label>
      <div className="search-field">
        <SearchIcon className="search-icon" width={17} height={17} />
        <input
          ref={inputRef}
          id={inputId}
          type="search"
          role="combobox"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!e.target.value.trim()) setOpen(false);
          }}
          onFocus={() => suggestions.length > 0 && setOpen(true)}
          onKeyDown={handleKeyDown}
          placeholder="What do you want to play?"
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-controls={resultsId}
          aria-expanded={open}
          aria-activedescendant={open && activeIdx >= 0 ? optionId(activeIdx) : undefined}
          autoComplete="off"
          enterKeyHint="search"
          className="search-input"
        />
        {loading && <span className="spinner text-signal" aria-hidden="true" />}
        {!query && !loading && (
          <kbd className="search-kbd" aria-hidden="true">/</kbd>
        )}
        {query && (
          <button type="button" onClick={clearSearch} className="search-clear" aria-label="Clear search">
            <CloseIcon width={14} height={14} />
          </button>
        )}
        {onBrowseLibrary && (
          <>
            <span className="search-browse-divider" aria-hidden="true" />
            <button
              type="button"
              onClick={onBrowseLibrary}
              className="icon-btn icon-btn-sm"
              aria-pressed={isLibraryActive}
              aria-label="Browse track library"
              title="Browse library"
            >
              <LibraryIcon width={16} height={16} />
            </button>
          </>
        )}
      </div>

      {open && (
        <div id={resultsId} role="listbox" className="search-results">
          {loading && (
            <>
              <div role="status" aria-live="polite" className="visually-hidden">
                Searching catalogs…
              </div>
              <div className="search-skeleton" aria-hidden="true">
                {[0, 1, 2].map((row) => (
                  <div key={row} className="search-skeleton-row">
                    <span className="skeleton search-skeleton-mark" />
                    <span className="search-skeleton-lines">
                      <span className="skeleton skeleton-line" style={{ width: `${58 + row * 9}%` }} />
                      <span className="skeleton skeleton-line" style={{ width: `${34 + row * 7}%` }} />
                    </span>
                    <span className="skeleton search-skeleton-time" />
                  </div>
                ))}
              </div>
            </>
          )}

          {!loading && error && (
            <div role="alert" className="search-status alert-error">
              {error}
            </div>
          )}

          {!loading && !error && suggestions.length === 0 && (
            <div role="status" className="search-status">
              No results for “{query.trim()}”.
            </div>
          )}

          {!loading &&
            !error &&
            suggestions.map((item, idx) => {
              const isLive = item._kind === 'live';
              const isLocalUpload =
                !isLive &&
                (item.is_local_upload === true ||
                  item.is_local_upload === 1 ||
                  item.source_scope === 'local_upload');
              const isScraped = isLive && item.metadata_source === 'scrape';
              const previous = suggestions[idx - 1];
              const groupKey = isLive ? 'live' : isLocalUpload ? 'uploads' : 'library';
              const previousGroupKey = previous
                ? previous._kind === 'live'
                  ? 'live'
                  : previous.is_local_upload === true ||
                      previous.is_local_upload === 1 ||
                      previous.source_scope === 'local_upload'
                    ? 'uploads'
                    : 'library'
                : null;
              const showGroup = groupKey !== previousGroupKey;
              const duration = isLive
                ? formatMilliseconds(item.duration_ms)
                : formatDuration(item.duration_seconds);
              const unavailable = isLive && item.playable === false;

              return (
                <Fragment key={isLive ? `${item.provider}:${item.external_id}` : `local:${item.master_track_id}`}>
                  {showGroup && (
                    <div className="result-group" role="presentation" aria-hidden="true">
                      {groupKey === 'uploads'
                        ? 'Your uploads'
                        : groupKey === 'live'
                          ? 'Across services'
                          : 'In your library'}
                    </div>
                  )}
                  <div className="result-option-wrap" role="presentation" onMouseEnter={() => setActiveIdx(idx)}>
                    <button
                      id={optionId(idx)}
                      type="button"
                      role="option"
                      aria-selected={idx === activeIdx}
                      onClick={() => selectItem(item)}
                      className="result-row"
                    >
                      {isLive ? (
                        <ProviderMark platform={item.provider} showLabel={false} />
                      ) : (
                        <LocalMark />
                      )}
                      <span className="min-w-0">
                        <span className="result-title block">{item.title}</span>
                        <span className="result-sub block">
                          {item.artists || (isLocalUpload ? 'Local upload' : 'Unknown artist')}
                          {item.genre_name ? ` · ${item.genre_name}` : ''}
                          {unavailable ? ' · Unavailable' : ''}
                        </span>
                      </span>
                      <span className="flex flex-col items-end gap-1">
                        <span className="result-meta tabular">{duration !== '0:00' ? duration : ''}</span>
                        <span className="flex items-center gap-1">
                          {isScraped && (
                            <span className="badge badge-demo" title="Metadata parsed from public SoundCloud page">
                              Scraped
                            </span>
                          )}
                          <span className={`badge ${unavailable ? 'badge-demo' : isLocalUpload ? 'badge-signal' : 'badge-muted'}`}>
                            {unavailable
                              ? 'Unavailable'
                              : isLive
                                ? item.provider
                                : isLocalUpload
                                  ? 'Local upload'
                                  : 'Library'}
                          </span>
                        </span>
                      </span>
                    </button>
                    <div className="result-hover-tile" role="group" aria-label={`Actions for ${item.title}`}>
                      <button
                        type="button"
                        onClick={() => runSuggestionAction(onSelectTrack, item)}
                        className="icon-btn icon-btn-sm result-action-btn"
                        aria-label={`Play ${item.title} now`}
                        title="Play now"
                      >
                        <PlayIcon width={13} height={13} />
                      </button>
                      <button
                        type="button"
                        onClick={() => runSuggestionAction(onPlayNext, item)}
                        className="icon-btn icon-btn-sm result-action-btn"
                        aria-label={`Play ${item.title} next`}
                        title="Play next"
                      >
                        <QueueIcon width={14} height={14} />
                      </button>
                      <button
                        type="button"
                        onClick={() => runSuggestionAction(onAddToQueue, item)}
                        className="icon-btn icon-btn-sm result-action-btn"
                        aria-label={`Add ${item.title} to queue`}
                        title="Add to queue"
                      >
                        <ListPlusIcon width={14} height={14} />
                      </button>
                      {isLive && <button
                        type="button"
                        onClick={() => runSuggestionAction(onSaveToLibrary, item)}
                        className="icon-btn icon-btn-sm result-action-btn"
                        aria-label={`Save ${item.title} to library`}
                        title="Save to library"
                      >
                        <LibraryIcon width={14} height={14} />
                      </button>}
                      <button
                        type="button"
                        onClick={() => runSuggestionAction(onRequestAddToPlaylist, item)}
                        className="icon-btn icon-btn-sm result-action-btn"
                        aria-label={`Add ${item.title} to a playlist`}
                        title="Add to playlist"
                      >
                        <ListPlusIcon width={14} height={14} />
                      </button>
                    </div>
                  </div>
                </Fragment>
              );
            })}

          {!loading && !error && (
            <div className="result-footer">
              <span>{note}</span>
              {suggestions.length > 0 && (
                <button
                  type="button"
                  onClick={openFullView}
                  className="btn btn-ghost btn-sm"
                >
                  Show all results
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
