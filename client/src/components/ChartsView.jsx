import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { fetchCharts } from '../api';
import { isSafeHttpsUrl } from './SongCreditsDialog';
import ProviderMark, { providerLabel } from './ui/ProviderMark';
import TrackArtwork from './ui/TrackArtwork';
import ContextMenu from './ui/ContextMenu';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import {
  AlertIcon,
  ExternalIcon,
  ListPlusIcon,
  PlayIcon,
  QueueIcon,
  RefreshIcon,
  SignalBars,
} from './ui/Icons';
import { displayArtists, formatCount } from '../lib/format';
import { getTrackKey } from '../lib/queue';
import { buildStatsKey } from '../lib/listeningOccurrence';

const DEFAULT_REGIONS = ['US', 'GLOBAL', 'GB', 'CA', 'AU', 'DE', 'FR', 'JP', 'KR', 'BR', 'IN', 'MX'];
const DEFAULT_TIMEFRAMES = ['current', 'weekly'];

const REGION_LABELS = {
  US: 'United States',
  GLOBAL: 'Global',
  GB: 'United Kingdom',
  CA: 'Canada',
  AU: 'Australia',
  DE: 'Germany',
  FR: 'France',
  JP: 'Japan',
  KR: 'South Korea',
  BR: 'Brazil',
  IN: 'India',
  MX: 'Mexico',
};

const TIMEFRAME_LABELS = {
  current: 'Current',
  weekly: 'Weekly',
};

const STATUS_META = {
  fresh: { label: 'Fresh', tone: 'badge-ok' },
  stale: { label: 'Stale cache', tone: 'badge-demo' },
  empty: { label: 'Empty', tone: 'badge-muted' },
  unsupported: { label: 'Unsupported', tone: 'badge-muted' },
  unconfigured: { label: 'Not configured', tone: 'badge-demo' },
  failed: { label: 'Unavailable', tone: 'badge-demo' },
};

function CreditsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </svg>
  );
}

function getCanonicalOverlapKeys(track) {
  const keys = [];
  if (track?.master_track_id != null && Number.isInteger(Number(track.master_track_id)) && Number(track.master_track_id) > 0) {
    keys.push(`master:${Number(track.master_track_id)}`);
  }
  const isrc = typeof track?.isrc === 'string' ? track.isrc.trim().toUpperCase() : '';
  if (isrc) {
    keys.push(`isrc:${isrc}`);
  }
  return keys;
}

function formatAsOf(value) {
  if (!value) return '';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return String(value);
  return parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function formatDecimalCount(value) {
  if (value == null || value === '') return '';
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return text;
  try {
    return BigInt(text).toLocaleString('en-US');
  } catch {
    return text;
  }
}

const ERROR_CODE_LABELS = {
  RATE_LIMITED: 'Rate limited by provider',
  TIMEOUT: 'Provider request timed out',
  UNCONFIGURED: 'Provider credentials not configured',
  UNSUPPORTED: 'Region or timeframe not supported',
  UPSTREAM_ERROR: 'Provider returned an error',
  PLAYLIST_UNAVAILABLE: 'Playlist unavailable',
  METADATA_ONLY: 'Provider returned playlist metadata without chart tracks',
  INVALID_CHART_ROWS: 'Provider chart entries could not be parsed cleanly',
  AUTH_ERROR: 'Provider blocked anonymous access to this chart',
  NETWORK_ERROR: 'Unable to reach chart provider upstream',
  PACKAGE_UNAVAILABLE: 'Chart worker dependency is unavailable on the server',
  NOT_FOUND: 'Editorial chart playlist was not found',
  LOOKUP_FAILED: 'Unable to load chart right now',
};

function sanitizePanelReason(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/https?:\/\/\S+/gi, '[link omitted]').slice(0, 220);
}

function panelTitle(panel) {
  if (panel?.title) return panel.title;
  if (panel?.kind === 'youtube_music_most_popular') return 'YouTube Music · Most Popular';
  if (panel?.kind === 'spotify_editorial_playlist') return 'Spotify · Editorial Playlist';
  if (panel?.kind === 'spotify_chart') return 'Spotify · Chart';
  return `${providerLabel(panel?.provider) || panel?.provider || 'Provider'} chart`;
}

function adaptChartTrack(track, provider, contextGrant = '') {
  if (!track || typeof track !== 'object') return null;
  const isLive = track._kind === 'live' || (track.master_track_id == null && Boolean(track.external_id || provider));
  return {
    ...track,
    _kind: isLive ? 'live' : 'local',
    provider: track.provider || provider || undefined,
    artists: Array.isArray(track.artists) ? track.artists.join(', ') : track.artists,
    ...(contextGrant ? { context_grant: contextGrant } : {}),
  };
}

function ChartsSkeleton() {
  return (
    <div className="charts-grid" aria-hidden="true">
      {[0, 1].map((panelIdx) => (
        <div key={panelIdx} className="chart-panel chart-panel-skeleton">
          <div className="chart-panel-head">
            <div className="min-w-0 flex-1 flex flex-col gap-2">
              <span className="skeleton skeleton-line" style={{ width: '40%', height: '0.7rem' }} />
              <span className="skeleton skeleton-line" style={{ width: '68%', height: '1rem' }} />
              <span className="skeleton skeleton-line" style={{ width: '52%' }} />
            </div>
            <span className="skeleton" style={{ width: '4.25rem', height: '1.9rem', borderRadius: '999px' }} />
          </div>
          <div className="chart-list">
            {[0, 1, 2, 3, 4, 5].map((rowIdx) => (
              <div key={rowIdx} className="chart-row">
                <span className="skeleton" style={{ width: '1.4rem', height: '0.85rem', justifySelf: 'center' }} />
                <span className="skeleton" style={{ width: '40px', height: '40px', borderRadius: '6px' }} />
                <div className="min-w-0 flex flex-col gap-1.5">
                  <span className="skeleton skeleton-line" style={{ width: `${58 + (rowIdx % 3) * 11}%`, height: '0.72rem' }} />
                  <span className="skeleton skeleton-line" style={{ width: `${38 + (rowIdx % 2) * 14}%` }} />
                </div>
                <span className="skeleton" style={{ width: '2.5rem', height: '1.5rem', borderRadius: '999px' }} />
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

export default function ChartsView({
  authToken = '',
  activeTrackKey = '',
  statsByKey,
  onTracksLoaded,
  onPlayTrack,
  onPlayNext,
  onAddToQueue,
  onOpenCredits,
  onRequireAuth,
  onLikeError,
}) {
  const reduceMotion = useReducedMotion();
  const [region, setRegion] = useState('US');
  const [timeframe, setTimeframe] = useState('current');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const abortRef = useRef(null);
  const reqSeqRef = useRef(0);
  const hadLoadingRef = useRef(false);

  const loadCharts = useCallback(async (nextRegion, nextTimeframe) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++reqSeqRef.current;

    hadLoadingRef.current = true;
    setLoading(true);
    setError('');
    try {
      const response = await fetchCharts(
        { region: nextRegion, timeframe: nextTimeframe },
        authToken,
        controller.signal
      );
      if (controller.signal.aborted || seq !== reqSeqRef.current) return;
      setData(response || null);
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted || seq !== reqSeqRef.current) return;
      setData(null);
      setError(err?.message || 'Could not load charts right now.');
    } finally {
      if (seq === reqSeqRef.current && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [authToken]);

  useEffect(() => {
    loadCharts(region, timeframe);
    return () => {
      abortRef.current?.abort();
      reqSeqRef.current += 1;
    };
  }, [region, timeframe, loadCharts]);

  const supportedRegions = data?.supported?.regions?.length ? data.supported.regions : DEFAULT_REGIONS;
  const supportedTimeframes = data?.supported?.timeframes?.length ? data.supported.timeframes : DEFAULT_TIMEFRAMES;
  const panels = Array.isArray(data?.panels) ? data.panels : [];

  useEffect(() => {
    const loadedPanels = Array.isArray(data?.panels) ? data.panels : [];
    onTracksLoaded?.(loadedPanels.flatMap((panel) =>
      (panel.items || []).map((item) => adaptChartTrack(item.track, panel.provider)).filter(Boolean)
    ));
  }, [data, onTracksLoaded]);

  // Exact canonical overlap ONLY (master_track_id or ISRC across >= 2 loaded panels)
  const overlapCanonicalKeys = useMemo(() => {
    if (panels.length < 2) return new Set();
    const panelKeySets = panels.map((panel) => {
      const set = new Set();
      for (const item of panel.items || []) {
        for (const k of getCanonicalOverlapKeys(item.track)) set.add(k);
      }
      return set;
    });
    const counts = new Map();
    for (const set of panelKeySets) {
      for (const k of set) counts.set(k, (counts.get(k) || 0) + 1);
    }
    const overlap = new Set();
    for (const [k, count] of counts.entries()) {
      if (count >= 2) overlap.add(k);
    }
    return overlap;
  }, [panels]);

  return (
    <section id="charts-view" aria-labelledby="charts-title" className="center-inner">
      <header className="view-header">
        <div className="min-w-0">
          <p className="view-kicker">Provider-native rankings</p>
          <h1 id="charts-title" className="view-title">Charts</h1>
          <p className="view-sub">
            Raw rankings reported separately by each provider. Counts and positions are never merged or summed across services.
          </p>
        </div>

        <div className="charts-controls">
          <div className="charts-select-wrap">
            <label htmlFor="charts-region" className="visually-hidden">Chart region</label>
            <select
              id="charts-region"
              className="field charts-select"
              value={region}
              onChange={(e) => setRegion(e.target.value)}
            >
              {supportedRegions.map((code) => (
                <option key={code} value={code}>
                  {REGION_LABELS[code] || code}
                </option>
              ))}
            </select>
          </div>

          <div className="charts-select-wrap">
            <label htmlFor="charts-timeframe" className="visually-hidden">Chart timeframe</label>
            <select
              id="charts-timeframe"
              className="field charts-select"
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value)}
            >
              {supportedTimeframes.map((tf) => (
                <option key={tf} value={tf}>
                  {TIMEFRAME_LABELS[tf] || tf}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            className="icon-btn"
            onClick={() => loadCharts(region, timeframe)}
            disabled={loading}
            aria-label="Refresh charts"
            title="Refresh charts"
          >
            <RefreshIcon />
          </button>
        </div>
      </header>

      {loading && (
        <>
          <p className="visually-hidden" role="status" aria-live="polite">
            Loading {REGION_LABELS[region] || region} charts…
          </p>
          <ChartsSkeleton />
        </>
      )}

      {!loading && error && (
        <div className="state-block" role="alert">
          <span className="state-icon">
            <AlertIcon />
          </span>
          <h2 className="state-title">Could not load charts</h2>
          <p className="state-error-text">{error}</p>
          <div className="state-actions">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => loadCharts(region, timeframe)}>
              Try again
            </button>
          </div>
        </div>
      )}

      {!loading && !error && panels.length === 0 && (
        <div className="state-block" role="status">
          <h2 className="state-title">No chart panels returned</h2>
          <p className="state-text">
            No provider chart panels are available for {REGION_LABELS[region] || region} ({TIMEFRAME_LABELS[timeframe] || timeframe}).
          </p>
        </div>
      )}

      {!loading && !error && panels.length > 0 && (
        <div
          key={`${region}:${timeframe}`}
          className={`charts-grid${hadLoadingRef.current && !reduceMotion ? ' is-ready-fade' : ''}`}
        >
          {panels.map((panel, panelIdx) => {
            const meta = STATUS_META[panel.status] || { label: panel.status || 'Unknown', tone: 'badge-muted' };
            const items = Array.isArray(panel.items) ? panel.items : [];
            const sourceUrl = isSafeHttpsUrl(panel.sourceUrl) ? panel.sourceUrl : '';
            const asOfText = formatAsOf(panel.asOf);
            const scopeLabel = `${REGION_LABELS[panel.scope?.region || region] || panel.scope?.region || region} · ${TIMEFRAME_LABELS[panel.scope?.timeframe || timeframe] || panel.scope?.timeframe || timeframe}`;

            return (
              <article
                key={`${panel.provider}:${panel.kind}:${panelIdx}`}
                className="chart-panel"
                aria-label={panelTitle(panel)}
              >
                <div className="chart-panel-head">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <ProviderMark platform={panel.provider} />
                      <span className={`badge ${meta.tone}`}>{meta.label}</span>
                    </div>
                    <h2 className="chart-panel-title">{panelTitle(panel)}</h2>
                    <p className="chart-panel-caption">
                      {scopeLabel}
                      {asOfText ? ` · As of ${asOfText}` : ''}
                    </p>
                  </div>
                  {sourceUrl && (
                    <a
                      href={sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-secondary btn-sm shrink-0"
                    >
                      Source
                      <ExternalIcon />
                    </a>
                  )}
                </div>

                {(panel.reason || panel.retry_after_seconds || panel.error_code) && (
                  <p className="alert alert-info chart-panel-reason" role="status">
                    {sanitizePanelReason(panel.reason) || ERROR_CODE_LABELS[String(panel.error_code || '').trim().toUpperCase()] || 'Provider reported limited chart availability.'}
                    {Number(panel.retry_after_seconds) > 0
                      ? ` Try again in about ${Math.ceil(Number(panel.retry_after_seconds))}s.`
                      : ''}
                    {panel.status === 'stale' ? ' Showing the last cached snapshot.' : ''}
                  </p>
                )}

                {items.length === 0 ? (
                  <div className="state-block">
                    <p className="state-text">
                      {panel.status === 'unconfigured'
                        ? 'This provider chart source is not configured on the server.'
                        : panel.status === 'unsupported'
                          ? 'This region or timeframe is not supported by the provider.'
                          : panel.status === 'failed'
                            ? 'This provider chart could not be fetched right now.'
                            : panel.status === 'stale'
                              ? 'Cached chart data is stale and no rows are available.'
                              : 'No ranked tracks returned for this panel.'}
                    </p>
                    {panel.status === 'failed' && (
                      <div className="state-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => loadCharts(region, timeframe)}
                        >
                          <RefreshIcon width={13} height={13} />
                          Retry
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <ol className="chart-list" aria-label={`Ranked tracks for ${panelTitle(panel)}`}>
                    {items.map((item, idx) => {
                      const track = adaptChartTrack(item.track, panel.provider, item.context_grant || '');
                      if (!track) return null;
                      const publishedRank = item.rank ?? item.position;
                      const key = getTrackKey(track);
                      const isActive = Boolean(activeTrackKey && key === activeTrackKey);
                      const artists = displayArtists(track.artists);
                      const unplayable = track.playable === false;
                      const isOverlap = getCanonicalOverlapKeys(track).some((ck) => overlapCanonicalKeys.has(ck));
                      const viewsText = item.counts?.views != null ? formatDecimalCount(item.counts.views) : '';
                      const streamsText = item.counts?.streams != null ? formatDecimalCount(item.counts.streams) : '';
                      const delta = Number(item.rankDelta);
                      const hasDelta = item.rankDelta != null && Number.isFinite(delta) && delta !== 0;

                      return (
                        <li
                          key={`${panel.provider}:${publishedRank ?? key}:${key}:${idx}`}
                          className={`chart-row ${isActive ? 'is-active' : ''}`.trim()}
                        >
                          <div className="chart-rank-cell">
                            {isActive ? (
                              <SignalBars />
                            ) : (
                              <span
                                className="chart-rank tabular"
                                aria-label={publishedRank != null ? `Rank ${publishedRank}` : 'Rank unavailable'}
                              >
                                {publishedRank != null ? formatCount(publishedRank) : '—'}
                              </span>
                            )}
                            {hasDelta && (
                              <span
                                className={`chart-delta tabular ${delta > 0 ? 'is-up' : 'is-down'}`}
                                aria-label={delta > 0 ? `Up ${delta} places` : `Down ${Math.abs(delta)} places`}
                              >
                                {delta > 0 ? `▲${delta}` : `▼${Math.abs(delta)}`}
                              </span>
                            )}
                          </div>

                          <TrackArtwork
                            src={track._kind === 'live' ? track.artwork_url : track.cover_art_url}
                            title={track.title || 'Track'}
                            artists={artists}
                            size={40}
                            active={isActive}
                          />

                          <div className="min-w-0">
                            <div className="track-title-line">
                              <button
                                type="button"
                                className="track-title-btn"
                                disabled={unplayable}
                                title={unplayable ? 'Not playable directly in OmniStream' : `Play ${track.title}`}
                                onClick={() => onPlayTrack?.(track)}
                              >
                                {track.title}
                              </button>
                              {isOverlap && (
                                <span
                                  className="badge badge-signal"
                                  title="Exact ISRC or canonical catalog match across loaded panels"
                                >
                                  In both charts
                                </span>
                              )}
                              {unplayable && (
                                <span className="badge badge-muted">Unavailable</span>
                              )}
                            </div>
                            <p className="track-sub">{artists}</p>
                            <TrackStatsBadge stats={statsByKey?.[buildStatsKey(track)]} compact />
                            {(viewsText || streamsText) && (
                              <p className="chart-counts tabular">
                                {viewsText ? `${viewsText} views` : ''}
                                {viewsText && streamsText ? ' · ' : ''}
                                {streamsText ? `${streamsText} streams` : ''}
                              </p>
                            )}
                          </div>

                          <div className="flex items-center justify-end gap-0.5">
                            <LikeButton
                              track={track}
                              authToken={authToken}
                              onRequireAuth={onRequireAuth}
                              onError={onLikeError}
                              size={14}
                            />
                            <ContextMenu
                              label={`Actions for ${track.title}`}
                              items={[
                                {
                                  id: 'play',
                                  label: unplayable ? 'Unavailable to play' : 'Play now',
                                  icon: <PlayIcon width={13} height={13} />,
                                  disabled: unplayable,
                                  onSelect: () => onPlayTrack?.(track),
                                },
                                {
                                  id: 'play-next',
                                  label: 'Play next',
                                  icon: <QueueIcon width={14} height={14} />,
                                  disabled: unplayable,
                                  onSelect: () => onPlayNext?.(track),
                                },
                                {
                                  id: 'add-queue',
                                  label: 'Add to queue',
                                  icon: <ListPlusIcon width={14} height={14} />,
                                  disabled: unplayable,
                                  onSelect: () => onAddToQueue?.(track),
                                },
                                {
                                  id: 'credits',
                                  label: 'Song credits',
                                  icon: <CreditsIcon />,
                                  onSelect: () => onOpenCredits?.(track),
                                },
                              ]}
                            />
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
