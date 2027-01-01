import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { fetchContextualSuggestions } from '../api';
import TrackArtwork from './ui/TrackArtwork';
import ContextMenu from './ui/ContextMenu';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import {
  CloseIcon,
  ListPlusIcon,
  PlayIcon,
  QueueIcon,
  RefreshIcon,
} from './ui/Icons';
import { displayArtists, formatCatalogDuration, formatCatalogMilliseconds } from '../lib/format';
import { buildStatsKey } from '../lib/listeningOccurrence';
import { filterUniqueSuggestions, getTrackKey } from '../lib/queue';
import {
  buildExcludeDescriptors,
  buildRecentBatchScopeKey,
  buildSuggestionSeed,
  classifySuggestionMix,
  createRecentBatchRing,
  createSuggestionRaceFence,
  diffAliasUniqueSuggestions,
  getSuggestionTrackKey,
  mergePrioritizedExcludes,
  normalizeSuggestionItem,
} from '../lib/suggestions';
import { likesStore } from '../lib/likes';

function CreditsIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </svg>
  );
}

function SwapIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m16 3 4 4-4 4" />
      <path d="M20 7H4" />
      <path d="m8 21-4-4 4-4" />
      <path d="M4 17h16" />
    </svg>
  );
}

function formatStatusLabel(status) {
  return String(status || '').replace(/_/g, ' ');
}

function clampPage(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 0;
  return Math.min(Math.max(Math.round(num), 0), 50);
}

function buildRefreshNotice(refresh, diff, isForceRefresh) {
  if (!refresh || typeof refresh !== 'object') {
    if (isForceRefresh && diff?.hasNewItems) {
      return {
        tone: 'updated',
        message: `Updated with ${diff.newCount} fresh pick${diff.newCount === 1 ? '' : 's'}.`,
        retryAfterSeconds: null,
        canRetry: false,
      };
    }
    if (isForceRefresh && diff && !diff.hasNewItems) {
      return {
        tone: 'exhausted',
        message: 'No more fresh picks match right now.',
        retryAfterSeconds: null,
        canRetry: false,
      };
    }
    return null;
  }

  const retryAfter = Number.isFinite(Number(refresh.retry_after_seconds)) && Number(refresh.retry_after_seconds) > 0
    ? Math.ceil(Number(refresh.retry_after_seconds))
    : null;

  if (refresh.status === 'error') {
    const baseMsg = refresh.reason || 'Could not refresh suggestions right now.';
    return {
      tone: 'error',
      message: retryAfter ? `${baseMsg} Retry in ${retryAfter}s.` : baseMsg,
      retryAfterSeconds: retryAfter,
      canRetry: true,
    };
  }

  if (refresh.status === 'exhausted') {
    return {
      tone: 'exhausted',
      message: refresh.reason || 'No more fresh picks are available for this context right now.',
      retryAfterSeconds: null,
      canRetry: false,
    };
  }

  if (isForceRefresh) {
    if (diff && !diff.hasNewItems) {
      return {
        tone: 'exhausted',
        message: refresh.reason || 'No more fresh picks are available for this context right now.',
        retryAfterSeconds: null,
        canRetry: false,
      };
    }
    const count = Number.isFinite(Number(diff?.newCount))
      ? diff.newCount
      : Math.max(0, Number(refresh.new_count) || 0);
    const parts = [`Updated with ${count} fresh pick${count === 1 ? '' : 's'}.`];
    if (refresh.fallback_used && refresh.fallback_label) {
      parts.push(refresh.fallback_label);
    } else if (refresh.partial) {
      parts.push('Some providers were unavailable.');
    }
    return {
      tone: 'updated',
      message: parts.join(' '),
      retryAfterSeconds: null,
      canRetry: false,
    };
  }

  if (refresh.fallback_used && refresh.fallback_label) {
    return {
      tone: 'exhausted',
      message: refresh.fallback_label,
      retryAfterSeconds: null,
      canRetry: false,
    };
  }

  return null;
}

export default function SuggestionShelf({
  surface = 'home',
  seed = null,
  seedExtra = null,
  query = '',
  playlistId = null,
  excludeTracks = [],
  queueTracks = [],
  limit = 12,
  variant = 'grid',
  title = 'Recommended next',
  subtitle = '',
  token = '',
  accountScope = '',
  queueRevision = 0,
  contextKey: externalContextKey = '',
  statsByKey = {},
  onRegisterVisibleTracks,
  onSuggestionsChange,
  onPlayTrack,
  onPlayNext,
  onAddToQueue,
  onReplaceUpcoming,
  onSwapUpcoming,
  upcomingQueueEntries = [],
  onAddToPlaylist,
  addToPlaylistLabel = 'Add to playlist',
  onOpenCredits,
  onRequireAuth,
  onLikeError,
  className = '',
}) {
  const [rotation, setRotation] = useState(0);
  const [rawItems, setRawItems] = useState([]);
  const [sourceStatus, setSourceStatus] = useState(null);
  const [resultMix, setResultMix] = useState(null);
  const [refreshMeta, setRefreshMeta] = useState(null);
  const [refreshNotice, setRefreshNotice] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [dismissedKeys, setDismissedKeys] = useState(() => new Set());
  const abortRef = useRef(null);
  const inFlightRef = useRef(false);
  const pendingForceRefreshRef = useRef(false);
  const refreshPageRef = useRef(0);
  const fenceRef = useRef(null);
  if (!fenceRef.current) fenceRef.current = createSuggestionRaceFence();
  const recentRingRef = useRef(null);
  if (!recentRingRef.current) {
    recentRingRef.current = createRecentBatchRing({ maxEntriesPerScope: 48, maxScopes: 24 });
  }
  const queueRevisionRef = useRef(queueRevision);
  queueRevisionRef.current = queueRevision;
  const rawItemsRef = useRef(rawItems);
  rawItemsRef.current = rawItems;

  const effectiveAccountScope = accountScope
    ? String(accountScope)
    : (token ? `token:${token.slice(-12)}` : 'guest');
  const accountScopeRef = useRef(effectiveAccountScope);
  const prevAccountScopeRef = useRef(effectiveAccountScope);
  accountScopeRef.current = effectiveAccountScope;

  const builtSeed = useMemo(() => buildSuggestionSeed(seed, seedExtra), [
    seed?.master_track_id,
    seed?.provider,
    seed?.external_id,
    seed?.title,
    Array.isArray(seed?.artists) ? seed.artists.join(',') : seed?.artists,
    seed?.genre_name,
    seed?.isrc,
    seedExtra?.artist_name,
    seedExtra?.provider,
    seedExtra?.external_id,
    seedExtra?.genre_name,
  ]);

  const builtSeedKey = useMemo(
    () => (builtSeed ? JSON.stringify(builtSeed) : ''),
    [builtSeed]
  );
  const builtSeedRef = useRef(builtSeed);
  builtSeedRef.current = builtSeed;
  const builtSeedKeyRef = useRef(builtSeedKey);
  builtSeedKeyRef.current = builtSeedKey;

  const excludePayload = useMemo(
    () => buildExcludeDescriptors(excludeTracks, 100),
    [excludeTracks]
  );
  const excludePayloadRef = useRef(excludePayload);
  excludePayloadRef.current = excludePayload;
  const excludeTracksRef = useRef(excludeTracks);
  excludeTracksRef.current = excludeTracks;
  const queueTracksRef = useRef(queueTracks);
  queueTracksRef.current = queueTracks;

  const computedContextKey = useMemo(() => {
    if (externalContextKey) return String(externalContextKey);
    const seedKey = builtSeed ? getSuggestionTrackKey(builtSeed) || builtSeed.artist_name || '' : '';
    return `${surface}|${playlistId || ''}|${String(query || '').trim().toLowerCase()}|${seedKey}`;
  }, [externalContextKey, surface, playlistId, query, builtSeed]);

  const contextKeyRef = useRef(computedContextKey);
  contextKeyRef.current = computedContextKey;

  const recentScopeKey = useMemo(
    () => buildRecentBatchScopeKey(effectiveAccountScope, surface, computedContextKey),
    [effectiveAccountScope, surface, computedContextKey]
  );
  const recentScopeKeyRef = useRef(recentScopeKey);
  recentScopeKeyRef.current = recentScopeKey;

  useEffect(() => {
    if (prevAccountScopeRef.current !== effectiveAccountScope) {
      recentRingRef.current?.clearViewer(prevAccountScopeRef.current);
      prevAccountScopeRef.current = effectiveAccountScope;
    }
    setRotation(0);
    setDismissedKeys(new Set());
    setRawItems([]);
    setSourceStatus(null);
    setResultMix(null);
    setRefreshMeta(null);
    setRefreshNotice(null);
    setError('');
    pendingForceRefreshRef.current = false;
    refreshPageRef.current = 0;
  }, [computedContextKey, token, effectiveAccountScope]);

  const loadSuggestions = useCallback(async (targetRotation) => {
    const isForceRefresh = pendingForceRefreshRef.current === true;
    pendingForceRefreshRef.current = false;

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    inFlightRef.current = true;

    const capturedContext = computedContextKey;
    const capturedQueueRev = queueRevisionRef.current;
    const capturedScope = {
      seedKey: builtSeedKeyRef.current,
      mode: surface,
      accountScope: accountScopeRef.current,
    };
    const ticket = fenceRef.current.next(capturedContext, capturedQueueRev, capturedScope);

    // Refresh prioritized excludes right before dispatch: seed -> manual queue -> visible view -> scoped recent ring
    const recentTracks = recentRingRef.current?.getTracks(recentScopeKeyRef.current) || [];
    const mergedExcludes = mergePrioritizedExcludes({
      seedTracks: builtSeedRef.current ? [builtSeedRef.current] : [],
      queueTracks: queueTracksRef.current,
      viewTracks: excludeTracksRef.current,
      recentTracks,
      max: 100,
    });
    if (mergedExcludes.length > 0) {
      excludePayloadRef.current = mergedExcludes;
    }

    const requestPage = isForceRefresh ? clampPage(refreshPageRef.current) : undefined;

    setLoading(true);
    setError('');
    if (isForceRefresh) {
      setRefreshNotice(null);
    }

    try {
      const data = await fetchContextualSuggestions(
        {
          surface,
          seed: builtSeedRef.current,
          query: query || undefined,
          playlist_id: playlistId || undefined,
          exclude: excludePayloadRef.current,
          limit,
          rotation: targetRotation,
          ...(isForceRefresh ? { forceRefresh: true, page: requestPage } : {}),
        },
        token,
        controller.signal
      );

      if (
        controller.signal.aborted ||
        !fenceRef.current.isCurrent(ticket, contextKeyRef.current, queueRevisionRef.current, {
          seedKey: builtSeedKeyRef.current,
          mode: surface,
          accountScope: accountScopeRef.current,
        })
      ) {
        return;
      }

      const incomingRefresh = data?.refresh && typeof data.refresh === 'object' ? data.refresh : null;
      const normalized = (Array.isArray(data?.items) ? data.items : [])
        .map(normalizeSuggestionItem)
        .filter(Boolean);

      setSourceStatus(data?.source_status && typeof data.source_status === 'object' ? data.source_status : null);
      setRefreshMeta(incomingRefresh);
      if (data?.result_mix && typeof data.result_mix === 'object') {
        setResultMix(data.result_mix);
      }

      // Truthful error or exhausted handling: ALWAYS preserve previous visible items!
      if (incomingRefresh?.status === 'error') {
        const notice = buildRefreshNotice(incomingRefresh, null, isForceRefresh);
        setRefreshNotice(notice);
        setError(notice?.message || 'Suggestions could not be refreshed right now.');
        return;
      }

      if (incomingRefresh?.next_page != null && Number.isFinite(Number(incomingRefresh.next_page))) {
        refreshPageRef.current = clampPage(incomingRefresh.next_page);
      } else if (isForceRefresh) {
        refreshPageRef.current = clampPage(requestPage + 1);
      }

      const previousItems = rawItemsRef.current;
      const diff = diffAliasUniqueSuggestions(normalized, previousItems);

      if (incomingRefresh?.status === 'exhausted' && previousItems.length > 0 && !diff.hasNewItems) {
        setRefreshNotice(buildRefreshNotice(incomingRefresh, diff, isForceRefresh));
        return;
      }

      if (isForceRefresh && previousItems.length > 0 && !diff.hasNewItems) {
        setRefreshNotice(buildRefreshNotice(incomingRefresh, diff, true));
        return;
      }

      if (normalized.length === 0 && previousItems.length > 0) {
        setRefreshNotice(buildRefreshNotice(incomingRefresh, diff, isForceRefresh));
        return;
      }

      setRawItems(normalized);
      if (normalized.length > 0) {
        recentRingRef.current?.record(
          recentScopeKeyRef.current,
          normalized.map((i) => i.track).filter(Boolean)
        );
      }
      setRefreshNotice(buildRefreshNotice(incomingRefresh, diff, isForceRefresh));

      const tracks = normalized.map((i) => i.track).filter(Boolean);
      if (token && tracks.length > 0) {
        likesStore.hydrateFromTracks(tracks.slice(0, 50), token);
      }
    } catch (err) {
      if (
        err?.name === 'AbortError' ||
        controller.signal.aborted ||
        !fenceRef.current.isCurrent(ticket, contextKeyRef.current, queueRevisionRef.current, {
          seedKey: builtSeedKeyRef.current,
          mode: surface,
          accountScope: accountScopeRef.current,
        })
      ) {
        return;
      }
      const retryAfterRaw =
        err?.payload?.refresh?.retry_after_seconds ??
        err?.payload?.retry_after_seconds ??
        null;
      const retryAfter = Number.isFinite(Number(retryAfterRaw)) && Number(retryAfterRaw) > 0
        ? Math.ceil(Number(retryAfterRaw))
        : null;
      const baseMessage = err?.message || 'Suggestions are unavailable right now.';
      const message = retryAfter ? `${baseMessage} Retry in ${retryAfter}s.` : baseMessage;
      setError(message);
      setRefreshNotice({
        tone: 'error',
        message,
        retryAfterSeconds: retryAfter,
        canRetry: true,
      });
    } finally {
      if (abortRef.current === controller) {
        inFlightRef.current = false;
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    }
  }, [surface, builtSeedKey, query, playlistId, limit, token, computedContextKey]);

  useEffect(() => {
    loadSuggestions(rotation);
    return () => {
      abortRef.current?.abort();
    };
  }, [loadSuggestions, rotation, queueRevision]);

  const visibleItems = useMemo(() => {
    const excludeList = seed ? [seed, ...excludeTracks] : excludeTracks;
    return filterUniqueSuggestions(rawItems, excludeList, dismissedKeys);
  }, [rawItems, seed, excludeTracks, dismissedKeys]);

  const effectiveMix = useMemo(() => {
    if (resultMix && typeof resultMix === 'object' && resultMix.mode) {
      return resultMix;
    }
    return classifySuggestionMix(visibleItems, seedExtra?.artist_name || '');
  }, [resultMix, visibleItems, seedExtra?.artist_name]);

  const visibleItemsSignature = useMemo(() => {
    const itemKeys = visibleItems
      .map((item) => getSuggestionTrackKey(item?.track) || getTrackKey(item?.track) || '')
      .join('|');
    return `${computedContextKey}::${itemKeys}`;
  }, [visibleItems, computedContextKey]);

  const metaSignature = useMemo(
    () => `${visibleItemsSignature}::${loading ? 1 : 0}::${error || ''}::${sourceStatus ? JSON.stringify(sourceStatus) : ''}::${refreshMeta ? JSON.stringify(refreshMeta) : ''}::${effectiveMix ? JSON.stringify(effectiveMix) : ''}`,
    [visibleItemsSignature, loading, error, sourceStatus, refreshMeta, effectiveMix]
  );

  const statsScopeId = useId();
  const lastRegisteredSigRef = useRef('');
  const lastNotifiedSigRef = useRef('');

  useEffect(() => {
    if (!onRegisterVisibleTracks) return;
    if (lastRegisteredSigRef.current === visibleItemsSignature) return;
    lastRegisteredSigRef.current = visibleItemsSignature;
    const tracks = visibleItems.map((i) => i.track).filter(Boolean);
    onRegisterVisibleTracks(tracks, statsScopeId);
  }, [visibleItems, visibleItemsSignature, onRegisterVisibleTracks, statsScopeId]);

  useEffect(() => () => {
    lastRegisteredSigRef.current = '';
    onRegisterVisibleTracks?.([], statsScopeId);
  }, [onRegisterVisibleTracks, statsScopeId]);

  useEffect(() => {
    if (!onSuggestionsChange) return;
    if (lastNotifiedSigRef.current === metaSignature) return;
    lastNotifiedSigRef.current = metaSignature;
    onSuggestionsChange(visibleItems, {
      sourceStatus,
      loading,
      error,
      contextKey: computedContextKey,
      refresh: refreshMeta,
      resultMix: effectiveMix,
    });
  }, [visibleItems, sourceStatus, loading, error, computedContextKey, refreshMeta, effectiveMix, metaSignature, onSuggestionsChange]);

  const handleDismiss = useCallback((track) => {
    const tKey = getTrackKey(track);
    const sKey = getSuggestionTrackKey(track);
    setDismissedKeys((prev) => {
      const next = new Set(prev);
      if (tKey) next.add(tKey);
      if (sKey) next.add(sKey);
      return next;
    });
  }, []);

  const handleRotate = useCallback(() => {
    if (inFlightRef.current) return;
    pendingForceRefreshRef.current = true;
    setRotation((prev) => prev + 1);
  }, []);

  const statusIssues = useMemo(() => {
    if (!sourceStatus || typeof sourceStatus !== 'object') return [];
    return Object.entries(sourceStatus).filter(
      ([, info]) => info && typeof info === 'object' && info.status && info.status !== 'ok' && info.status !== 'empty'
    );
  }, [sourceStatus]);

  const isCompact = variant === 'compact';
  const headingId = `suggestion-shelf-${surface}-${isCompact ? 'compact' : 'grid'}`;
  const firstUpcomingEntry = upcomingQueueEntries.length > 0 ? upcomingQueueEntries[0] : null;
  const seedArtistName = seedExtra?.artist_name || '';

  return (
    <section
      className={`suggestion-shelf ${isCompact ? 'is-compact' : 'is-grid'} ${className}`.trim()}
      aria-labelledby={headingId}
      aria-busy={loading || undefined}
    >
      <div className="suggestion-shelf-head">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={headingId} className={isCompact ? 'suggestion-shelf-title-compact' : 'section-title'}>
              {title}
            </h2>
            {loading && rawItems.length > 0 && (
              <span className="suggestion-refresh-pill" role="status">
                Refreshing…
              </span>
            )}
          </div>
          {subtitle && (
            <p className="text-xs text-muted mt-0.5">{subtitle}</p>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {onReplaceUpcoming && visibleItems.length > 0 && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => onReplaceUpcoming(visibleItems)}
              title="Replace upcoming queue tracks without interrupting current track"
            >
              Replace upcoming
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            onClick={handleRotate}
            disabled={loading}
            aria-label={`Refresh ${title}`}
            title="Show fresh suggestions"
          >
            <RefreshIcon width={14} height={14} />
          </button>
        </div>
      </div>

      {refreshNotice && !loading && (
        <div
          className={`suggestion-refresh-notice is-${refreshNotice.tone}`}
          role="status"
          aria-live="polite"
        >
          <span className="text-xs">{refreshNotice.message}</span>
          {refreshNotice.canRetry && (
            <button
              type="button"
              onClick={handleRotate}
              disabled={loading}
              className="btn btn-secondary btn-sm"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {statusIssues.length > 0 && (
        <div className="suggestion-status-row" role="status" aria-label="Suggestion source status">
          {statusIssues.map(([name, info]) => (
            <span
              key={name}
              className={`badge ${info.status === 'rate_limited' ? 'badge-demo' : 'badge-muted'}`}
              title={info.reason || undefined}
            >
              {name}: {formatStatusLabel(info.status)}
            </span>
          ))}
        </div>
      )}

      {loading && visibleItems.length === 0 && (
        <div className={isCompact ? 'suggestion-compact-list' : 'media-grid'} aria-hidden="true">
          {[0, 1, 2, 3].slice(0, isCompact ? 3 : 4).map((idx) => (
            <div key={idx} className={isCompact ? 'suggestion-compact-skeleton' : 'suggestion-card-skeleton'}>
              <span className="skeleton suggestion-skeleton-art" />
              <span className="skeleton skeleton-line" style={{ width: '72%' }} />
              <span className="skeleton skeleton-line" style={{ width: '48%' }} />
            </div>
          ))}
        </div>
      )}

      {!loading && error && visibleItems.length === 0 && !refreshNotice && (
        <div className="alert alert-info flex flex-wrap items-center justify-between gap-2" role="status">
          <span className="text-xs">{error}</span>
          <button type="button" onClick={handleRotate} className="btn btn-secondary btn-sm">
            Retry
          </button>
        </div>
      )}

      {!loading && !error && visibleItems.length === 0 && (
        <div className="suggestion-empty" role="status">
          <p className="text-xs text-muted">
            No additional suggestions match this context right now. Try refreshing for a new rotation.
          </p>
        </div>
      )}

      {visibleItems.length > 0 && isCompact && (
        <ul className="suggestion-compact-list" aria-label={title}>
          {visibleItems.map((item) => {
            const track = item.track;
            const key = getSuggestionTrackKey(track) || getTrackKey(track);
            const artists = displayArtists(track.artists);
            const artSrc = track._kind === 'live' ? track.artwork_url : track.cover_art_url;
            const firstReason = item.reasons?.[0]?.label || '';
            const stats = statsByKey?.[buildStatsKey(track)] || null;
            const menuItems = [];
            if (onPlayTrack) {
              menuItems.push({
                id: 'play-now',
                label: 'Play now',
                icon: <PlayIcon width={13} height={13} />,
                onSelect: () => onPlayTrack(track),
              });
            }
            if (onPlayNext) {
              menuItems.push({
                id: 'play-next',
                label: 'Play next',
                icon: <QueueIcon width={14} height={14} />,
                onSelect: () => onPlayNext(track, { suggestion: true }),
              });
            }
            if (onAddToQueue) {
              menuItems.push({
                id: 'append-queue',
                label: 'Append to queue',
                icon: <ListPlusIcon width={14} height={14} />,
                onSelect: () => onAddToQueue(track, { suggestion: true }),
              });
            }
            if (onSwapUpcoming && firstUpcomingEntry) {
              menuItems.push({
                id: 'swap-next',
                label: `Swap next (${firstUpcomingEntry.track?.title || 'track'})`,
                icon: <SwapIcon />,
                onSelect: () => onSwapUpcoming(firstUpcomingEntry.uid, track),
              });
            }
            if (onAddToPlaylist) {
              menuItems.push({
                id: 'add-playlist',
                label: addToPlaylistLabel,
                icon: <ListPlusIcon width={14} height={14} />,
                onSelect: () => onAddToPlaylist(track),
              });
            }
            if (onOpenCredits) {
              menuItems.push({
                id: 'credits',
                label: 'Song credits',
                icon: <CreditsIcon />,
                onSelect: () => onOpenCredits(track),
              });
            }

            return (
              <li key={key} className="suggestion-compact-row">
                <button
                  type="button"
                  className="suggestion-compact-play"
                  onClick={() => onPlayTrack?.(track)}
                  aria-label={`Play ${track.title} by ${artists}`}
                >
                  <TrackArtwork src={artSrc} title={track.title} artists={artists} size={34} />
                  <span className="suggestion-compact-play-badge" aria-hidden="true">
                    <PlayIcon width={12} height={12} />
                  </span>
                </button>
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    className="suggestion-compact-title"
                    onClick={() => onPlayTrack?.(track)}
                  >
                    {track.title}
                  </button>
                  <p className="suggestion-compact-sub">
                    {artists}
                    {firstReason ? ` · ${firstReason}` : ''}
                  </p>
                  {item.is_familiar_fallback && (
                    <div className="mt-1">
                      <span className="badge badge-demo">Familiar pick</span>
                    </div>
                  )}
                  {!item.is_familiar_fallback && surface === 'artist' && item.relation === 'same_artist' && seedArtistName && (
                    <div className="mt-1">
                      <span className="badge badge-muted">More from {seedArtistName}</span>
                    </div>
                  )}
                  {stats && (
                    <div className="mt-1">
                      <TrackStatsBadge stats={stats} compact />
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-0.5 shrink-0">
                  {onPlayNext && (
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      aria-label={`Play ${track.title} next`}
                      title="Play next"
                      onClick={() => onPlayNext(track, { suggestion: true })}
                    >
                      <QueueIcon width={13} height={13} />
                    </button>
                  )}
                  {onAddToQueue && (
                    <button
                      type="button"
                      className="icon-btn icon-btn-sm"
                      aria-label={`Append ${track.title} to queue`}
                      title="Append to queue"
                      onClick={() => onAddToQueue(track, { suggestion: true })}
                    >
                      <ListPlusIcon width={14} height={14} />
                    </button>
                  )}
                  {menuItems.length > 0 && (
                    <ContextMenu label={`More actions for ${track.title}`} items={menuItems} />
                  )}
                  <button
                    type="button"
                    className="icon-btn icon-btn-sm"
                    aria-label={`Dismiss suggestion ${track.title}`}
                    title="Dismiss for this session"
                    onClick={() => handleDismiss(track)}
                  >
                    <CloseIcon width={13} height={13} />
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {visibleItems.length > 0 && !isCompact && (
        <div className="media-grid">
          {visibleItems.map((item) => {
            const track = item.track;
            const key = getSuggestionTrackKey(track) || getTrackKey(track);
            const artists = displayArtists(track.artists);
            const artSrc = track._kind === 'live' ? track.artwork_url : track.cover_art_url;
            const reasons = Array.isArray(item.reasons) ? item.reasons : [];
            const stats = statsByKey?.[buildStatsKey(track)] || null;
            const durationText = track._kind === 'live'
              ? formatCatalogMilliseconds(track.duration_ms)
              : formatCatalogDuration(track.duration_seconds);

            const menuItems = [];
            if (onPlayNext) {
              menuItems.push({
                id: 'play-next',
                label: 'Play next',
                icon: <QueueIcon width={14} height={14} />,
                onSelect: () => onPlayNext(track, { suggestion: true }),
              });
            }
            if (onAddToQueue) {
              menuItems.push({
                id: 'add-queue',
                label: 'Append to queue',
                icon: <ListPlusIcon width={14} height={14} />,
                onSelect: () => onAddToQueue(track, { suggestion: true }),
              });
            }
            if (onSwapUpcoming && firstUpcomingEntry) {
              menuItems.push({
                id: 'swap-next',
                label: `Swap next (${firstUpcomingEntry.track?.title || 'track'})`,
                icon: <SwapIcon />,
                onSelect: () => onSwapUpcoming(firstUpcomingEntry.uid, track),
              });
            }
            if (onAddToPlaylist) {
              menuItems.push({
                id: 'add-playlist',
                label: addToPlaylistLabel,
                icon: <ListPlusIcon width={14} height={14} />,
                onSelect: () => onAddToPlaylist(track),
              });
            }
            if (onOpenCredits) {
              menuItems.push({
                id: 'credits',
                label: 'Song credits',
                icon: <CreditsIcon />,
                onSelect: () => onOpenCredits(track),
              });
            }
            menuItems.push({
              id: 'dismiss',
              label: 'Dismiss suggestion',
              icon: <CloseIcon width={13} height={13} />,
              onSelect: () => handleDismiss(track),
            });

            return (
              <article key={key} className="media-card suggestion-card">
                <div className="media-card-art">
                  <TrackArtwork src={artSrc} title={track.title} artists={artists} size={160} />
                  <button
                    type="button"
                    className="card-play-fab"
                    onClick={() => onPlayTrack?.(track)}
                    aria-label={`Play ${track.title}`}
                    title="Play"
                  >
                    <PlayIcon width={16} height={16} />
                  </button>
                </div>
                <div className="flex items-start justify-between gap-1 min-w-0">
                  <div className="min-w-0">
                    <h3 className="media-card-title">{track.title}</h3>
                    <p className="media-card-sub">
                      {artists || 'Unknown artist'}
                      {durationText ? ` · ${durationText}` : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-0.5 shrink-0">
                    <LikeButton
                      track={track}
                      authToken={token}
                      onRequireAuth={onRequireAuth}
                      onError={onLikeError}
                      size={14}
                    />
                    <ContextMenu label={`More actions for ${track.title}`} items={menuItems} />
                  </div>
                </div>
                {(reasons.length > 0 || item.is_familiar_fallback || (surface === 'artist' && item.relation === 'same_artist' && seedArtistName)) && (
                  <div className="rec-reason-row">
                    {item.is_familiar_fallback && (
                      <span className="badge badge-demo">Familiar pick</span>
                    )}
                    {!item.is_familiar_fallback && surface === 'artist' && item.relation === 'same_artist' && seedArtistName && (
                      <span className="badge badge-muted">More from {seedArtistName}</span>
                    )}
                    {reasons.slice(0, 2).map((reason, rIdx) => (
                      <span key={`${reason.kind || 'reason'}:${rIdx}`} className="badge badge-muted">
                        {reason.label}
                      </span>
                    ))}
                  </div>
                )}
                {stats && (
                  <div className="mt-1">
                    <TrackStatsBadge stats={stats} compact />
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
