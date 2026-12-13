import { useState } from 'react';
import { fetchPlaylistDetail, fetchSmartShuffle } from '../api';
import {
  AlertIcon,
  BlendIcon,
  ChevronIcon,
  CloseIcon,
  PlayIcon,
  RefreshIcon,
  SparkIcon,
  SyncIcon,
} from './ui/Icons';
import {
  displayArtists,
  formatCount,
  formatDuration,
  formatLongDuration,
  playlistTypeLabel,
} from '../lib/format';

function PlaylistSkeleton() {
  return (
    <div aria-hidden="true">
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="skeleton-row" style={{ gridTemplateColumns: '1.6rem minmax(0, 1fr)' }}>
          <span className="skeleton skeleton-line w-4" />
          <span className="skeleton skeleton-line" style={{ width: `${48 + ((row * 13) % 34)}%` }} />
        </div>
      ))}
    </div>
  );
}

export default function PlaylistView({
  playlists,
  loading,
  error,
  currentUserId,
  authToken,
  onPlayTrack,
  onRetry,
  onCreateBlend,
  onImport,
}) {
  const [selected, setSelected] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [isShuffled, setIsShuffled] = useState(false);

  async function handleSelectPlaylist(playlistId) {
    setDetailLoading(true);
    setDetailError('');
    setIsShuffled(false);
    setSelected(null);
    try {
      const detail = await fetchPlaylistDetail(playlistId, authToken);
      setSelected(detail);
    } catch (err) {
      setDetailError(err.message);
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleSmartShuffle() {
    if (!selected) return;
    setDetailLoading(true);
    setDetailError('');
    try {
      const data = await fetchSmartShuffle(selected.playlist_id, currentUserId, authToken);
      setSelected((prev) => {
        if (!prev) return prev;
        const known = new Map((prev.tracks || []).map((track) => [track.master_track_id, track]));
        const nextTracks = (data.tracks || []).map((track) => ({
          ...(known.get(track.master_track_id) || {}),
          ...track,
        }));
        return { ...prev, tracks: nextTracks };
      });
      setIsShuffled(true);
    } catch (err) {
      setDetailError(err.message);
    } finally {
      setDetailLoading(false);
    }
  }

  function closeDetail() {
    setSelected(null);
    setDetailError('');
    setIsShuffled(false);
  }

  return (
    <section
      id="playlists"
      aria-labelledby="playlists-title"
      className="panel workspace-section"
    >
      <header className="panel-head">
        <div className="min-w-0">
          <p className="panel-kicker">Saved and shared</p>
          <h2 id="playlists-title" className="panel-title">
            Playlists
            <span className="panel-count">{loading ? '—' : formatCount(playlists.length)}</span>
          </h2>
        </div>
        <div className="panel-actions">
          <button type="button" onClick={onCreateBlend} className="btn btn-secondary btn-sm">
            <BlendIcon width={14} height={14} />
            Blend
          </button>
          <button type="button" onClick={onImport} className="btn btn-ghost btn-sm">
            <SyncIcon width={14} height={14} />
            Import
          </button>
          <button
            type="button"
            onClick={onRetry}
            disabled={loading}
            className="icon-btn"
            aria-label="Refresh playlists"
            title="Refresh playlists"
          >
            <RefreshIcon />
          </button>
        </div>
      </header>

      {loading && (
        <>
          <p className="visually-hidden" role="status" aria-live="polite">
            Loading playlists…
          </p>
          <PlaylistSkeleton />
        </>
      )}

      {!loading && error && (
        <div className="state-block" role="alert">
          <span className="state-icon">
            <AlertIcon />
          </span>
          <h3 className="state-title">Playlists are out of reach</h3>
          <p className="state-text">
            OmniStream could not load saved or shared playlists. The library is
            still available while this reconnects.
          </p>
          <p className="state-error-text">{error}</p>
          <div className="state-actions">
            <button type="button" onClick={onRetry} className="btn btn-primary">
              Try again
            </button>
          </div>
        </div>
      )}

      {!loading && !error && playlists.length === 0 && (
        <div className="state-block">
          <span className="state-icon">
            <SparkIcon />
          </span>
          <h3 className="state-title">No playlists saved yet</h3>
          <p className="state-text">
            Make a blend with another listener or bring a playlist over from a
            connected service.
          </p>
          <div className="state-actions">
            <button type="button" onClick={onCreateBlend} className="btn btn-primary">
              <BlendIcon width={15} height={15} />
              Make a blend
            </button>
            <button type="button" onClick={onImport} className="btn btn-secondary">
              Import a playlist
            </button>
          </div>
        </div>
      )}

      {!loading && !error && playlists.length > 0 && (
        <div className="playlist-list">
          {playlists.map((pl, index) => {
            const isSelected = selected?.playlist_id === pl.playlist_id;
            return (
              <div key={pl.playlist_id} className="playlist-item">
                <button
                  type="button"
                  onClick={() => (isSelected ? closeDetail() : handleSelectPlaylist(pl.playlist_id))}
                  className="playlist-row"
                  aria-current={isSelected ? 'true' : undefined}
                  aria-expanded={isSelected}
                  aria-controls={isSelected ? 'playlist-detail' : undefined}
                >
                  <span className="playlist-index" aria-hidden="true">
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <span className="min-w-0">
                    <span className="playlist-name block">{pl.title}</span>
                    <span className="playlist-meta block">
                      {playlistTypeLabel(pl)} · {formatCount(pl.track_count)} track
                      {Number(pl.track_count) === 1 ? '' : 's'} ·{' '}
                      {formatLongDuration(pl.total_duration_seconds)}
                      {pl.owner_username && pl.owner_id !== currentUserId
                        ? ` · ${pl.owner_username}`
                        : ''}
                    </span>
                  </span>
                  <ChevronIcon className="playlist-chevron" />
                </button>

                {isSelected && (
                  <div id="playlist-detail" className="playlist-detail">
                    <div className="playlist-detail-head">
                      <div className="min-w-0">
                        <h3 className="playlist-detail-title">{selected.title}</h3>
                        <p className="playlist-detail-meta">
                          {playlistTypeLabel(selected)}
                          {selected.owner_username ? ` · ${selected.owner_username}` : ''}
                          {' · '}
                          {isShuffled ? 'A fresh order for this listen' : 'Playlist order'}
                        </p>
                        {selected.description && (
                          <p className="playlist-detail-meta">{selected.description}</p>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={handleSmartShuffle}
                          disabled={detailLoading}
                          className="btn btn-secondary btn-sm"
                        >
                          <SparkIcon width={13} height={13} />
                          {isShuffled ? 'Reshuffle' : 'Smart shuffle'}
                        </button>
                        <button
                          type="button"
                          onClick={closeDetail}
                          className="icon-btn"
                          aria-label="Close playlist details"
                        >
                          <CloseIcon width={15} height={15} />
                        </button>
                      </div>
                    </div>

                    {detailLoading && (
                      <div className="stage-loading" role="status" aria-live="polite">
                        <span className="spinner" aria-hidden="true" />
                        Loading playlist tracks…
                      </div>
                    )}

                    {!detailLoading && detailError && (
                      <div role="alert" className="alert alert-error mt-3">
                        {detailError}
                      </div>
                    )}

                    {!detailLoading && !detailError && (selected.tracks || []).length === 0 && (
                      <p className="state-text mt-3 text-left">
                        This playlist doesn&apos;t have any tracks in it yet.
                      </p>
                    )}

                    {!detailLoading && !detailError && (selected.tracks || []).length > 0 && (
                      <ol className="playlist-tracks" aria-label={`Tracks in ${selected.title}`}>
                        {(selected.tracks || []).map((track, trackIndex) => (
                          <li
                            key={`${track.master_track_id}-${track.order_index ?? trackIndex}`}
                            className="playlist-track"
                          >
                            <span className="playlist-track-index" aria-hidden="true">
                              {String(trackIndex + 1).padStart(2, '0')}
                            </span>
                            <span className="min-w-0">
                              <span className="playlist-track-title block">{track.title}</span>
                              <span className="playlist-track-sub block">
                                {displayArtists(track.artists)}
                                {track.genre_name ? ` · ${track.genre_name}` : ''}
                              </span>
                            </span>
                            <span className="playlist-track-time">
                              {formatDuration(track.duration_seconds)}
                            </span>
                            <button
                              type="button"
                              onClick={() => onPlayTrack(track)}
                              className="playlist-track-play"
                              aria-label={`Play ${track.title}`}
                              title="Play"
                            >
                              <PlayIcon width={11} height={11} />
                            </button>
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
