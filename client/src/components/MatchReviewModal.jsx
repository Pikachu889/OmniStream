import { useEffect, useState } from 'react';
import { fetchMatchReviewQueue, resolveMatchReview } from '../api';
import Dialog from './ui/Dialog';
import ProviderMark from './ui/ProviderMark';
import { CloseIcon } from './ui/Icons';
import { formatCatalogMilliseconds } from '../lib/format';

export default function MatchReviewModal({ open, onClose, token, onResolved }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [workingId, setWorkingId] = useState(null);
  const [error, setError] = useState('');

  async function loadItems() {
    if (!token) return;
    setLoading(true);
    setError('');
    try {
      const data = await fetchMatchReviewQueue(token);
      setItems(data.items || []);
    } catch (err) {
      setError(err.message || 'Review items could not be loaded.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { if (open) loadItems(); }, [open, token]);

  async function resolve(item, action) {
    setWorkingId(item.review_id);
    setError('');
    try {
      const data = await resolveMatchReview(item.review_id, action, token);
      setItems((previous) => previous.filter((entry) => entry.review_id !== item.review_id));
      onResolved?.(data);
    } catch (err) {
      setError(err.message || 'The review could not be resolved.');
    } finally {
      setWorkingId(null);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} labelledBy="match-review-title" wide>
      <div className="dialog-head">
        <div><p className="dialog-kicker">Catalog quality</p><h2 id="match-review-title" className="dialog-title">Review possible matches</h2></div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close match review dialog">
          <CloseIcon />
        </button>
      </div>
      <div className="dialog-body">
        <p className="field-hint">Ambiguous provider tracks are held for your decision instead of being silently merged.</p>
        {loading && <p className="field-hint mt-3">Loading review queue…</p>}
        {error && <div role="alert" className="alert alert-error mt-3">{error}</div>}
        {!loading && !error && !items.length && <p className="field-hint mt-4">No tracks need review.</p>}
        <ul className="result-list mt-3">
          {items.map((item) => (
            <li key={item.review_id} className="flex-col items-stretch gap-2">
              <div className="flex items-center gap-2">
                <ProviderMark platform={item.provider} showLabel={false} />
                <div className="min-w-0 flex-1">
                  <strong className="block truncate">{item.title}</strong>
                  <span className="field-hint block truncate">
                    {item.artists || 'Unknown artist'}
                    {formatCatalogMilliseconds(item.duration_ms) ? ` · ${formatCatalogMilliseconds(item.duration_ms)}` : ''}
                  </span>
                </div>
                <span className="badge badge-muted">{Number(item.match_score).toFixed(0)}% match</span>
              </div>
              <p className="field-hint">Possible match: <strong>{item.candidate_title}</strong></p>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="btn btn-primary btn-sm" disabled={workingId === item.review_id} onClick={() => resolve(item, 'merge')}>Merge</button>
                <button type="button" className="btn btn-secondary btn-sm" disabled={workingId === item.review_id} onClick={() => resolve(item, 'separate')}>Keep separate</button>
                <button type="button" className="btn btn-ghost btn-sm" disabled={workingId === item.review_id} onClick={() => resolve(item, 'dismiss')}>Dismiss</button>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </Dialog>
  );
}
