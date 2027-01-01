import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { fetchCatalogEntityTracks } from '../api';
import TrackArtwork from './ui/TrackArtwork';
import ProviderMark from './ui/ProviderMark';
import ContextMenu from './ui/ContextMenu';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import SuggestionShelf from './SuggestionShelf';
import {
  AlbumIcon,
  AlertIcon,
  ArrowLeftIcon,
  ExternalIcon,
  ListPlusIcon,
  PlayIcon,
  PlusIcon,
  QueueIcon,
  SignalBars,
} from './ui/Icons';
import { displayArtists, formatCatalogDuration, formatCatalogMilliseconds, formatCount, isDbTrue } from '../lib/format';
import { getTrackKey } from '../lib/queue';
import { buildStatsKey } from '../lib/listeningOccurrence';
import { classifySuggestionMix } from '../lib/suggestions';
import { likesStore } from '../lib/likes';

const RELEASE_GROUP_LABELS = {
  album: 'Album',
  single: 'Single',
  appears_on: 'Appears on',
  compilation: 'Compilation',
};

function formatReleaseGroup(group) {
  if (!group) return '';
  const key = String(group).toLowerCase();
  return RELEASE_GROUP_LABELS[key] || '';
}

function entityKicker(entity) {
  if (!entity) return 'Artist discography';
  if (entity.catalog_kind === 'channel_videos' || entity.kind === 'channel') return 'YouTube channel videos';
  if (entity.kind === 'album') return entity.provider ? `${entity.provider} album` : 'Album';
  if (entity.catalog_kind === 'local_catalog') return 'Local artist catalog';
  return entity.provider ? `${entity.provider} artist` : 'Artist discography';
}

function normalizeTrackItem(item, defaultProvider = '') {
  if (!item) return null;
  const isLive = item._kind === 'live' || (item.master_track_id == null && Boolean(item.external_id || item.provider));
  return {
    ...item,
    _kind: isLive ? 'live' : 'local',
    provider: item.provider || defaultProvider || undefined,
    artists: Array.isArray(item.artists) ? item.artists.join(', ') : item.artists,
  };
}

function ArtistTracksSkeleton() {
  return (
    <div className="track-table-wrap" aria-hidden="true">
      {[0, 1, 2, 3, 4, 5].map((rowIdx) => (
        <div key={rowIdx} className="track-row playlist-split-row">
          <div className="track-index-cell">
            <span className="skeleton" style={{ width: '1rem', height: '0.75rem' }} />
          </div>
          <div className="track-main">
            <span className="skeleton" style={{ width: '40px', height: '40px', borderRadius: '6px', flexShrink: 0 }} />
            <div className="min-w-0 flex-1 flex flex-col gap-1.5">
              <span className="skeleton skeleton-line" style={{ width: `${52 + (rowIdx % 3) * 12}%`, height: '0.72rem' }} />
              <span className="skeleton skeleton-line" style={{ width: `${34 + (rowIdx % 2) * 15}%` }} />
            </div>
          </div>
          <span className="skeleton" style={{ width: '2.2rem', height: '0.65rem', justifySelf: 'end' }} />
          <span className="skeleton" style={{ width: '2.6rem', height: '1.5rem', borderRadius: '999px', justifySelf: 'end' }} />
        </div>
      ))}
    </div>
  );
}

export default function ArtistView({
  artist,
  entity = null,
  resolutionStatus = '',
  resolutionReason = '',
  activeTrack,
  onPlayTrack,
  onPlayAll,
  onPlayNext,
  onAddToQueue,
  onSaveToLibrary,
  onOpenCredits,
  onOpenEntity,
  onTracksLoaded,
  onBack,
  authToken = '',
  accountScope = '',
  onRequireAuth,
  onLikeError,
  statsByKey = {},
  queueTracks = [],
  queueRevision = 0,
  onRegisterVisibleTracks,
}) {
  const reduceMotion = useReducedMotion();
  const [entityData, setEntityData] = useState(null);
  const [entityTracks, setEntityTracks] = useState([]);
  const [entityTopTracks, setEntityTopTracks] = useState([]);
  const [entityAlbums, setEntityAlbums] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [availability, setAvailability] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [sortOrder, setSortOrder] = useState('release'); // 'release' | 'played' | 'unplayed'
  const [suggestionMix, setSuggestionMix] = useState({ mode: 'empty', similarCount: 0, sameArtistCount: 0, familiarFallbackCount: 0 });
  const abortRef = useRef(null);
  const hadLoadingByKeyRef = useRef(new Map());
  const activeArtistNameRef = useRef('');

  const handleArtistSuggestionsChange = useCallback((items, meta) => {
    const artistLabel = activeArtistNameRef.current || '';
    const rawMix = meta?.resultMix;
    if (Array.isArray(items) && items.length > 0) {
      setSuggestionMix(classifySuggestionMix(items, artistLabel));
      return;
    }
    if (rawMix && typeof rawMix === 'object') {
      const similarCount = Number(rawMix.similarCount ?? rawMix.similar_count ?? rawMix.similar_artist_count ?? 0) || 0;
      const sameArtistCount = Number(rawMix.sameArtistCount ?? rawMix.same_artist_count ?? 0) || 0;
      const familiarFallbackCount = Number(rawMix.familiarFallbackCount ?? rawMix.familiar_fallback_count ?? 0) || 0;
      const mode = rawMix.mode || 'empty';
      setSuggestionMix({ mode, similarCount, sameArtistCount, familiarFallbackCount });
      return;
    }
    setSuggestionMix({ mode: 'empty', similarCount: 0, sameArtistCount: 0, familiarFallbackCount: 0 });
  }, []);

  const entityKey = entity
    ? `${entity.provider || 'Local'}:${entity.kind || 'artist'}:${entity.external_id || entity.id || entity.name || entity.title || ''}`
    : '';
  const hasRemoteEntity = Boolean(entity && entity.provider && (entity.external_id || entity.id));

  const loadEntityPage = useCallback(async ({ cursor = '', append = false } = {}) => {
    if (!hasRemoteEntity) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const provider = entity.provider;
    const kind = entity.kind || 'artist';
    const id = entity.external_id || entity.id;

    if (append) setLoadingMore(true);
    else {
      hadLoadingByKeyRef.current.set(entityKey, true);
      setLoading(true);
      setError('');
    }

    try {
      const res = await fetchCatalogEntityTracks(
        provider,
        kind,
        id,
        { limit: 20, cursor },
        authToken,
        controller.signal
      );
      if (controller.signal.aborted) return;
      const incoming = (res?.tracks || [])
        .map((t) => normalizeTrackItem(t, provider))
        .filter(Boolean);
      const incomingTop = Array.isArray(res?.top_tracks)
        ? res.top_tracks.map((t) => normalizeTrackItem(t, provider)).filter(Boolean)
        : [];
      setEntityData(res?.entity || entity);
      setAvailability(res?.availability || null);
      if (!append) setEntityTopTracks(incomingTop);
      setEntityAlbums(Array.isArray(res?.albums) ? res.albums : []);
      setNextCursor(res?.next_cursor || null);
      setEntityTracks((prev) => {
        const seen = new Set(prev.map((t) => getTrackKey(t)));
        if (!append) seen.clear();
        const distinct = incoming.filter((t) => {
          if (seen.has(getTrackKey(t))) return false;
          seen.add(getTrackKey(t));
          return true;
        });
        return append ? [...prev, ...distinct] : distinct;
      });
      const toHydrate = append ? incoming : [...incomingTop, ...incoming];
      if (authToken && toHydrate.length) {
        likesStore.hydrateFromTracks(toHydrate, authToken);
      }
      if (toHydrate.length) {
        onTracksLoaded?.(toHydrate);
      }
    } catch (err) {
      if (err?.name !== 'AbortError' && !controller.signal.aborted) {
        setError(err?.message || 'Could not load tracks for this item.');
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [hasRemoteEntity, entity, authToken, onTracksLoaded]);

  useEffect(() => {
    setSuggestionMix({ mode: 'empty', similarCount: 0, sameArtistCount: 0, familiarFallbackCount: 0 });
  }, [entityKey, artist?.name]);

  useEffect(() => {
    if (!hasRemoteEntity) {
      setEntityData(null);
      setEntityTracks([]);
      setEntityTopTracks([]);
      setEntityAlbums([]);
      setNextCursor(null);
      setAvailability(null);
      setLoading(false);
      setLoadingMore(false);
      setError('');
      setSortOrder('release');
      return undefined;
    }
    setSortOrder('release');
    loadEntityPage({ cursor: '', append: false });
    return () => abortRef.current?.abort();
  }, [entityKey, hasRemoteEntity, loadEntityPage]);

  const rawDisplayTracks = hasRemoteEntity ? entityTracks : (artist?.tracks || []);
  const hasPlayedAnnotations = useMemo(
    () => rawDisplayTracks.some((t) => t?.played === true),
    [rawDisplayTracks]
  );
  const sortedTracks = useMemo(() => {
    if (sortOrder === 'release') return rawDisplayTracks;
    return rawDisplayTracks
      .map((track, idx) => ({ track, idx }))
      .sort((a, b) => {
        const ap = a.track?.played === true ? 1 : 0;
        const bp = b.track?.played === true ? 1 : 0;
        if (ap !== bp) return sortOrder === 'played' ? bp - ap : ap - bp;
        return a.idx - b.idx;
      })
      .map((entry) => entry.track);
  }, [rawDisplayTracks, sortOrder]);

  if (!hasRemoteEntity && !artist) {
    return (
      <div className="center-inner">
        <div className="state-block">
          <h1 className="state-title">Artist not found</h1>
          <p className="state-text">Choose an artist from Home, Search, or your Library to explore their tracks.</p>
          <div className="state-actions">
            <button type="button" onClick={onBack} className="btn btn-primary btn-sm">
              Back
            </button>
          </div>
        </div>
      </div>
    );
  }

  const activeKey = getTrackKey(activeTrack);
  const resolvedEntity = hasRemoteEntity ? (entityData || entity) : null;
  const displayName = resolvedEntity
    ? (resolvedEntity.name || resolvedEntity.title || 'Unknown')
    : artist.name;
  activeArtistNameRef.current = displayName;
  const displayArtwork = resolvedEntity ? resolvedEntity.artwork_url : artist.artwork_url;
  const displayTracks = sortedTracks;
  const displaySubtitle = resolvedEntity
    ? [
        resolvedEntity.artist || (Array.isArray(resolvedEntity.artists) ? resolvedEntity.artists.join(', ') : ''),
        `${formatCount(rawDisplayTracks.length)} track${rawDisplayTracks.length === 1 ? '' : 's'} loaded`,
        entityAlbums.length > 0 ? `${entityAlbums.length} release${entityAlbums.length === 1 ? '' : 's'}` : '',
      ].filter(Boolean).join(' · ')
    : `${formatCount(artist.trackCount)} track${artist.trackCount === 1 ? '' : 's'}${artist.albums.length > 0 ? ` · ${artist.albums.length} album${artist.albums.length === 1 ? '' : 's'}` : ''}`;

  const canonicalUrl = resolvedEntity?.canonical_url || null;
  const isCircle = resolvedEntity ? resolvedEntity.kind !== 'album' : true;
  const isChannelVideos = resolvedEntity?.catalog_kind === 'channel_videos' || resolvedEntity?.kind === 'channel';
  const availabilityProblem = availability && availability.status && availability.status !== 'available' && availability.status !== 'ok';
  const showResolutionNotice = Boolean(
    resolutionStatus && ['local_only', 'ambiguous', 'not_found'].includes(resolutionStatus)
  );

  return (
    <section aria-labelledby="artist-discography-title" className="center-inner playlist-hero-wash">
      <div className="mb-3">
        <button type="button" onClick={onBack} className="btn btn-ghost btn-sm">
          <ArrowLeftIcon />
          Back
        </button>
      </div>

      <div className="playlist-split">
        <aside className="playlist-split-aside">
          <TrackArtwork
            src={displayArtwork}
            title={displayName}
            artists={!resolvedEntity ? artist.genres.join(', ') : (resolvedEntity.artist || resolvedEntity.provider || '')}
            size={200}
            circle={isCircle}
            className="shadow-art"
          />
          <p className="view-kicker mt-3">{entityKicker(resolvedEntity)}</p>
          <h1 id="artist-discography-title" className="view-title break-anywhere">
            {displayName}
          </h1>
          <p className="view-sub">{displaySubtitle}</p>
          {resolvedEntity?.provider && (
            <div className="mt-2">
              <ProviderMark platform={resolvedEntity.provider} />
            </div>
          )}
          {!resolvedEntity && artist.genres.length > 0 && (
            <div className="flex flex-wrap justify-center gap-1.5 mt-2">
              {artist.genres.map((g) => (
                <span key={g} className="badge badge-muted">{g}</span>
              ))}
            </div>
          )}
          <div className="playlist-split-actions">
            <button
              type="button"
              onClick={() => onPlayAll(displayTracks)}
              disabled={loading || displayTracks.length === 0}
              className="play-all-circle"
            >
              <PlayIcon width={15} height={15} />
              Play all
            </button>
            {canonicalUrl && (
              <a
                href={canonicalUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-secondary btn-sm"
              >
                Open on {resolvedEntity.provider || 'provider'}
                <ExternalIcon />
              </a>
            )}
          </div>
        </aside>

        <div className="playlist-split-main">
          {showResolutionNotice && (
            <div className="alert alert-info mb-3" role="status">
              <strong>
                {resolutionStatus === 'ambiguous'
                  ? 'Multiple matches found:'
                  : resolutionStatus === 'not_found'
                    ? 'Provider profile unavailable:'
                    : 'Local catalog:'}
              </strong>{' '}
              {resolutionReason || 'Showing matching tracks from your OmniStream library.'}
            </div>
          )}

          {isChannelVideos && (
            <div className="alert alert-info mb-3" role="status">
              Showing videos published by this YouTube channel. Uploads may include live performances, mixes, or clips rather than a curated studio discography.
            </div>
          )}

          {availabilityProblem && (
            <div className="alert alert-warn mb-3" role="status">
              <strong>{availability.status.replace(/_/g, ' ')}:</strong>{' '}
              {availability.reason || availability.recovery || 'Provider data is temporarily limited.'}
              {availability.retry_after_seconds ? ` Retry after ${availability.retry_after_seconds}s.` : ''}
            </div>
          )}

          {error && (
            <div className="alert alert-error mb-3 flex flex-wrap items-center justify-between gap-2" role="alert">
              <span className="flex items-center gap-1.5">
                <AlertIcon width={15} height={15} />
                {error}
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => loadEntityPage({ cursor: '', append: false })}
              >
                Retry
              </button>
            </div>
          )}

          {loading && displayTracks.length === 0 && (
            <>
              <p className="visually-hidden" role="status" aria-live="polite">
                Loading tracks…
              </p>
              <ArtistTracksSkeleton />
            </>
          )}

          {!loading && displayTracks.length === 0 && !error && (
            <div className="state-block">
              <h2 className="state-title">No tracks available</h2>
              <p className="state-text">
                {availabilityProblem
                  ? (availability.recovery || 'Try again later or open this item on its provider.')
                  : 'No tracks were returned for this item.'}
              </p>
              {canonicalUrl && (
                <a
                  href={canonicalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn btn-secondary btn-sm mt-2"
                >
                  Open on {resolvedEntity?.provider || 'provider'}
                  <ExternalIcon />
                </a>
              )}
            </div>
          )}

          {entityTopTracks.length > 0 && (
            <section className="mb-5" aria-label={`Top tracks for ${displayName}`}>
              <h2 className="search-entity-heading mb-2">Top tracks</h2>
              <div className="track-table-wrap">
                <ol aria-label={`Top tracks for ${displayName}`}>
                  {entityTopTracks.map((track, idx) => {
                    const isActive = activeKey && getTrackKey(track) === activeKey;
                    const isLive = track._kind === 'live';
                    const artistsText = displayArtists(track.artists);
                    const durationLabel = isLive
                      ? formatCatalogMilliseconds(track.duration_ms, '—')
                      : formatCatalogDuration(track.duration_seconds, '—');
                    return (
                      <li
                        key={`top-${getTrackKey(track)}-${idx}`}
                        className={`track-row playlist-split-row ${isActive ? 'is-active' : ''}`}
                      >
                        <div className="track-index-cell">
                          {isActive ? (
                            <SignalBars />
                          ) : (
                            <span className="track-index" aria-hidden="true">{idx + 1}</span>
                          )}
                          <button
                            type="button"
                            onClick={() => onPlayTrack(track)}
                            className="track-hover-play"
                            aria-label={`Play ${track.title}`}
                          >
                            <PlayIcon />
                          </button>
                        </div>

                        <div className="track-main">
                          <TrackArtwork
                            src={isLive ? track.artwork_url : track.cover_art_url}
                            title={track.title}
                            artists={artistsText}
                            size={40}
                            active={isActive}
                          />
                          <div className="min-w-0">
                            <div className="track-title-line">
                              <button
                                type="button"
                                onClick={() => onPlayTrack(track)}
                                className="track-title-btn"
                              >
                                {track.title}
                              </button>
                              {track.played === true && (
                                <span className="badge badge-muted">Played</span>
                              )}
                              {isLive && track.provider && (
                                <span className="badge badge-signal">{track.provider}</span>
                              )}
                            </div>
                            <p className="track-sub">{track.album_title || artistsText}</p>
                          </div>
                        </div>

                        <span className="track-time">{durationLabel}</span>

                        <div className="flex items-center justify-end gap-0.5">
                          <LikeButton
                            track={track}
                            authToken={authToken}
                            onRequireAuth={onRequireAuth}
                            onError={onLikeError}
                          />
                          <ContextMenu
                            label={`Actions for ${track.title}`}
                            items={[
                              {
                                id: 'play',
                                label: 'Play now',
                                icon: <PlayIcon width={13} height={13} />,
                                onSelect: () => onPlayTrack(track),
                              },
                              {
                                id: 'play-next',
                                label: 'Play next',
                                icon: <QueueIcon width={14} height={14} />,
                                onSelect: () => onPlayNext(track),
                              },
                              {
                                id: 'add-queue',
                                label: 'Add to queue',
                                icon: <ListPlusIcon width={14} height={14} />,
                                onSelect: () => onAddToQueue(track),
                              },
                              ...(isLive && onSaveToLibrary ? [{
                                id: 'save',
                                label: 'Save to Library',
                                icon: <PlusIcon width={14} height={14} />,
                                onSelect: () => onSaveToLibrary(track),
                              }] : []),
                              ...(onOpenCredits ? [{
                                id: 'credits',
                                label: 'Song credits',
                                icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>,
                                onSelect: () => onOpenCredits(track),
                              }] : []),
                            ]}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ol>
              </div>
            </section>
          )}

          {displayTracks.length > 0 && (
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <h2 className="search-entity-heading">
                  {isChannelVideos ? 'Channel videos' : 'Tracks'}
                </h2>
                {hasPlayedAnnotations && (
                  <div className="flex items-center gap-1.5">
                    <label htmlFor="artist-track-sort" className="text-xs text-muted">Sort</label>
                    <select
                      id="artist-track-sort"
                      className="field charts-select"
                      style={{ width: 'auto' }}
                      value={sortOrder}
                      onChange={(e) => setSortOrder(e.target.value)}
                    >
                      <option value="release">Release order</option>
                      <option value="played">Played first</option>
                      <option value="unplayed">Unplayed first</option>
                    </select>
                  </div>
                )}
              </div>
            <div
              key={hasRemoteEntity ? `remote-${entityKey}` : `local-${artist?.name || 'artist'}`}
              className={`track-table-wrap${hasRemoteEntity && hadLoadingByKeyRef.current.get(entityKey) && !loading && !reduceMotion ? ' is-ready-fade' : ''}`}
            >
              <ol aria-label={`Tracks for ${displayName}`}>
                {displayTracks.map((track, idx) => {
                  const isActive = activeKey && getTrackKey(track) === activeKey;
                  const isLive = track._kind === 'live';
                  const artistsText = displayArtists(track.artists);
                  const statsKey = buildStatsKey(track);
                  const stats = statsKey ? statsByKey[statsKey] : null;
                  const durationLabel = isLive
                    ? formatCatalogMilliseconds(track.duration_ms, '—')
                    : formatCatalogDuration(track.duration_seconds, '—');
                  return (
                    <li
                      key={`${getTrackKey(track)}-${idx}`}
                      className={`track-row playlist-split-row ${isActive ? 'is-active' : ''}`}
                    >
                      <div className="track-index-cell">
                        {isActive ? (
                          <SignalBars />
                        ) : (
                          <span className="track-index" aria-hidden="true">
                            {idx + 1}
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => onPlayTrack(track)}
                          className="track-hover-play"
                          aria-label={`Play ${track.title}`}
                        >
                          <PlayIcon />
                        </button>
                      </div>

                      <div className="track-main">
                        <TrackArtwork
                          src={isLive ? track.artwork_url : track.cover_art_url}
                          title={track.title}
                          artists={artistsText}
                          size={40}
                          active={isActive}
                        />
                        <div className="min-w-0">
                          <div className="track-title-line">
                            <button
                              type="button"
                              onClick={() => onPlayTrack(track)}
                              className="track-title-btn"
                            >
                              {track.title}
                            </button>
                            {track.played === true && (
                              <span className="badge badge-muted">Played</span>
                            )}
                            {isLive && track.provider && (
                              <span className="badge badge-signal">{track.provider}</span>
                            )}
                            {isDbTrue(track.is_demo) && (
                              <span className="badge badge-demo">Demo</span>
                            )}
                          </div>
                          <p className="track-sub">
                            {track.album_title || track.genre_name || artistsText}
                          </p>
                          {stats && (
                            <div className="mt-1">
                              <TrackStatsBadge stats={stats} compact />
                            </div>
                          )}
                        </div>
                      </div>

                      <span className="track-time">{durationLabel}</span>

                      <div className="flex items-center justify-end gap-0.5">
                        <LikeButton
                          track={track}
                          authToken={authToken}
                          onRequireAuth={onRequireAuth}
                          onError={onLikeError}
                        />
                        <ContextMenu
                          label={`Actions for ${track.title}`}
                          items={[
                            {
                              id: 'play',
                              label: 'Play now',
                              icon: <PlayIcon width={13} height={13} />,
                              onSelect: () => onPlayTrack(track),
                            },
                            {
                              id: 'play-next',
                              label: 'Play next',
                              icon: <QueueIcon width={14} height={14} />,
                              onSelect: () => onPlayNext(track),
                            },
                            {
                              id: 'add-queue',
                              label: 'Add to queue',
                              icon: <ListPlusIcon width={14} height={14} />,
                              onSelect: () => onAddToQueue(track),
                            },
                            ...(isLive && onSaveToLibrary ? [{
                              id: 'save',
                              label: 'Save to Library',
                              icon: <PlusIcon width={14} height={14} />,
                              onSelect: () => onSaveToLibrary(track),
                            }] : []),
                            ...(onOpenCredits ? [{
                              id: 'credits',
                              label: 'Song credits',
                              icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>,
                              onSelect: () => onOpenCredits(track),
                            }] : []),
                          ]}
                        />
                      </div>
                    </li>
                  );
                })}
              </ol>
            </div>
            </div>
          )}

          {nextCursor && (
            <div className="flex justify-center mt-5">
              <button
                type="button"
                className="btn btn-secondary"
                disabled={loadingMore}
                onClick={() => loadEntityPage({ cursor: nextCursor, append: true })}
              >
                {loadingMore && <span className="spinner" aria-hidden="true" />}
                {loadingMore ? 'Loading more…' : 'Load more tracks'}
              </button>
            </div>
          )}

          {entityAlbums.length > 0 && (
            <section className="search-entity-section mt-6" aria-label="Releases">
              <h2 className="search-entity-heading">Releases</h2>
              <div className="search-entity-row">
                {entityAlbums.map((album, idx) => {
                  const albumTitle = album.title || album.name || 'Untitled album';
                  const albumProvider = album.provider || resolvedEntity?.provider || 'Local';
                  const groupLabel = formatReleaseGroup(album.release_group);
                  const albumPayload = {
                    ...album,
                    kind: 'album',
                    title: albumTitle,
                    provider: albumProvider,
                    artist: album.artist || displayName,
                  };
                  return (
                    <button
                      key={album.key || `${albumProvider}:album:${album.external_id || albumTitle}:${idx}`}
                      type="button"
                      className="search-entity-card"
                      onClick={() => onOpenEntity?.(albumPayload)}
                    >
                      {album.artwork_url ? (
                        <TrackArtwork src={album.artwork_url} title={albumTitle} artists={albumPayload.artist} size={40} />
                      ) : (
                        <span className="search-entity-icon" aria-hidden="true">
                          <AlbumIcon width={18} height={18} />
                        </span>
                      )}
                      <span className="min-w-0 flex-1 text-left">
                        <span className="block truncate text-sm font-semibold">{albumTitle}</span>
                        <span className="block truncate text-xs text-muted">
                          {[groupLabel, album.release_date || albumProvider, album.track_count ? `${formatCount(album.track_count)} track${Number(album.track_count) === 1 ? '' : 's'}` : '']
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          <SuggestionShelf
            surface="artist"
            seed={rawDisplayTracks[0] || null}
            seedExtra={{
              artist_name: displayName,
              provider: resolvedEntity?.provider || '',
              external_id: resolvedEntity?.external_id || resolvedEntity?.id || '',
              genre_name: rawDisplayTracks[0]?.genre_name || (!resolvedEntity ? artist?.genres?.[0] : '') || '',
            }}
            excludeTracks={[...rawDisplayTracks, ...queueTracks]}
            queueTracks={queueTracks}
            limit={10}
            variant="grid"
            title={
              suggestionMix.similarCount > 0
                ? `More like ${displayName}`
                : suggestionMix.sameArtistCount > 0
                  ? `More from ${displayName}`
                  : suggestionMix.familiarFallbackCount > 0
                    ? 'Familiar picks'
                    : `More like ${displayName}`
            }
            subtitle={
              suggestionMix.similarCount > 0
                ? (suggestionMix.sameArtistCount > 0
                    ? 'Similar artists and more from this artist'
                    : 'Contextual tracks inspired by this artist')
                : suggestionMix.sameArtistCount > 0
                  ? 'Additional tracks from this artist'
                  : suggestionMix.familiarFallbackCount > 0
                    ? 'Fallback picks from your listening profile'
                    : 'Contextual tracks inspired by this artist'
            }
            token={authToken}
            accountScope={accountScope}
            queueRevision={queueRevision}
            statsByKey={statsByKey}
            onRegisterVisibleTracks={onRegisterVisibleTracks}
            onSuggestionsChange={handleArtistSuggestionsChange}
            onPlayTrack={onPlayTrack}
            onPlayNext={onPlayNext}
            onAddToQueue={onAddToQueue}
            onOpenCredits={onOpenCredits}
            onRequireAuth={onRequireAuth}
            onLikeError={onLikeError}
          />
        </div>
      </div>
    </section>
  );
}
