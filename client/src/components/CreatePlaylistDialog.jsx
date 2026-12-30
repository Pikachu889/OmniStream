import { useEffect, useState } from 'react';
import { createPlaylist } from '../api';
import Dialog from './ui/Dialog';
import { CloseIcon, ListPlusIcon } from './ui/Icons';

const MAX_TITLE_LENGTH = 150;

export default function CreatePlaylistDialog({
  open,
  authToken,
  onClose,
  onCreated,
  onRequestSignIn,
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [isPublic, setIsPublic] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    setTitle('');
    setDescription('');
    setIsPublic(true);
    setLoading(false);
    setError('');
  }, [open]);

  async function handleSubmit(event) {
    event.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      setError('Enter a playlist title.');
      return;
    }
    if (cleanTitle.length > MAX_TITLE_LENGTH) {
      setError(`Playlist title must be ${MAX_TITLE_LENGTH} characters or fewer.`);
      return;
    }

    const cleanDescription = description.trim();
    setLoading(true);
    setError('');
    try {
      const data = await createPlaylist(
        {
          title: cleanTitle,
          description: cleanDescription || undefined,
          is_public: isPublic,
        },
        authToken
      );
      if (data?.playlist) {
        onCreated?.(data.playlist);
      }
      onClose?.();
    } catch (err) {
      setError(err.message || 'Could not create playlist.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} labelledBy="create-playlist-title">
      <div className="dialog-head">
        <div>
          <p className="dialog-kicker">Your Library</p>
          <h2 id="create-playlist-title" className="dialog-title">
            New playlist
          </h2>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="icon-btn"
          aria-label="Close new playlist dialog"
        >
          <CloseIcon width={15} height={15} />
        </button>
      </div>

      <div className="dialog-body">
        {!authToken ? (
          <div className="state-block">
            <h3 className="state-title">Sign in to create playlists</h3>
            <p className="state-text">
              Playlists are saved to your account so you can curate tracks across providers.
            </p>
            <div className="state-actions">
              <button
                type="button"
                onClick={onRequestSignIn}
                className="btn btn-primary"
              >
                Sign in
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="form-stack" noValidate>
            <div className="form-row">
              <label htmlFor="create-playlist-name" className="field-label">
                Title
              </label>
              <input
                id="create-playlist-name"
                type="text"
                value={title}
                maxLength={MAX_TITLE_LENGTH}
                onChange={(event) => {
                  setTitle(event.target.value);
                  if (error) setError('');
                }}
                placeholder="Late-night listening"
                className="field"
                required
                aria-invalid={Boolean(error && (!title.trim() || title.trim().length > MAX_TITLE_LENGTH))}
              />
              <p className="field-hint">
                Required · {title.trim().length}/{MAX_TITLE_LENGTH} characters
              </p>
            </div>

            <div className="form-row">
              <label htmlFor="create-playlist-desc" className="field-label">
                Description <span className="font-normal text-muted">(optional)</span>
              </label>
              <textarea
                id="create-playlist-desc"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="Notes about this collection"
                rows={3}
                className="field"
              />
            </div>

            <div className="form-row">
              <span id="create-playlist-visibility-label" className="field-label">
                Visibility
              </span>
              <div
                className="segmented self-start"
                role="group"
                aria-labelledby="create-playlist-visibility-label"
              >
                <button
                  type="button"
                  className="segment"
                  aria-pressed={isPublic}
                  onClick={() => setIsPublic(true)}
                >
                  Public
                </button>
                <button
                  type="button"
                  className="segment"
                  aria-pressed={!isPublic}
                  onClick={() => setIsPublic(false)}
                >
                  Private
                </button>
              </div>
              <p className="field-hint">
                {isPublic
                  ? 'Visible to other listeners. Only you can edit or delete tracks.'
                  : 'Visible only to you.'}
              </p>
            </div>

            {error && (
              <div role="alert" className="alert alert-error">
                {error}
              </div>
            )}

            <div className="form-actions">
              <button type="button" onClick={onClose} className="btn btn-secondary">
                Cancel
              </button>
              <button
                type="submit"
                disabled={loading || !title.trim()}
                className="btn btn-primary"
              >
                {loading ? (
                  <span className="spinner" aria-hidden="true" />
                ) : (
                  <ListPlusIcon width={14} height={14} />
                )}
                {loading ? 'Creating…' : 'Create playlist'}
              </button>
            </div>
          </form>
        )}
      </div>
    </Dialog>
  );
}
