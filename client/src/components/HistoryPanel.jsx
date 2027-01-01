import { useEffect, useState } from 'react';
import { fetchListeningHistory } from '../api';
import Dialog from './ui/Dialog';
import TrackArtwork from './ui/TrackArtwork';
import { CloseIcon } from './ui/Icons';
import { formatCount, formatDuration } from '../lib/format';
import ProviderMark from './ui/ProviderMark';

export default function HistoryPanel({ open, onClose, token, onPlayTrack, onOpenProfileSection }) {
  const [history, setHistory] = useState([]);
  const [stats, setStats] = useState({ total_plays: 0, total_minutes: 0, top_genre: null });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !token) return undefined;
    let cancelled = false;
    setLoading(true);
    setError('');
    fetchListeningHistory(token)
      .then((data) => {
        if (cancelled) return;
        setHistory(data.tracks || []);
        setStats(data.stats || { total_plays: 0, total_minutes: 0, top_genre: null });
      })
      .catch((err) => { if (!cancelled) setError(err.message || 'Listening history could not be loaded.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, token]);

  return (
    <Dialog open={open} onClose={onClose} labelledBy="history-dialog-title" wide>
      <div className="dialog-head">
        <div>
          <p className="dialog-kicker">OmniStream activity</p>
          <h2 id="history-dialog-title" className="dialog-title">Recently played</h2>
        </div>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close recently played dialog">
          <CloseIcon />
        </button>
      </div>
      <div className="dialog-body">
        <p className="field-hint">This list shows OmniStream app plays. Listen stats includes imported plays and identifies which sources report listening duration.</p>
        <div className="listening-actions mt-2">
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onOpenProfileSection('stats')}>Listen stats</button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => onOpenProfileSection('import-json')}>Import JSON</button>
        </div>
        <div className="telemetry-strip mt-3">
          <div className="telemetry-item"><dd className="telemetry-value">{formatCount(stats.total_plays)}</dd><dt className="telemetry-label">Plays</dt></div>
          <div className="telemetry-item"><dd className="telemetry-value">{formatCount(stats.total_minutes)}</dd><dt className="telemetry-label">Minutes</dt></div>
          <div className="telemetry-item"><dd className="telemetry-value">{stats.top_genre || '—'}</dd><dt className="telemetry-label">Top genre</dt></div>
        </div>
        {loading && <p className="field-hint mt-3">Loading activity…</p>}
        {error && <div role="alert" className="alert alert-error mt-3">{error}</div>}
        {!loading && !error && history.length === 0 && <p className="field-hint mt-4">Your OmniStream plays will appear here after you listen to tracks from your library.</p>}
        <ol className="result-list mt-3">
          {history.map((item) => {
            const title = item.title || item.track_title || 'Unknown track';
            const artists = item.artists || item.track_artists || 'Unknown artist';
            const artwork = item.cover_art_url || item.artwork_url;
            const playable = item.master_track_id != null || (item.source_used && item.external_id);
            const playbackTrack = item.master_track_id != null
              ? item
              : {
                  _kind: 'live',
                  provider: item.source_used,
                  external_id: item.external_id,
                  title,
                  artists,
                  artwork_url: artwork,
                  playable: true,
                };
            return (
              <li key={item.history_id} className="items-center gap-2">
                <TrackArtwork src={artwork} title={title} artists={artists} size={38} />
                <button
                  type="button"
                  className="track-title-btn min-w-0 flex-1 text-left"
                  disabled={!playable}
                  onClick={() => playable && onPlayTrack(playbackTrack)}
                >
                  <span className="block truncate">{title}</span>
                  <span className="field-hint block truncate">
                    {artists} · {new Date(item.played_at).toLocaleString()} · {item.duration_listened_seconds == null ? 'Time not reported' : `${formatDuration(item.duration_listened_seconds)} listened`}
                  </span>
                </button>
                <ProviderMark platform={item.source_used} showLabel={false} />
              </li>
            );
          })}
        </ol>
      </div>
    </Dialog>
  );
}
