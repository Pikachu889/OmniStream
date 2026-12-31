import { formatCount } from '../../lib/format';
import { providerLabel } from './ProviderMark';

function formatDecimalCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const str = String(value).trim();
  if (!/^\d+$/.test(str)) return str;
  if (str.length <= 15) {
    return formatCount(Number(str));
  }
  return str.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export default function TrackStatsBadge({ stats, compact = false }) {
  if (!stats) return null;
  const hasLocal = typeof stats.local_listens === 'number' && stats.local_listens >= 0;
  const reported = Array.isArray(stats.reported_counts) ? stats.reported_counts : [];
  if (!hasLocal && reported.length === 0) return null;

  return (
    <div
      className={`track-stats-group ${compact ? 'is-compact' : ''}`.trim()}
      aria-label="Listening statistics by source"
    >
      {hasLocal && (
        <span className="stat-chip stat-chip-local" title="Qualified listens recorded in OmniStream">
          <span className="stat-chip-source">OmniStream</span>
          <span className="stat-chip-value tabular">{formatCount(stats.local_listens)}</span>
          <span className="stat-chip-unit">{stats.local_listens === 1 ? 'listen' : 'listens'}</span>
        </span>
      )}
      {reported.map((entry) => {
        const formatted = formatDecimalCount(entry?.value);
        if (formatted === null) return null;
        const providerName = providerLabel(entry.provider) || entry.provider;
        const kindLabel = entry.kind === 'views' ? 'views' : 'plays';
        const asOf = entry.as_of ? ` (as of ${new Date(entry.as_of).toLocaleDateString()})` : '';
        const tooltipPrefix = entry.provider === 'Spotify' ? 'Reported' : 'Official';
        return (
          <span
            key={`${entry.provider}:${entry.external_id || ''}:${entry.kind}`}
            className="stat-chip stat-chip-reported"
            title={`${tooltipPrefix} ${providerName} ${kindLabel}${asOf}`}
          >
            <span className="stat-chip-source">{providerName}</span>
            <span className="stat-chip-value tabular">{formatted}</span>
            <span className="stat-chip-unit">{kindLabel}</span>
          </span>
        );
      })}
    </div>
  );
}
