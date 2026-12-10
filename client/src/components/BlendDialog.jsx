import { useState } from 'react';
import { createBlendPlaylist } from '../api';

export default function BlendDialog({
  open,
  onClose,
  currentUserId,
  users,
  authToken,
  onCreated,
}) {
  const friends = users.filter((u) => u.user_id !== currentUserId);
  const [otherUserId, setOtherUserId] = useState(friends[0]?.user_id || '');
  const [title, setTitle] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [created, setCreated] = useState(null);

  if (!open) return null;

  async function handleSubmit(e) {
    e.preventDefault();
    const targetId = Number(otherUserId || friends[0]?.user_id);
    if (!targetId) {
      setError('Select a friend to blend with.');
      return;
    }

    setLoading(true);
    setError('');
    setCreated(null);
    try {
      const res = await createBlendPlaylist([currentUserId, targetId], title, authToken);
      setCreated(res);
      onCreated?.(res);
    } catch (err) {
      setError(err.message || 'Failed to generate Blend');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="blend-dialog-title"
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/70 p-4"
    >
      <div className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <h2 id="blend-dialog-title" className="text-base font-semibold text-slate-100">
            Create Algorithmic Blend
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-xs text-slate-400 hover:text-slate-200"
          >
            Close
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3">
          <div>
            <label htmlFor="blend-friend" className="block text-xs font-medium text-slate-300">
              Select Friend
            </label>
            <select
              id="blend-friend"
              value={otherUserId || friends[0]?.user_id || ''}
              onChange={(e) => setOtherUserId(e.target.value)}
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
            >
              {friends.map((u) => (
                <option key={u.user_id} value={u.user_id}>
                  {u.username} ({u.role})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="blend-title" className="block text-xs font-medium text-slate-300">
              Custom Blend Title (optional)
            </label>
            <input
              id="blend-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g., Late Night Blend"
              className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
            />
          </div>

          {error && (
            <div className="rounded-md border border-rose-800 bg-rose-950/40 p-2.5 text-xs text-rose-300">
              {error}
            </div>
          )}

          {created && (
            <div className="rounded-md border border-emerald-700/60 bg-emerald-950/30 p-3 text-xs">
              <div className="font-semibold text-emerald-300">
                Created: {created.title} ({created.tracks?.length || 0} tracks)
              </div>
              <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto text-slate-300">
                {(created.tracks || []).map((t) => (
                  <li key={t.master_track_id}>
                    {t.order_index}. {t.title}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-700"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={loading || friends.length === 0}
              className="rounded-md bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {loading ? 'Generating...' : 'Generate Blend'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
