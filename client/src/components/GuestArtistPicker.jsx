import { useEffect, useMemo, useState } from 'react';
import { addUserArtistInterests, fetchArtistSuggestions, fetchArtists } from '../api';
import TrackArtwork from './ui/TrackArtwork';
import ProviderMark from './ui/ProviderMark';
import { formatCatalogDuration } from '../lib/format';

const GUEST_KEY = 'omnistream_guest_artist_choices_v1';
const GUEST_DONE_KEY = 'omnistream_guest_artist_picker_done_v1';

function readGuestChoices() {
  try {
    const parsed = JSON.parse(localStorage.getItem(GUEST_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter((artist) => Number(artist.artist_id) > 0) : [];
  } catch {
    return [];
  }
}

export default function GuestArtistPicker({ auth, onPlayTrack, onCatalogSearch, userArtistInterests = [], token = '' }) {
  const [selected, setSelected] = useState(readGuestChoices);
  const [done, setDone] = useState(() => localStorage.getItem(GUEST_DONE_KEY) === 'true');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [suggestions, setSuggestions] = useState([]);
  const [searching, setSearching] = useState(false);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [error, setError] = useState('');
  const [globalSearchStatus, setGlobalSearchStatus] = useState('idle');
  const [mergeBusy, setMergeBusy] = useState(false);
  const [merged, setMerged] = useState(false);
  const [activeResult, setActiveResult] = useState(0);

  const selectedIds = useMemo(() => selected.map((artist) => Number(artist.artist_id)), [selected]);
  const savedIds = useMemo(() => new Set(userArtistInterests.map((artist) => Number(artist.artist_id))), [userArtistInterests]);
  const guestOnly = selected.filter((artist) => !savedIds.has(Number(artist.artist_id)));

  useEffect(() => {
    if (!query.trim()) {
      setResults([]);
      setActiveResult(0);
      setSearching(false);
      setError('');
      setGlobalSearchStatus('idle');
      return undefined;
    }
    let cancelled = false;
    const controller = new AbortController();
    setResults([]);
    setActiveResult(0);
    setSearching(false);
    setError('');
    setGlobalSearchStatus('searching');
    const timer = window.setTimeout(() => {
      setSearching(true);
      fetchArtists(query.trim(), 15, { signal: controller.signal })
        .then((data) => {
          if (!cancelled) {
            setResults(data.artists || []);
            setGlobalSearchStatus(data.global_search_status || 'available');
          }
        })
        .catch((err) => {
          if (!cancelled && err.name !== 'AbortError') {
            setError(err.message || 'Artist search is unavailable.');
            setGlobalSearchStatus('unavailable');
          }
        })
        .finally(() => { if (!cancelled) setSearching(false); });
    }, 500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);

  useEffect(() => {
    if (!done || selectedIds.length === 0) {
      setSuggestions([]);
      return undefined;
    }
    let cancelled = false;
    setLoadingSuggestions(true);
    fetchArtistSuggestions(selectedIds)
      .then((data) => { if (!cancelled) setSuggestions(data.tracks || []); })
      .catch((err) => { if (!cancelled) setError(err.message || 'Artist suggestions could not be loaded.'); })
      .finally(() => { if (!cancelled) setLoadingSuggestions(false); });
    return () => { cancelled = true; };
  }, [done, selectedIds.join(',')]);

  function toggleArtist(artist) {
    setSelected((previous) => {
      const exists = previous.some((item) => Number(item.artist_id) === Number(artist.artist_id));
      const next = exists
        ? previous.filter((item) => Number(item.artist_id) !== Number(artist.artist_id))
        : previous.length < 5 ? [...previous, artist] : previous;
      try { localStorage.setItem(GUEST_KEY, JSON.stringify(next)); } catch { /* local storage is optional */ }
      return next;
    });
  }

  function continueAsGuest() {
    try {
      localStorage.setItem(GUEST_KEY, JSON.stringify(selected));
      localStorage.setItem(GUEST_DONE_KEY, 'true');
    } catch { /* local storage is optional */ }
    setDone(true);
    setError('');
  }

  function skipPicker() {
    try { localStorage.setItem(GUEST_DONE_KEY, 'true'); } catch { /* local storage is optional */ }
    setDone(true);
    setSelected([]);
  }

  async function mergeGuestChoices() {
    if (!token || !guestOnly.length) return;
    setMergeBusy(true);
    setError('');
    try {
      await addUserArtistInterests(guestOnly.map((artist) => Number(artist.artist_id)), token);
      setMerged(true);
      const next = selected.filter((artist) => savedIds.has(Number(artist.artist_id)));
      setSelected(next);
      try { localStorage.setItem(GUEST_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    } catch (err) {
      setError(err.message || 'Artist choices could not be saved to your account.');
    } finally {
      setMergeBusy(false);
    }
  }

  function handleSearchKeyDown(event) {
    if (event.key === 'ArrowDown' && results.length) {
      event.preventDefault();
      setActiveResult((value) => Math.min(value + 1, results.length - 1));
    } else if (event.key === 'ArrowUp' && results.length) {
      event.preventDefault();
      setActiveResult((value) => Math.max(value - 1, 0));
    } else if (event.key === 'Enter' && results[activeResult]) {
      event.preventDefault();
      toggleArtist(results[activeResult]);
    } else if (event.key === 'Escape') {
      setQuery('');
      setResults([]);
    }
  }

  if (auth?.user) {
    if (!selected.length) return null;
    return (
      <section className="guest-artist-panel mt-4" aria-labelledby="guest-artist-merge-title">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="dialog-kicker">Browser picks</p>
            <h2 id="guest-artist-merge-title" className="result-panel-title">Keep your artist choices?</h2>
            <p className="field-hint">Your picks stay on this browser unless you choose to add them to your account.</p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" disabled={mergeBusy || !guestOnly.length || merged} onClick={mergeGuestChoices}>
            {mergeBusy ? 'Saving…' : merged ? 'Added to account' : `Add ${guestOnly.length} to my account`}
          </button>
        </div>
        {error && <div role="alert" className="alert alert-error mt-3">{error}</div>}
      </section>
    );
  }

  return (
    <section className="guest-artist-panel mt-4" aria-labelledby="guest-artist-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="dialog-kicker">Personalize your first visit</p>
          <h2 id="guest-artist-title" className="result-panel-title">{done ? 'Suggestions from your artists' : 'Which artists do you like?'}</h2>
          <p className="field-hint">Choose up to five. This is saved only in this browser; no account is required.</p>
        </div>
        {!done && <button type="button" className="btn btn-ghost btn-sm" onClick={skipPicker}>Skip</button>}
      </div>

      {!done && (
        <div className="form-stack mt-3">
          <div className="form-row">
            <label htmlFor="guest-artist-search" className="field-label">Search artists</label>
            <input id="guest-artist-search" className="field" type="search" value={query} onChange={(event) => setQuery(event.target.value)} onKeyDown={handleSearchKeyDown} placeholder="Type an artist name" autoComplete="off" aria-controls="guest-artist-results" aria-activedescendant={results[activeResult] ? `guest-artist-option-${results[activeResult].artist_id}` : undefined} />
            <p className="field-hint">Use ↑/↓ to move through results, Enter to select, or tap an artist.</p>
          </div>
          {searching && <p role="status" className="field-hint">Searching artists…</p>}
          {!searching && query.trim().length === 1 && results.length === 0 && (
            <p role="status" className="field-hint">Enter at least two characters to search the global artist database.</p>
          )}
          {!searching && !error && globalSearchStatus === 'unavailable' && (
            <p role="status" className="field-hint">The global artist database is unavailable; showing matching OmniStream artists.</p>
          )}
          {!searching && globalSearchStatus === 'available' && query.trim() && results.length === 0 && !error && (
            <p role="status" className="field-hint">No artists found in the global artist database.</p>
          )}
          {results.length > 0 && (
            <ul id="guest-artist-results" className="result-list" role="listbox" aria-label="Artist search results">
              {results.map((artist, index) => {
                const isSelected = selectedIds.includes(Number(artist.artist_id));
                return <li key={artist.artist_id} role="option" aria-selected={isSelected} id={`guest-artist-option-${artist.artist_id}`}>
                  <button type="button" className={`btn btn-ghost w-full justify-start ${index === activeResult ? 'is-active' : ''}`} onClick={() => toggleArtist(artist)} disabled={!isSelected && selected.length >= 5}>
                    <span className="flex-1 text-left">{artist.name}</span><span className="field-hint">{isSelected ? 'Selected' : 'Add'}</span>
                  </button>
                </li>;
              })}
            </ul>
          )}
          {selected.length > 0 && (
            <div className="chip-row" aria-label="Selected artists">
              {selected.map((artist) => <button key={artist.artist_id} type="button" className="chip" onClick={() => toggleArtist(artist)} aria-label={`Remove ${artist.name}`}>{artist.name} ×</button>)}
            </div>
          )}
          <div className="form-actions">
            <button type="button" className="btn btn-primary" onClick={continueAsGuest} disabled={selected.length === 0}>Continue with {selected.length ? `${selected.length} artist${selected.length === 1 ? '' : 's'}` : 'selected artists'}</button>
          </div>
        </div>
      )}

      {done && (
        <>
          {loadingSuggestions && <p role="status" className="field-hint mt-3">Finding verified playable catalog matches…</p>}
          {!loadingSuggestions && selected.length > 0 && suggestions.length === 0 && (
            <div className="state-block mt-3">
              <h3 className="state-title">No verified playable tracks for these artists yet</h3>
              <p className="state-text">We only show catalog tracks with a source that has been verified as playable. We did not add sample or guessed tracks.</p>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => onCatalogSearch?.(selected.map((artist) => artist.name))}>Search playable artist tracks</button>
            </div>
          )}
          {!loadingSuggestions && suggestions.length > 0 && (
            <ul className="result-list mt-3" aria-label="Verified artist suggestions">
              {suggestions.map((track) => (
                <li key={track.master_track_id} className="items-center gap-2">
                  <TrackArtwork src={track.cover_art_url} title={track.title} artists={track.artists} size={42} />
                  <button type="button" className="track-title-btn min-w-0 flex-1 text-left" onClick={() => onPlayTrack?.(track)}>
                    <span className="block truncate">{track.title}</span>
                    <span className="field-hint block truncate">
                      {track.artists}
                      {track.genre_name ? ` · ${track.genre_name}` : ''}
                      {formatCatalogDuration(track.duration_seconds) ? ` · ${formatCatalogDuration(track.duration_seconds)}` : ''}
                    </span>
                  </button>
                  <span className="flex gap-1" aria-label={`${track.available_sources} verified sources`}>
                    {String(track.verified_platforms || '').split(',').filter(Boolean).map((platform) => <ProviderMark key={platform} platform={platform} showLabel={false} />)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {selected.length === 0 && <p className="field-hint mt-3">You skipped artist selection. Search the catalog whenever you are ready.</p>}
        </>
      )}
      {error && <div role="alert" className="alert alert-error mt-3">{error}</div>}
    </section>
  );
}
