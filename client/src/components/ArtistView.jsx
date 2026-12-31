import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchCatalogEntityTracks } from '../api';
import TrackArtwork from './ui/TrackArtwork';
import ProviderMark from './ui/ProviderMark';
import ContextMenu from './ui/ContextMenu';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import {
  AlbumIcon,
  AlertIcon,
  ArrowLeftIcon,
  ExternalIcon,
  ListPlusIcon,
  PlayIcon,
  QueueIcon,
  SignalBars,
} from './ui/Icons';
import { displayArtists, formatCount, formatDuration, formatMilliseconds, isDbTrue } from '../lib/format';
import { getTrackKey } from '../lib/queue';
import { buildStatsKey } from '../lib/listeningOccurrence';
import { likesStore } from '../lib/likes';

function entityKicker(entity) {
  if (!entity) return 'Artist discography';
  if (entity.kind === 'channel') return 'YouTube channel';
  if (entity.kind === 'album') return entity.provider ? `${entity.provider} album` : 'Album';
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

export default function ArtistView({
  artist,
  entity = null,
  activeTrack,
  onPlayTrack,
  onPlayAll,
  onPlayNext,
  onAddToQueue,
  onOpenCredits,
  onOpenEntity,
  onTracksLoaded,
  onBack,
  authToken = '',
  onRequireAuth,
  onLikeError,
  statsByKey = {},
}) {
  const [entityData, setEntityData] = useState(null);
  const [entityTracks, setEntityTracks] = useState([]);
  const [entityAlbums, setEntityAlbums] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [availability, setAvailability] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const abortRef = useRef(null);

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
      setEntityData(res?.entity || entity);
      setAvailability(res?.availability || null);
      setEntityAlbums(Array.isArray(res?.albums) ? res.albums : []);
      setNextCursor(res?.next_cursor || null);
      setEntityTracks((prev) => {
        if (!append) return incoming;
        const seen = new Set(prev.map((t) => getTrackKey(t)));
        return [...prev, ...incoming.filter((t) => !seen.has(getTrackKey(t)))];
      });
      if (authToken && incoming.length) {
        likesStore.hydrateFromTracks(incoming, authToken);
      }
      if (incoming.length) {
        onTracksLoaded?.(incoming);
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
    if (!hasRemoteEntity) {
      setEntityData(null);
      setEntityTracks([]);
      setEntityAlbums([]);
      setNextCursor(null);
      setAvailability(null);
      setLoading(false);
      setLoadingMore(false);
      setError('');
      return undefined;
    }
    loadEntityPage({ cursor: '', append: false });
    return () => abortRef.current?.abort();
  }, [entityKey, hasRemoteEntity, loadEntityPage]);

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
  const displayArtwork = resolvedEntity ? resolvedEntity.artwork_url : artist.artwork_url;
  const displayTracks = hasRemoteEntity ? entityTracks : artist.tracks;
  const displaySubtitle = resolvedEntity
    ? [
        resolvedEntity.artist || (Array.isArray(resolvedEntity.artists) ? resolvedEntity.artists.join(', ') : ''),
        `${formatCount(displayTracks.length)} track${displayTracks.length === 1 ? '' : 's'} loaded`,
        entityAlbums.length > 0 ? `${entityAlbums.length} album${entityAlbums.length === 1 ? '' : 's'}` : '',
      ].filter(Boolean).join(' · ')
    : `${formatCount(artist.trackCount)} track${artist.trackCount === 1 ? '' : 's'}${artist.albums.length > 0 ? ` · ${artist.albums.length} album${artist.albums.length === 1 ? '' : 's'}` : ''}`;

  const canonicalUrl = resolvedEntity?.canonical_url || null;
  const isCircle = resolvedEntity ? resolvedEntity.kind !== 'album' : true;
  const availabilityProblem = availability && availability.status && availability.status !== 'available' && availability.status !== 'ok';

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
            <div className="state-block" role="status" aria-live="polite">
              <span className="spinner" aria-hidden="true" />
              <p className="state-text">Loading tracks…</p>
            </div>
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

          {displayTracks.length > 0 && (
            <div className="track-table-wrap">
              <ol aria-label={`Tracks for ${displayName}`}>
                {displayTracks.map((track, idx) => {
                  const isActive = activeKey && getTrackKey(track) === activeKey;
                  const isLive = track._kind === 'live';
                  const artistsText = displayArtists(track.artists);
                  const statsKey = buildStatsKey(track);
                  const stats = statsKey ? statsByKey[statsKey] : null;
                  const durationLabel = isLive && track.duration_ms
                    ? formatMilliseconds(track.duration_ms)
                    : (track.duration_seconds ? formatDuration(track.duration_seconds) : 'Live');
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
            <section className="search-entity-section mt-6" aria-label="Albums">
              <h2 className="search-entity-heading">Albums</h2>
              <div className="search-entity-row">
                {entityAlbums.map((album, idx) => {
                  const albumTitle = album.title || album.name || 'Untitled album';
                  const albumProvider = album.provider || resolvedEntity?.provider || 'Local';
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
                          {album.release_date || albumProvider}
                          {album.track_count ? ` · ${formatCount(album.track_count)} track${Number(album.track_count) === 1 ? '' : 's'}` : ''}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      </div>
    </section>
  );
}
