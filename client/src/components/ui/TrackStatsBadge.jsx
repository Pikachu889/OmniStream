import { formatCount } from '../../lib/format';
import AnimatedCounter from './AnimatedCounter';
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

function canonicalizeProviderId(provider, rawId) {
  const value = String(rawId || '').trim();
  if (!value) return '';
  const plat = String(provider || '').trim().toLowerCase();
  if (plat === 'spotify') {
    const uriMatch = value.match(/spotify:track:([A-Za-z0-9]{22})/i);
    if (uriMatch) return uriMatch[1];
    const urlMatch = value.match(/\/track\/([A-Za-z0-9]{22})/i);
    if (urlMatch) return urlMatch[1];
    return value;
  }
  if (plat === 'youtube') {
    const watchMatch = value.match(/[?&]v=([A-Za-z0-9_-]{11})/);
    if (watchMatch) return watchMatch[1];
    const shortMatch = value.match(/(?:youtu\.be|embed|shorts)\/([A-Za-z0-9_-]{11})/);
    if (shortMatch) return shortMatch[1];
    return value;
  }
  if (plat === 'soundcloud') {
    return value.replace(/^https?:\/\/(?:www\.)?soundcloud\.com\//i, '').replace(/\/+$/, '').toLowerCase();
  }
  return value;
}

function matchesExactSource(entry, platform, externalId) {
  if (!entry || !platform || !externalId) return false;
  if (String(entry.provider || '').toLowerCase() !== String(platform).toLowerCase()) return false;
  const entryId = canonicalizeProviderId(entry.provider, entry.external_id);
  const targetId = canonicalizeProviderId(platform, externalId);
  return Boolean(entryId && targetId && entryId === targetId);
}

function findStatusEntry(reportedStatusList, entry) {
  if (!Array.isArray(reportedStatusList) || !entry) return null;
  return reportedStatusList.find(
    (s) => s && matchesExactSource(s, entry.provider, entry.external_id)
  ) || null;
}

const STATUS_DISPLAY = {
  cached: { label: 'cached', className: 'is-cached' },
  stale: { label: 'stale', className: 'is-stale' },
  rate_limited: { label: 'limited', className: 'is-rate-limited' },
  unavailable: { label: 'unavailable', className: 'is-unavailable' },
};

function renderChip({ entry, reportedStatus, meta, isRefreshingReported, isActiveMatch = false, keyPrefix = '' }) {
  const formatted = formatDecimalCount(entry?.value);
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
    `${tooltipPrefix} ${providerName} ${kindLabel}${isActiveMatch ? ' (active source)' : ''}`,
    formatted === null ? 'count unavailable' : '',
    asOfText ? `as of ${asOfText}` : '',
    statusBadge ? `(${statusBadge.label})` : '',
    nextCheckText ? `Next check: ${nextCheckText}` : '',
    retryText,
  ].filter(Boolean);

  if (formatted === null) {
    if (!statusBadge) return null;
    return (
      <span
        key={`${keyPrefix}${entry.provider}:${entry.external_id || ''}:${entry.kind}:status`}
        className={`stat-chip stat-chip-reported ${isActiveMatch ? 'is-active-source' : ''} ${isRefreshingReported ? 'is-refreshing' : ''}`.trim()}
        title={tooltipParts.join(' · ')}
      >
        <span className="stat-chip-source">{providerName}</span>
        <span className="stat-chip-value tabular">—</span>
        <span className={`stat-chip-status ${statusBadge.className}`}>{statusBadge.label}</span>
      </span>
    );
  }

  return (
    <span
      key={`${keyPrefix}${entry.provider}:${entry.external_id || ''}:${entry.kind}`}
      className={`stat-chip stat-chip-reported ${isActiveMatch ? 'is-active-source' : ''} ${isRefreshingReported ? 'is-refreshing' : ''}`.trim()}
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
}

export default function TrackStatsBadge({
  stats,
  meta = null,
  activePlatform = '',
  activeExternalId = '',
  activeSourceStats = null,
  activeSourceStatsMeta = null,
  compact = false,
}) {
  if (!stats && !activeSourceStats) return null;
  const hasLocal = typeof stats?.local_listens === 'number' && stats.local_listens >= 0;
  const primaryReported = Array.isArray(stats?.reported_counts) ? stats.reported_counts : [];
  const primaryStatus = Array.isArray(stats?.reported_status) ? stats.reported_status : [];
  const altReported = Array.isArray(activeSourceStats?.reported_counts) ? activeSourceStats.reported_counts : [];
  const altStatus = Array.isArray(activeSourceStats?.reported_status) ? activeSourceStats.reported_status : [];

  const hasExactActiveTarget = Boolean(
    activePlatform && activeExternalId && activePlatform !== 'Local_Upload'
  );

  // Merge exact active source rows without EVER substituting another provider or ID
  let exactActiveChips = [];
  let comparisonChips = [];

  if (hasExactActiveTarget) {
    const combinedEntries = [
      ...altReported.map((entry) => ({ entry, statusList: altStatus, rowMeta: activeSourceStatsMeta || meta, keyPrefix: 'alt:' })),
      ...primaryReported.map((entry) => ({ entry, statusList: primaryStatus, rowMeta: meta, keyPrefix: 'pri:' })),
    ];
    const seenExact = new Set();
    const seenComp = new Set();

    for (const item of combinedEntries) {
      const entry = item.entry;
      if (!entry?.provider) continue;
      const dedupeKey = `${String(entry.provider).toLowerCase()}:${canonicalizeProviderId(entry.provider, entry.external_id)}:${entry.kind || ''}`;
      if (matchesExactSource(entry, activePlatform, activeExternalId)) {
        if (seenExact.has(dedupeKey)) continue;
        seenExact.add(dedupeKey);
        const node = renderChip({
          entry,
          reportedStatus: item.statusList,
          meta: item.rowMeta,
          isRefreshingReported: Boolean(item.rowMeta?.refreshingReported),
          isActiveMatch: true,
          keyPrefix: item.keyPrefix,
        });
        if (node) exactActiveChips.push(node);
      } else {
        if (seenComp.has(dedupeKey)) continue;
        seenComp.add(dedupeKey);
        const node = renderChip({
          entry,
          reportedStatus: item.statusList,
          meta: item.rowMeta,
          isRefreshingReported: Boolean(item.rowMeta?.refreshingReported),
          isActiveMatch: false,
          keyPrefix: item.keyPrefix,
        });
        if (node) comparisonChips.push(node);
      }
    }

    // If active resolved source has a status row with no numeric count (rate_limited / stale / unavailable), surface it honestly!
    if (exactActiveChips.length === 0) {
      const combinedStatuses = [...altStatus, ...primaryStatus];
      const exactStatus = combinedStatuses.find((s) => matchesExactSource(s, activePlatform, activeExternalId));
      const rawStatus = String(exactStatus?.status || activeSourceStatsMeta?.reportedStatus || '').toLowerCase();
      if (exactStatus && STATUS_DISPLAY[rawStatus]) {
        const providerName = providerLabel(activePlatform) || activePlatform;
        const asOfText = formatAsOfTooltip(exactStatus.as_of);
        const nextCheckText = exactStatus.next_check_at ? formatAsOfTooltip(exactStatus.next_check_at) : '';
        exactActiveChips.push(
          <span
            key={`active-status:${activePlatform}:${activeExternalId}`}
            className={`stat-chip stat-chip-reported is-active-source ${activeSourceStatsMeta?.refreshingReported ? 'is-refreshing' : ''}`.trim()}
            title={[
              `${providerName} count unavailable`,
              `(${STATUS_DISPLAY[rawStatus].label})`,
              asOfText ? `as of ${asOfText}` : '',
              nextCheckText ? `Next check: ${nextCheckText}` : '',
            ].filter(Boolean).join(' · ')}
          >
            <span className="stat-chip-source">{providerName}</span>
            <span className="stat-chip-value tabular">—</span>
            <span className={`stat-chip-status ${STATUS_DISPLAY[rawStatus].className}`}>
              {STATUS_DISPLAY[rawStatus].label}
            </span>
          </span>
        );
      }
    }
  } else {
    comparisonChips = primaryReported
      .map((entry) => renderChip({
        entry,
        reportedStatus: primaryStatus,
        meta,
        isRefreshingReported: Boolean(meta?.refreshingReported),
      }))
      .filter(Boolean);
  }

  if (!hasLocal && exactActiveChips.length === 0 && comparisonChips.length === 0) return null;

  const isRefreshingLocal = Boolean(meta?.refreshingLocal);
  const localAsOf = stats?.local_as_of ? ` (updated ${formatAsOfTooltip(stats.local_as_of)})` : '';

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
          <AnimatedCounter value={stats.local_listens} className="stat-chip-value" />
          <span className="stat-chip-unit">{stats.local_listens === 1 ? 'listen' : 'listens'}</span>
        </span>
      )}
      {exactActiveChips}
      {hasExactActiveTarget && comparisonChips.length > 0 && (
        <span className="stat-comparison-group" aria-label="Comparison counts from other providers">
          <span className="stat-comparison-label">Comparison · other providers</span>
          {comparisonChips}
        </span>
      )}
      {!hasExactActiveTarget && comparisonChips}
    </div>
  );
}
