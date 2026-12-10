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
    <div ref={containerRef} className="relative w-full max-w-md">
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
        placeholder="Omni-Search (Trie + Fuzzy)..."
        aria-autocomplete="list"
        aria-expanded={open}
        className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-slate-100 placeholder-slate-400 focus:border-emerald-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
      />

      {open && (
        <div
          role="listbox"
          className="absolute z-30 mt-1.5 w-full overflow-hidden rounded-lg border border-slate-700 bg-slate-900 shadow-xl"
        >
          {loading && (
            <div className="px-3.5 py-2.5 text-xs text-slate-400">Searching Trie...</div>
          )}
          {!loading && error && (
            <div className="px-3.5 py-2.5 text-xs text-rose-400">{error}</div>
          )}
          {!loading && !error && suggestions.length === 0 && (
            <div className="px-3.5 py-2.5 text-xs text-slate-400">No matching tracks found.</div>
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
                className={`flex w-full items-center justify-between px-3.5 py-2 text-left text-sm transition ${
                  idx === activeIdx ? 'bg-slate-800 text-emerald-400' : 'hover:bg-slate-800/70'
                }`}
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-slate-100">{item.title}</div>
                  <div className="truncate text-xs text-slate-400">
                    {item.artists || 'Unknown Artist'}
                    {item.genre_name ? ` · ${item.genre_name}` : ''}
                  </div>
                </div>
                <span className="ml-2 shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] font-medium text-slate-300">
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
