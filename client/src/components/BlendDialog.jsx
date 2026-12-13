import { useState } from 'react';
import { createBlendPlaylist } from '../api';
import Dialog from './ui/Dialog';
import { BlendIcon, CheckIcon, CloseIcon } from './ui/Icons';

export default function BlendDialog({
  open,
  onClose,
  currentUserId,
  users,
  authToken,
  onCreated,
  onRequestSignIn,
}) {
  const friends = users.filter((user) => String(user.user_id) !== String(currentUserId));
  const [otherUserId, setOtherUserId] = useState(friends[0]?.user_id || '');
  const [title, setTitle] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState(null);

  const signedIn = Boolean(currentUserId);

  async function handleSubmit(event) {
    event.preventDefault();
    const userId = Number(currentUserId);
    const targetId = Number(otherUserId || friends[0]?.user_id);
    if (
      !Number.isSafeInteger(userId) ||
      userId <= 0 ||
      !Number.isSafeInteger(targetId) ||
      targetId <= 0 ||
      targetId === userId
    ) {
      setError('Choose another listener to blend with.');
      return;
    }

    setLoading(true);
    setError('');
    setCreated(null);
    try {
      const res = await createBlendPlaylist([userId, targetId], title, authToken);
      setCreated(res);
      onCreated?.(res);
    } catch (err) {
      setError(err.message || 'The blend could not be created.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} labelledBy="blend-dialog-title">
      <div className="dialog-head">
        <div>
          <p className="dialog-kicker">Two libraries, one mix</p>
          <h2 id="blend-dialog-title" className="dialog-title">
            Make a blend
          </h2>
        </div>
        <button type="button" onClick={onClose} className="icon-btn" aria-label="Close blend dialog">
          <CloseIcon width={15} height={15} />
        </button>
      </div>

      <div className="dialog-grid">
        <aside className="dialog-aside">
          <span className="state-icon">
            <BlendIcon />
          </span>
          <h3 className="dialog-aside-title mt-3">A shared signal.</h3>
          <p className="dialog-aside-text">
            A blend gathers tracks from two listeners into one playlist. The mix
            is built from what is already in both libraries, so neither person
            needs to share an account.
          </p>
          <ul className="dialog-list">
            <li>
              <CheckIcon />
              Up to fifteen tracks
            </li>
            <li>
              <CheckIcon />
              Saved to your playlists
            </li>
            <li>
              <CheckIcon />
              Plays in the same listening room
            </li>
          </ul>
        </aside>

        <div className="dialog-body">
          {!signedIn ? (
            <div className="state-block">
              <span className="state-icon">
                <BlendIcon />
              </span>
              <h3 className="state-title">Sign in to blend</h3>
              <p className="state-text">
                Blends are saved to your account. Sign in and choose another
                listener to make one.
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
          ) : friends.length === 0 ? (
            <div className="state-block">
              <span className="state-icon">
                <BlendIcon />
              </span>
              <h3 className="state-title">No other listeners yet</h3>
              <p className="state-text">
                A blend needs another account in the room. Once someone else has
                joined, they will appear here.
              </p>
              <div className="state-actions">
                <button type="button" onClick={onClose} className="btn btn-secondary">
                  Close
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="form-stack">
              <div className="form-row">
                <label htmlFor="blend-friend" className="field-label">
                  Blend with
                </label>
                <select
                  id="blend-friend"
                  value={otherUserId || friends[0]?.user_id || ''}
                  onChange={(event) => setOtherUserId(event.target.value)}
                  className="field"
                >
                  {friends.map((user) => (
                    <option key={user.user_id} value={user.user_id}>
                      {user.username}
                    </option>
                  ))}
                </select>
              </div>

              <div className="form-row">
                <label htmlFor="blend-title" className="field-label">
                  Blend title <span className="font-normal text-muted">(optional)</span>
                </label>
                <input
                  id="blend-title"
                  type="text"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  placeholder="Late-night blend"
                  className="field"
                />
              </div>

              {error && (
                <div role="alert" className="alert alert-error">
                  {error}
                </div>
              )}

              {created && (
                <div role="status" className="result-panel">
                  <p className="result-panel-title">
                    <span>{created.title || 'Blend created'}</span>
                    <span className="badge badge-ok">
                      {created.tracks?.length || 0} track
                      {created.tracks?.length === 1 ? '' : 's'}
                    </span>
                  </p>
                  <ul className="result-list">
                    {(created.tracks || []).map((track) => (
                      <li key={`${track.master_track_id}-${track.order_index}`}>
                        <span>{track.title}</span>
                        <span aria-hidden="true">{String(track.order_index).padStart(2, '0')}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="form-actions">
                <button type="button" onClick={onClose} className="btn btn-secondary">
                  Close
                </button>
                <button
                  type="submit"
                  disabled={loading || friends.length === 0}
                  className="btn btn-primary"
                >
                  {loading && <span className="spinner" aria-hidden="true" />}
                  {loading ? 'Making the blend…' : created ? 'Make another blend' : 'Make blend'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </Dialog>
  );
}
