import { useEffect, useRef, useState } from 'react';
import { searchCatalog } from '../api';

export default function SearchBar({ onSelectTrack }) {
  const [query, setQuery] = useState('');
  const [suggestions, setSuggestions] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const containerRef = useRef(null);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setSuggestions([]);
      setError('');
      setOpen(false);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      setError('');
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
        setOpen(true);
        setActiveIdx(-1);
      } catch (err) {
        if (err.name !== 'AbortError') {
          setError(err.message || 'Search failed');
          setSuggestions([]);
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

  function handleKeyDown(e) {
    if (!open || suggestions.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((prev) => (prev + 1) % suggestions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
    } else if (e.key === 'Enter' && activeIdx >= 0) {
      e.preventDefault();
      onSelectTrack(suggestions[activeIdx]);
      setOpen(false);
    } else if (e.key === 'Escape') {
      setOpen(false);
    }
  }

  return (
    <div ref={containerRef} className="relative order-2 w-full lg:order-none lg:max-w-md lg:flex-1">
      <label htmlFor="omni-search" className="sr-only">
        Search tracks or artists
      </label>
      <input
        id="omni-search"
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onFocus={() => suggestions.length > 0 && setOpen(true)}
        onKeyDown={handleKeyDown}
        placeholder="Search tracks or artists"
        aria-autocomplete="list"
        aria-expanded={open}
        className="input-base w-full rounded-md border border-border-subtle bg-ink-lighter px-3.5 py-2 text-sm text-warm-white placeholder-cool-gray focus:border-signal-cyan focus:ring-1 focus:ring-signal-cyan focus-visible:ring-offset-ink focus-visible:ring-signal-cyan transition-all duration-150"
      />

      {open && (
        <div
          role="listbox"
          className="dropdown-base fixed left-3 right-3 mt-2 w-auto rounded-lg border border-border-subtle shadow-2xl sm:absolute sm:left-auto sm:right-auto sm:w-full sm:mt-1.5"
        >
          {loading && (
            <div role="status" aria-live="polite" className="px-3.5 py-3 text-xs text-muted">Searching tracks...</div>
          )}
          {!loading && error && (
            <div className="px-3.5 py-2.5 text-xs text-rose-400">{error}</div>
          )}
          {!loading && !error && suggestions.length === 0 && (
            <div className="px-3.5 py-2.5 text-xs text-muted">No matching tracks found.</div>
          )}
          {!loading &&
            !error &&
            suggestions.map((item, idx) => (
              <button
                key={item._kind === 'live' ? `${item.provider}:${item.external_id}` : `local:${item.master_track_id}`}
                type="button"
                role="option"
                aria-selected={idx === activeIdx}
                onClick={() => {
                  onSelectTrack(item);
                  setOpen(false);
                }}
                className={`dropdown-item ${idx === activeIdx ? 'dropdown-item-active' : ''}`}
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-primary">{item.title}</div>
                  <div className="truncate text-xs text-muted">
                    {item.artists || 'Unknown Artist'}
                    {item.genre_name ? ` · ${item.genre_name}` : ''}
                  </div>
                </div>
                <span className="ml-2 shrink-0 badge badge-source">
                  {item._kind === 'live' ? item.provider : 'Local'}
                  {item.metadata_source === 'scrape' ? ' ·scraped' : ''}
                </span>
              </button>
            ))}
        </div>
      )}
    </div>
  );
}
