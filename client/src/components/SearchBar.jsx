import { Fragment, useEffect, useRef, useState } from 'react';
import { fetchSearchSuggestions } from '../api';
import {
  AlbumIcon,
  ArtistIcon,
  CloseIcon,
  LibraryIcon,
  ListPlusIcon,
  PlayIcon,
  PlusIcon,
  QueueIcon,
  SearchIcon,
} from './ui/Icons';
import ProviderMark from './ui/ProviderMark';
import { formatCatalogDuration, formatCatalogMilliseconds } from '../lib/format';
import { apiErrorText } from '../lib/providerMessages';

const RECENTS_PREFIX = 'omnistream.search.recents.v1:';
const MAX_RECENTS = 8;

function getRecentsKey(userId) {
  const scope = userId != null && String(userId).trim() !== '' ? String(userId).trim() : 'guest';
  return `${RECENTS_PREFIX}${scope}`;
}

function loadRecents(userId) {
  try {
    const raw = localStorage.getItem(getRecentsKey(userId));
    const parsed = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item) => typeof item === 'string' && item.trim())
      .map((item) => item.trim().slice(0, 120))
      .slice(0, MAX_RECENTS);
  } catch {
    return [];
  }
}

function saveRecent(userId, query) {
  const clean = String(query || '').trim().slice(0, 120);
  if (!clean) return loadRecents(userId);
  const existing = loadRecents(userId);
  const next = [clean, ...existing.filter((item) => item.toLowerCase() !== clean.toLowerCase())].slice(0, MAX_RECENTS);
  try {
    localStorage.setItem(getRecentsKey(userId), JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  return next;
}

function clearRecents(userId) {
  try {
    localStorage.removeItem(getRecentsKey(userId));
  } catch {
    // Ignore storage errors
  }
  return [];
}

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
  onOpenCredits,
  onRequestAddToPlaylist,
  onSaveToLibrary,
  onSubmitSearch,
  onOpenFullSearch,
  onBrowseLibrary,
  isLibraryActive = false,
  token = '',
  userId = null,
  inputId = 'omni-search',
  initialQuery = '',
  inSearchView = false,
  skipInitialSearch = false,
}) {
  const [query, setQuery] = useState(initialQuery);
  const [suggestions, setSuggestions] = useState([]);
  const [didYouMean, setDidYouMean] = useState(null);
  const [recents, setRecents] = useState(() => loadRecents(userId));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [hoverIdx, setHoverIdx] = useState(-1);
  const isComposingRef = useRef(false);

  const containerRef = useRef(null);
  const inputRef = useRef(null);
  const suggestGenRef = useRef(0);
  const suggestAbortRef = useRef(null);
  const skipInitialQueryRef = useRef(skipInitialSearch ? initialQuery.trim() : null);

  // Sync query when committed initialQuery changes on search view mount/update
  useEffect(() => {
    if (inSearchView && initialQuery && initialQuery !== query) {
      skipInitialQueryRef.current = initialQuery.trim();
      setQuery(initialQuery);
    }
  }, [inSearchView, initialQuery]);

  // Reload per-account recents and cancel in-flight suggestions when account changes
  useEffect(() => {
    suggestGenRef.current += 1;
    suggestAbortRef.current?.abort();
    suggestAbortRef.current = null;
    setSuggestions([]);
    setDidYouMean(null);
    setError('');
    setLoading(false);
    setActiveIdx(-1);
    setHoverIdx(-1);
    setRecents(loadRecents(userId));
  }, [userId, token]);

  useEffect(() => {
    const trimmed = query.trim();
    if (skipInitialQueryRef.current !== null) {
      if (trimmed === skipInitialQueryRef.current) return undefined;
      skipInitialQueryRef.current = null;
    }

    suggestAbortRef.current?.abort();
    suggestAbortRef.current = null;

    if (!trimmed) {
      suggestGenRef.current += 1;
      setSuggestions([]);
      setDidYouMean(null);
      setError('');
      setLoading(false);
      setActiveIdx(-1);
      setHoverIdx(-1);
      return undefined;
    }

    const gen = suggestGenRef.current + 1;
    suggestGenRef.current = gen;
    const controller = new AbortController();
    suggestAbortRef.current = controller;

    const timer = setTimeout(async () => {
      if (gen !== suggestGenRef.current || controller.signal.aborted) return;
      setLoading(true);
      setError('');
      setOpen(true);
      try {
        const data = await fetchSearchSuggestions(trimmed, 8, controller.signal, token);
        if (controller.signal.aborted || gen !== suggestGenRef.current) return;
        const rows = (data?.suggestions || []).map((item) => {
          if (item.kind === 'track' && item.track) {
            return {
              ...item,
              track: {
                ...item.track,
                _kind: item.track._kind || (item.track.master_track_id != null ? 'local' : 'live'),
              },
            };
          }
          return item;
        });
        setSuggestions(rows);
        setDidYouMean(data?.did_you_mean || null);
        setActiveIdx(-1);
        setHoverIdx(-1);
      } catch (err) {
        if (err?.name !== 'AbortError' && !controller.signal.aborted && gen === suggestGenRef.current) {
          setError(apiErrorText(err, 'Suggestions unavailable. Press Enter to search.'));
          setSuggestions([]);
          setDidYouMean(null);
          setOpen(true);
        }
      } finally {
        if (gen === suggestGenRef.current) {
          setLoading(false);
        }
        if (suggestAbortRef.current === controller) {
          suggestAbortRef.current = null;
        }
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      controller.abort();
      if (suggestAbortRef.current === controller) {
        suggestAbortRef.current = null;
      }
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

  function commitSearch(rawQuery) {
    const trimmed = String(rawQuery || '').trim();
    if (!trimmed) return;
    setRecents(saveRecent(userId, trimmed));
    setOpen(false);
    setActiveIdx(-1);
    setHoverIdx(-1);
    if (trimmed !== query) {
      skipInitialQueryRef.current = trimmed;
      setQuery(trimmed);
    }
    if (onSubmitSearch) {
      onSubmitSearch(trimmed);
    } else {
      onOpenFullSearch?.();
    }
  }

  function selectSuggestion(item) {
    if (item.kind === 'track' && item.track) {
      setRecents(saveRecent(userId, item.title || query));
      onSelectTrack(item.track);
      setOpen(false);
      setActiveIdx(-1);
      return;
    }
    commitSearch(item.query || item.title);
  }

  function runTrackAction(action, track) {
    if (!track) return;
    action?.(track);
    setOpen(false);
    setActiveIdx(-1);
  }

  const trimmedQuery = query.trim();
  const showRecents = !trimmedQuery && recents.length > 0;
  const navItems = showRecents
    ? recents.map((text) => ({ kind: 'recent', title: text, query: text }))
    : suggestions;

  function handleKeyDown(e) {
    if (isComposingRef.current || e.nativeEvent?.isComposing || e.keyCode === 229) {
      return;
    }
    if (e.key === 'Escape') {
      setOpen(false);
      setActiveIdx(-1);
      setHoverIdx(-1);
      return;
    }
    if (e.key === 'Enter') {
      if (activeIdx >= 0 && open && navItems[activeIdx]) {
        e.preventDefault();
        const chosen = navItems[activeIdx];
        if (chosen.kind === 'recent') commitSearch(chosen.query);
        else selectSuggestion(chosen);
      } else if (trimmedQuery) {
        // Full Enter always submits full catalog search (include_entities=1), even if pointer hovered a suggestion.
        e.preventDefault();
        commitSearch(trimmedQuery);
      }
      return;
    }
    if (!open || navItems.length === 0) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIdx((prev) => (prev + 1) % navItems.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIdx((prev) => (prev <= 0 ? navItems.length - 1 : prev - 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveIdx(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveIdx(navItems.length - 1);
    }
  }

  function clearSearch() {
    suggestGenRef.current += 1;
    suggestAbortRef.current?.abort();
    suggestAbortRef.current = null;
    setQuery('');
    setSuggestions([]);
    setDidYouMean(null);
    setError('');
    setLoading(false);
    setActiveIdx(-1);
    setOpen(recents.length > 0);
    inputRef.current?.focus();
  }

  const resultsId = `${inputId}-results`;
  const optionId = (index) => `${inputId}-option-${index}`;
  const isExpanded = focused || open || Boolean(trimmedQuery);

  return (
    <div
      ref={containerRef}
      className={`search-root${focused ? ' is-focused' : ''}${isExpanded ? ' is-expanded' : ''}${inSearchView ? ' is-in-search-view' : ''}`}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!containerRef.current?.contains(e.relatedTarget)) {
          setFocused(false);
        }
      }}
    >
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
            setActiveIdx(-1);
            setHoverIdx(-1);
            setOpen(true);
          }}
          onFocus={() => {
            if (trimmedQuery || recents.length > 0) {
              setActiveIdx(-1);
              setOpen(true);
            }
          }}
          onCompositionStart={() => { isComposingRef.current = true; }}
          onCompositionEnd={() => { isComposingRef.current = false; }}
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

      {open && (showRecents || trimmedQuery) && (
        <div id={resultsId} role="listbox" className="search-results">
          {showRecents && (
            <>
              <div className="result-group result-group-actions" role="presentation">
                <span>Recent searches</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setRecents(clearRecents(userId))}
                >
                  Clear
                </button>
              </div>
              {recents.map((item, idx) => (
                <button
                  key={item}
                  id={optionId(idx)}
                  type="button"
                  role="option"
                  aria-selected={idx === activeIdx}
                  onMouseEnter={() => setHoverIdx(idx)}
                  onMouseLeave={() => setHoverIdx((prev) => (prev === idx ? -1 : prev))}
                  onClick={() => commitSearch(item)}
                  className={`result-row ${idx === hoverIdx ? 'is-hovered' : ''}`.trim()}
                >
                  <SearchIcon width={15} height={15} className="text-muted" />
                  <span className="min-w-0">
                    <span className="result-title block">{item}</span>
                  </span>
                  <span className="result-meta">Search</span>
                </button>
              ))}
            </>
          )}

          {!showRecents && loading && (
            <>
              <div role="status" aria-live="polite" className="visually-hidden">
                Finding local suggestions…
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

          {!showRecents && !loading && error && (
            <div role="alert" className="search-status alert-error">
              {error}
            </div>
          )}

          {!showRecents && !loading && didYouMean && (
            <div className="search-did-you-mean">
              <span>Did you mean </span>
              <button
                type="button"
                className="search-dym-btn"
                onClick={() => commitSearch(didYouMean)}
              >
                {didYouMean}
              </button>
              <span>?</span>
            </div>
          )}

          {!showRecents && !loading && !error && suggestions.length === 0 && (
            <div role="status" className="search-status">
              No local matches for “{trimmedQuery}”. Press Enter to search across providers.
            </div>
          )}

          {!showRecents && !loading && !error && suggestions.map((item, idx) => {
            const isTrack = item.kind === 'track' && item.track;
            const track = item.track;
            const isLive = isTrack && track._kind === 'live';
            const isLocalUpload =
              isTrack &&
              !isLive &&
              (track.is_local_upload === true ||
                track.is_local_upload === 1 ||
                track.source_scope === 'local_upload');
            const previous = suggestions[idx - 1];
            const showGroup = !previous || previous.kind !== item.kind;
            const groupLabel = item.kind === 'track'
              ? 'Tracks in your catalog'
              : item.kind === 'artist'
                ? 'Artists'
                : 'Albums';
            const duration = isTrack
              ? (isLive
                  ? formatCatalogMilliseconds(track.duration_ms)
                  : formatCatalogDuration(track.duration_seconds))
              : '';

            return (
              <Fragment key={`${item.kind}:${item.query || item.title}:${track?.master_track_id || idx}`}>
                {showGroup && (
                  <div className="result-group" role="presentation" aria-hidden="true">
                    {groupLabel}
                  </div>
                )}
                <div
                  className={`result-option-wrap ${idx === hoverIdx ? 'is-hovered' : ''}`.trim()}
                  role="presentation"
                  onMouseEnter={() => setHoverIdx(idx)}
                  onMouseLeave={() => setHoverIdx((prev) => (prev === idx ? -1 : prev))}
                >
                  <button
                    id={optionId(idx)}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIdx}
                    onClick={() => selectSuggestion(item)}
                    className="result-row"
                  >
                    {isTrack ? (
                      isLive ? (
                        <ProviderMark platform={track.provider} showLabel={false} />
                      ) : (
                        <LocalMark />
                      )
                    ) : item.kind === 'artist' ? (
                      <span className="provider-tile" aria-hidden="true"><ArtistIcon width={14} height={14} /></span>
                    ) : (
                      <span className="provider-tile" aria-hidden="true"><AlbumIcon width={14} height={14} /></span>
                    )}
                    <span className="min-w-0">
                      <span className="result-title block">{item.title}</span>
                      <span className="result-sub block">
                        {isTrack
                          ? `${track.artists || (isLocalUpload ? 'Local upload' : 'Unknown artist')}${track.genre_name ? ` · ${track.genre_name}` : ''}`
                          : item.kind === 'artist'
                            ? 'Search artist across services'
                            : 'Search album across services'}
                      </span>
                    </span>
                    <span className="flex flex-col items-end gap-1">
                      {duration && duration !== '0:00' && (
                        <span className="result-meta tabular">{duration}</span>
                      )}
                      <span className={`badge ${isLocalUpload ? 'badge-signal' : 'badge-muted'}`}>
                        {isTrack ? (isLocalUpload ? 'Upload' : 'Library') : item.kind === 'artist' ? 'Artist' : 'Album'}
                      </span>
                    </span>
                  </button>

                  {isTrack && (
                    <div className="result-hover-tile" role="group" aria-label={`Actions for ${track.title}`}>
                      <button
                        type="button"
                        onClick={() => runTrackAction(onSelectTrack, track)}
                        className="icon-btn icon-btn-sm result-action-btn"
                        aria-label={`Play ${track.title} now`}
                        title="Play now"
                      >
                        <PlayIcon width={13} height={13} />
                      </button>
                      <button
                        type="button"
                        onClick={() => runTrackAction(onPlayNext, track)}
                        className="icon-btn icon-btn-sm result-action-btn"
                        aria-label={`Play ${track.title} next`}
                        title="Play next"
                      >
                        <QueueIcon width={14} height={14} />
                      </button>
                      <button
                        type="button"
                        onClick={() => runTrackAction(onAddToQueue, track)}
                        className="icon-btn icon-btn-sm result-action-btn"
                        aria-label={`Add ${track.title} to queue`}
                        title="Add to queue"
                      >
                        <PlusIcon width={14} height={14} />
                      </button>
                      {isLive && (
                        <button
                          type="button"
                          onClick={() => runTrackAction(onSaveToLibrary, track)}
                          className="icon-btn icon-btn-sm result-action-btn"
                          aria-label={`Save ${track.title} to library`}
                          title="Save to library"
                        >
                          <LibraryIcon width={14} height={14} />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => runTrackAction(onRequestAddToPlaylist, track)}
                        className="icon-btn icon-btn-sm result-action-btn"
                        aria-label={`Add ${track.title} to a playlist`}
                        title="Add to playlist"
                      >
                        <ListPlusIcon width={14} height={14} />
                      </button>
                      {onOpenCredits && (
                        <button
                          type="button"
                          onClick={() => runTrackAction(onOpenCredits, track)}
                          className="icon-btn icon-btn-sm result-action-btn"
                          aria-label={`Song credits for ${track.title}`}
                          title="Song credits"
                        >
                          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <circle cx="12" cy="12" r="9" />
                            <path d="M12 11v5M12 8h.01" />
                          </svg>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </Fragment>
            );
          })}

          {!showRecents && trimmedQuery && (
            <div className="result-footer">
              <span>Local suggestions · press Enter for Spotify, YouTube &amp; SoundCloud</span>
              <button
                type="button"
                onClick={() => commitSearch(trimmedQuery)}
                className="btn btn-primary btn-sm"
              >
                Show all results
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
