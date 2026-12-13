import { Fragment, useEffect, useRef, useState } from 'react';
import { searchCatalog } from '../api';
import { CloseIcon, SearchIcon } from './ui/Icons';
import ProviderMark from './ui/ProviderMark';
import { formatDuration, formatMilliseconds } from '../lib/format';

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

export default function SearchBar({ onSelectTrack }) {
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState([]);
  const [providerStatus, setProviderStatus] = useState({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const containerRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setSuggestions([]);
      setProviderStatus({});
      setError('');
      setLoading(false);
      setOpen(false);
      return undefined;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      setError('');
      setOpen(true);
      try {
        const data = await searchCatalog(trimmed, controller.signal);
        const local = (data.local_results || []).map((item) => ({
          ...item,
          _kind: 'local',
        }));
        const live = (data.provider_results || []).map((item) => ({
          ...item,
          _kind: 'live',
          artists: Array.isArray(item.artists) ? item.artists.join(', ') : item.artists,
        }));
        setSuggestions([...local, ...live].slice(0, 10));
        setProviderStatus(data.provider_status || {});
        setActiveIdx(-1);
      } catch (err) {
        if (err.name !== 'AbortError') {
          setError(err.message || 'Search is unavailable right now.');
          setSuggestions([]);
          setProviderStatus({});
          setOpen(true);
        }
      } finally {
        setLoading(false);
      }
    }, 400);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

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

  function handleKeyDown(e) {
    if (e.key === 'Escape') {
      setOpen(false);
      setActiveIdx(-1);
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

  return (
    <div ref={containerRef} className="search-root">
      <label htmlFor="omni-search" className="visually-hidden">
        Search tracks, artists and services
      </label>
      <div className="search-field">
        <SearchIcon className="search-icon" width={17} height={17} />
        <input
          ref={inputRef}
          id="omni-search"
          type="search"
          role="combobox"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!e.target.value.trim()) setOpen(false);
          }}
          onFocus={() => suggestions.length > 0 && setOpen(true)}
          onKeyDown={handleKeyDown}
          placeholder="Search the atlas — titles, artists, services"
          aria-autocomplete="list"
          aria-haspopup="listbox"
          aria-controls="omni-search-results"
          aria-expanded={open}
          aria-activedescendant={open && activeIdx >= 0 ? `omni-search-option-${activeIdx}` : undefined}
          autoComplete="off"
          className="search-input"
        />
        {loading && <span className="spinner text-signal" aria-hidden="true" />}
        {query && (
          <button type="button" onClick={clearSearch} className="search-clear" aria-label="Clear search">
            <CloseIcon width={14} height={14} />
          </button>
        )}
      </div>

      {open && (
        <div id="omni-search-results" role="listbox" className="search-results">
          {loading && (
            <div role="status" aria-live="polite" className="search-status">
              Searching the room and its services…
            </div>
          )}

          {!loading && error && (
            <div role="alert" className="search-status alert-error">
              {error}
            </div>
          )}

          {!loading && !error && suggestions.length === 0 && (
            <div role="status" className="search-status">
              No signal found for “{query.trim()}”.
            </div>
          )}

          {!loading &&
            !error &&
            suggestions.map((item, idx) => {
              const isLive = item._kind === 'live';
              const previous = suggestions[idx - 1];
              const showLocalGroup = idx === 0 && !isLive;
              const showLiveGroup = isLive && (!previous || previous._kind !== 'live');
              const duration = isLive
                ? formatMilliseconds(item.duration_ms)
                : formatDuration(item.duration_seconds);
              const unavailable = isLive && item.playable === false;

              return (
                <Fragment key={isLive ? `${item.provider}:${item.external_id}` : `local:${item.master_track_id}`}>
                  {showLocalGroup && (
                    <div className="result-group" role="presentation" aria-hidden="true">
                      In your library
                    </div>
                  )}
                  {showLiveGroup && (
                    <div className="result-group" role="presentation" aria-hidden="true">
                      Across services
                    </div>
                  )}
                  <button
                    id={`omni-search-option-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIdx}
                    onClick={() => selectItem(item)}
                    onMouseEnter={() => setActiveIdx(idx)}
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
                        {item.artists || 'Unknown artist'}
                        {item.genre_name ? ` · ${item.genre_name}` : ''}
                        {unavailable ? ' · Unavailable' : ''}
                      </span>
                    </span>
                    <span className="flex flex-col items-end gap-1">
                      <span className="result-meta tabular">{duration !== '0:00' ? duration : ''}</span>
                      <span className={`badge ${unavailable ? 'badge-demo' : 'badge-muted'}`}>
                        {unavailable ? 'Unavailable' : isLive ? item.provider : 'Library'}
                      </span>
                    </span>
                  </button>
                </Fragment>
              );
            })}

          {!loading && !error && <p className="result-note">{note}</p>}
        </div>
      )}
    </div>
  );
}
