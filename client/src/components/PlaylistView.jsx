import { useState } from 'react';
import { fetchPlaylistDetail, fetchSmartShuffle } from '../api';

function formatDuration(seconds) {
  const mins = Math.floor((seconds || 0) / 60);
  const secs = String((seconds || 0) % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

export default function PlaylistView({
  playlists,
  loading,
  error,
  currentUserId,
  authToken,
  onPlayTrack,
}) {
  const [selected, setSelected] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [isShuffled, setIsShuffled] = useState(false);

  async function handleSelectPlaylist(playlistId) {
    setDetailLoading(true);
    setDetailError('');
    setIsShuffled(false);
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
      setSelected((prev) => ({ ...prev, tracks: data.tracks || [] }));
      setIsShuffled(true);
    } catch (err) {
      setDetailError(err.message);
    } finally {
      setDetailLoading(false);
    }
  }

  return (
    <aside aria-label="Playlists" className="space-y-4">
      <div className="surface rounded-lg">
        <div className="border-b border-border-subtle/60 px-4 py-3">
          <h2 className="text-sm font-medium text-primary">
            Playlists
          </h2>
        </div>

        {loading && <div className="p-4 text-xs text-muted">Loading playlists...</div>}
        {error && <div className="p-4 text-xs text-rose-400">{error}</div>}
        {!loading && !error && playlists.length === 0 && (
          <div className="p-4 text-xs text-muted">No playlists yet.</div>
        )}

        <div className="divide-y divide-border-subtle/40">
          {playlists.map((pl) => (
            <button
              key={pl.playlist_id}
              type="button"
              onClick={() => handleSelectPlaylist(pl.playlist_id)}
              className={`flex w-full items-center justify-between px-4 py-3 text-left transition-colors duration-150 ${
                selected?.playlist_id === pl.playlist_id
                  ? 'bg-charcoal-raised/80'
                  : 'hover:bg-charcoal-raised/40'
              }`}
            >
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-primary">{pl.title}</div>
                <div className="text-xs text-muted">
                  {pl.playlist_type} · {pl.track_count} tracks · {formatDuration(pl.total_duration_seconds)}
                </div>
              </div>
              <span className="ml-2 text-xs text-emerald-400">Open</span>
            </button>
          ))}
        </div>
      </div>

      {selected && (
        <div className="surface rounded-lg p-4">
          <div className="flex items-start justify-between gap-2 sm:items-center">
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-primary">{selected.title}</h3>
              <p className="text-xs text-muted">
                {isShuffled ? 'Ordered by SmartShuffleHeap (Min-Heap)' : 'Playlist order'}
              </p>
            </div>
            <button
              type="button"
              onClick={handleSmartShuffle}
              disabled={detailLoading}
              className="btn-secondary min-h-8 shrink-0 px-2.5 py-1 text-xs disabled:opacity-50"
            >
              Smart Shuffle
            </button>
          </div>

          {detailLoading && <p className="mt-3 text-xs text-muted">Loading tracks...</p>}
          {detailError && <p className="mt-3 text-xs text-rose-400">{detailError}</p>}

          {!detailLoading && !detailError && (
            <ul className="mt-3 space-y-2">
              {(selected.tracks || []).map((t) => (
                <li
                  key={t.master_track_id}
                  className="flex items-center justify-between rounded-lg surface-hover px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-primary">{t.title}</div>
                    {t.shuffle_weight !== undefined && (
                      <div className="text-[11px] text-muted">
                        Heap weight: {t.shuffle_weight}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => onPlayTrack(t)}
                    className="ml-2 shrink-0 text-emerald-400 hover:text-emerald-300 focus-ring px-2 py-1"
                  >
                    Play
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </aside>
  );
}
