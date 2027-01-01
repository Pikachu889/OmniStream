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

function formatAsOfTooltip(asOf) {
  if (!asOf) return '';
  const date = new Date(asOf);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString();
}

function findStatusEntry(reportedStatusList, entry) {
  if (!Array.isArray(reportedStatusList) || !entry) return null;
  return reportedStatusList.find(
    (s) => s && s.provider === entry.provider && String(s.external_id || '') === String(entry.external_id || '')
  ) || null;
}

const STATUS_DISPLAY = {
  cached: { label: 'cached', className: 'is-cached' },
  stale: { label: 'stale', className: 'is-stale' },
  rate_limited: { label: 'limited', className: 'is-rate-limited' },
  unavailable: { label: 'unavailable', className: 'is-unavailable' },
};

export default function TrackStatsBadge({ stats, meta = null, compact = false }) {
  if (!stats) return null;
  const hasLocal = typeof stats.local_listens === 'number' && stats.local_listens >= 0;
  const reported = Array.isArray(stats.reported_counts) ? stats.reported_counts : [];
  const reportedStatus = Array.isArray(stats.reported_status) ? stats.reported_status : [];
  if (!hasLocal && reported.length === 0) return null;

  const isRefreshingLocal = Boolean(meta?.refreshingLocal);
  const isRefreshingReported = Boolean(meta?.refreshingReported);
  const localAsOf = stats.local_as_of ? ` (updated ${formatAsOfTooltip(stats.local_as_of)})` : '';

  return (
    <div
      className={`track-stats-group ${compact ? 'is-compact' : ''}`.trim()}
      aria-label="Listening statistics by source"
    >
      {hasLocal && (
        <span
          className={`stat-chip stat-chip-local ${isRefreshingLocal ? 'is-refreshing' : ''}`.trim()}
          title={`Qualified listens recorded in OmniStream${localAsOf}`}
        >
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
        const statusInfo = findStatusEntry(reportedStatus, entry);
        const rawStatus = String(statusInfo?.status || meta?.reportedStatus || '').toLowerCase();
        const statusBadge = STATUS_DISPLAY[rawStatus] || null;
        const asOfText = formatAsOfTooltip(statusInfo?.as_of || entry.as_of || meta?.asOf);
        const nextCheckText = statusInfo?.next_check_at
          ? formatAsOfTooltip(statusInfo.next_check_at)
          : (meta?.nextCheckAt ? formatAsOfTooltip(meta.nextCheckAt) : '');
        const retryText = statusInfo?.retry_after_seconds
          ? `Retry in ${statusInfo.retry_after_seconds}s.`
          : '';
        const tooltipPrefix = entry.provider === 'Spotify' ? 'Reported' : 'Official';
        const tooltipParts = [
          `${tooltipPrefix} ${providerName} ${kindLabel}`,
          asOfText ? `as of ${asOfText}` : '',
          statusBadge ? `(${statusBadge.label})` : '',
          nextCheckText ? `Next check: ${nextCheckText}` : '',
          retryText,
        ].filter(Boolean);

        return (
          <span
            key={`${entry.provider}:${entry.external_id || ''}:${entry.kind}`}
            className={`stat-chip stat-chip-reported ${isRefreshingReported ? 'is-refreshing' : ''}`.trim()}
            title={tooltipParts.join(' · ')}
          >
            <span className="stat-chip-source">{providerName}</span>
            <span className="stat-chip-value tabular">{formatted}</span>
            <span className="stat-chip-unit">{kindLabel}</span>
            {statusBadge && (
              <span className={`stat-chip-status ${statusBadge.className}`}>
                {statusBadge.label}
              </span>
            )}
          </span>
        );
      })}
    </div>
  );
}
