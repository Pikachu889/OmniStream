import { useEffect, useState } from 'react';
import Dialog from './ui/Dialog';
import { CloseIcon, ListPlusIcon, PlusIcon } from './ui/Icons';

export default function AddToPlaylistDialog({
  open,
  track,
  playlists = [],
  onClose,
  onAddTrack,
  onCreatePlaylist,
}) {
  const [playlistId, setPlaylistId] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setPlaylistId(playlists[0] ? String(playlists[0].playlist_id) : '');
    setLoading(false);
    setError('');
  }, [open, track]);

  async function handleSubmit(event) {
    event.preventDefault();
    if (!playlistId) return;
    setLoading(true);
    setError('');
    try {
      await onAddTrack?.(track, playlistId);
      onClose?.();
    } catch (err) {
      setError(err.message || 'Could not add this track to the playlist.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} labelledBy="add-to-playlist-title">
      <div className="dialog-head">
        <div>
          <p className="dialog-kicker">Library</p>
          <h2 id="add-to-playlist-title" className="dialog-title">Add to playlist</h2>
          <p className="dialog-aside-text mt-1">{track?.title || 'Selected track'}</p>
        </div>
        <button type="button" onClick={onClose} className="icon-btn" aria-label="Close dialog">
          <CloseIcon width={15} height={15} />
        </button>
      </div>

      <form onSubmit={handleSubmit} className="dialog-body form-stack">
        {playlists.length === 0 ? (
          <div className="form-stack">
            <p className="state-text">You don&apos;t have any playlists you can edit yet.</p>
            {onCreatePlaylist && (
              <div>
                <button
                  type="button"
                  onClick={() => {
                    onClose?.();
                    onCreatePlaylist();
                  }}
                  className="btn btn-secondary btn-sm"
                >
                  <PlusIcon width={14} height={14} />
                  New playlist
                </button>
              </div>
            )}
          </div>
        ) : (
          <div className="form-row">
            <label htmlFor="add-track-playlist" className="field-label">Choose a playlist</label>
            <select
              id="add-track-playlist"
              value={playlistId}
              onChange={(event) => setPlaylistId(event.target.value)}
              className="field"
              required
            >
              {playlists.map((playlist) => (
                <option key={playlist.playlist_id} value={playlist.playlist_id}>
                  {playlist.title}
                </option>
              ))}
            </select>
            {onCreatePlaylist && (
              <button
                type="button"
                onClick={() => {
                  onClose?.();
                  onCreatePlaylist();
                }}
                className="btn btn-ghost btn-sm self-start mt-1"
              >
                <PlusIcon width={13} height={13} />
                Or create a new playlist
              </button>
            )}
          </div>
        )}
        {error && <div role="alert" className="alert alert-error">{error}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="btn btn-secondary btn-sm">Cancel</button>
          <button
            type="submit"
            disabled={!playlistId || loading}
            className="btn btn-primary btn-sm"
          >
            <ListPlusIcon width={14} height={14} />
            {loading ? 'Adding…' : 'Add track'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
