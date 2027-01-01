import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchLikedTracks } from '../api';
import TrackArtwork from './ui/TrackArtwork';
import ContextMenu from './ui/ContextMenu';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import {
  AlertIcon,
  HeartIcon,
  ListPlusIcon,
  PlayIcon,
  QueueIcon,
  RefreshIcon,
  ShuffleIcon,
  SignalBars,
} from './ui/Icons';
import { displayArtists, formatCatalogDuration, formatCount } from '../lib/format';
import { likesStore, useLikesCount } from '../lib/likes';
import { buildStatsKey } from '../lib/listeningOccurrence';

export default function LikedSongsView({
  authToken = '',
  activeTrackId = null,
  onPlayTrack,
  onPlayAll,
  onPlayAllShuffled,
  onPlayNext,
  onAddToQueue,
  onOpenCredits,
  onRequestAddToPlaylist,
  onSelectArtist,
  onRequireAuth,
  onLikeError,
  statsByKey = {},
  onTracksLoaded,
}) {
  const [tracks, setTracks] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(Boolean(authToken));
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const { count: storeCount, loaded: countLoaded } = useLikesCount();
  const requestRef = useRef(null);
  const visibleTracks = tracks.filter((track) => likesStore.getLiked(track));
  const displayCount = countLoaded ? storeCount : visibleTracks.length;

  const loadPage = useCallback(async ({ cursor = '', append = false } = {}) => {
    if (!authToken) {
      setTracks([]);
      setNextCursor(null);
      setLoading(false);
      setError('');
      return;
    }
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    const isCurrent = () => !controller.signal.aborted && likesStore.getSnapshot().token === authToken;
    const snapshot = likesStore.getSnapshot();
    setLoadingMore(append);
    setLoading(!append);
    setError('');
    try {
      const data = await fetchLikedTracks(authToken, { limit: 50, cursor }, controller.signal);
      if (!isCurrent()) return;
      const rows = data?.tracks || [];
      likesStore.hydrateRows(rows.map((t) => ({
        master_track_id: t.master_track_id,
        provider: t.provider,
        external_id: t.external_id,
        liked: true,
      })), snapshot);
      const current = likesStore.getSnapshot();
      if (typeof data?.total_count === 'number' && current.totalCount === snapshot.totalCount &&
          current.pendingByKey.size === 0 && snapshot.pendingByKey.size === 0) {
        likesStore.setTotalCount(data.total_count);
      }
      setTracks((prev) => {
        if (!append) return rows;
        const seen = new Set(prev.map((item) => Number(item.master_track_id)));
        return [...prev, ...rows.filter((item) => !seen.has(Number(item.master_track_id)))];
      });
      setNextCursor(data?.next_cursor || null);
      onTracksLoaded?.(rows);
    } catch (err) {
      if (isCurrent()) setError(err?.message || 'Could not load Liked Songs.');
    } finally {
      if (isCurrent()) {
        setLoadingMore(false);
        setLoading(false);
      }
    }
  }, [authToken, onTracksLoaded]);

  useEffect(() => {
    loadPage({ cursor: '', append: false });
    return () => requestRef.current?.abort();
  }, [loadPage]);

  if (!authToken) {
    return (
      <section className="center-inner" aria-labelledby="liked-songs-title">
        <div className="state-block">
          <span className="state-icon liked-state-icon">
            <HeartIcon width={20} height={20} filled />
          </span>
          <h1 id="liked-songs-title" className="state-title">Liked Songs</h1>
          <p className="state-text">
            Sign in to save your favorite tracks across library, search, and playlists.
          </p>
          <div className="state-actions">
            <button type="button" onClick={onRequireAuth} className="btn btn-primary">
              Sign in
            </button>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby="liked-songs-title" className="center-inner playlist-hero-wash">
      <div className="playlist-split">
        <aside className="playlist-split-aside">
          <div className="liked-cover-art" aria-hidden="true">
            <HeartIcon width={56} height={56} filled />
          </div>
          <p className="view-kicker mt-4">Virtual collection</p>
          <h1 id="liked-songs-title" className="playlist-split-title">
            Liked Songs
          </h1>
          <p className="playlist-split-desc">
            Tracks you hearted across OmniStream. This is a live view, not a separate database playlist.
          </p>
          <p className="text-xs text-muted mt-2 tabular">
            {formatCount(displayCount)} track{displayCount === 1 ? '' : 's'}
          </p>

          <div className="playlist-split-actions">
            <button
              type="button"
              onClick={() => onPlayAll?.(visibleTracks)}
              disabled={loading || visibleTracks.length === 0}
              className="play-all-circle"
            >
              <PlayIcon width={15} height={15} />
              Play all
            </button>
            <div className="flex flex-wrap items-center justify-center gap-2 mt-1">
              <button
                type="button"
                onClick={() => onPlayAllShuffled?.(visibleTracks)}
                disabled={loading || visibleTracks.length === 0}
                className="btn btn-secondary btn-sm"
              >
                <ShuffleIcon width={14} height={14} />
                Shuffle
              </button>
              <button
                type="button"
                onClick={() => loadPage({ cursor: '', append: false })}
                disabled={loading}
                className="icon-btn icon-btn-sm"
                aria-label="Refresh Liked Songs"
                title="Refresh"
              >
                <RefreshIcon width={14} height={14} />
              </button>
            </div>
          </div>
        </aside>

        <div className="playlist-split-main">
          {loading && (
            <div className="state-block" role="status" aria-live="polite">
              <span className="spinner" aria-hidden="true" />
              <p className="state-text">Loading Liked Songs…</p>
            </div>
          )}

          {!loading && error && (
            <div className="state-block" role="alert">
              <span className="state-icon"><AlertIcon /></span>
              <h2 className="state-title">Could not load Liked Songs</h2>
              <p className="state-error-text">{error}</p>
              <button type="button" onClick={() => loadPage({ cursor: '', append: false })} className="btn btn-primary btn-sm">
                Try again
              </button>
            </div>
          )}

          {!loading && !error && visibleTracks.length === 0 && !nextCursor && (
            <div className="state-block">
              <span className="state-icon"><HeartIcon width={18} height={18} /></span>
              <h2 className="state-title">No liked songs yet</h2>
              <p className="state-text">
                Tap the heart icon on any track in your Library, Search, Playlists, or Now Playing dock to keep it here.
              </p>
            </div>
          )}

          {!loading && !error && (visibleTracks.length > 0 || nextCursor) && (
            <>
              <div className="track-table-wrap">
                <ol aria-label="Liked Songs">
                  {visibleTracks.map((track, idx) => {
                    const isActive = track.master_track_id === activeTrackId;
                    const artists = displayArtists(track.artists);
                    const primaryArtist = artists.split(',')[0].trim();
                    const statsKey = buildStatsKey(track);
                    const stats = statsKey ? statsByKey[statsKey] : null;
                    return (
                      <li
                        key={track.master_track_id}
                        className={`track-row playlist-split-row liked-track-row ${isActive ? 'is-active' : ''}`}
                      >
                        <div className="track-index-cell">
                          {isActive ? (
                            <SignalBars />
                          ) : (
                            <span className="track-index" aria-hidden="true">{idx + 1}</span>
                          )}
                          <button
                            type="button"
                            onClick={() => onPlayTrack(track)}
                            className="track-hover-play"
                            aria-label={`Play ${track.title} by ${artists}`}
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
                              >
                                {track.title}
                              </button>
                              {isActive && <span className="badge badge-signal">Playing</span>}
                            </div>
                            <p className="track-sub">
                              {primaryArtist !== 'Unknown artist' && onSelectArtist ? (
                                <button
                                  type="button"
                                  onClick={() => onSelectArtist(primaryArtist)}
                                  className="track-artist-link"
                                >
                                  {artists}
                                </button>
                              ) : (
                                artists
                              )}
                              {track.album_title ? ` · ${track.album_title}` : ''}
                            </p>
                            {stats && (
                              <div className="mt-1">
                                <TrackStatsBadge stats={stats} compact />
                              </div>
                            )}
                          </div>
                        </div>

                        <LikeButton
                          track={track}
                          authToken={authToken}
                          onRequireAuth={onRequireAuth}
                          onError={onLikeError}
                        />

                        <span className="track-time">{formatCatalogDuration(track.duration_seconds, '—')}</span>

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
                              onSelect: () => onPlayNext?.(track),
                            },
                            {
                              id: 'add-queue',
                              label: 'Add to queue',
                              icon: <ListPlusIcon width={14} height={14} />,
                              onSelect: () => onAddToQueue?.(track),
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
                      </li>
                    );
                  })}
                </ol>
              </div>

              {nextCursor && (
                <div className="flex justify-center mt-5">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={loadingMore}
                    onClick={() => loadPage({ cursor: nextCursor, append: true })}
                  >
                    {loadingMore && <span className="spinner" aria-hidden="true" />}
                    {loadingMore ? 'Loading more…' : 'Load more liked songs'}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
