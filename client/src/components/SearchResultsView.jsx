import { useMemo, useState } from 'react';
import SearchBar from './SearchBar';
import ProviderMark from './ui/ProviderMark';
import TrackArtwork from './ui/TrackArtwork';
import ContextMenu from './ui/ContextMenu';
import LikeButton from './ui/LikeButton';
import TrackStatsBadge from './ui/TrackStatsBadge';
import SuggestionShelf from './SuggestionShelf';
import { AlbumIcon, ArtistIcon, ListPlusIcon, PlayIcon, QueueIcon, SearchIcon } from './ui/Icons';
import { formatCatalogDuration, formatCatalogMilliseconds, formatCount } from '../lib/format';
import { buildStatsKey } from '../lib/listeningOccurrence';

const TABS = [
  { key: 'all', label: 'All' },
  { key: 'local', label: 'Library' },
  { key: 'Spotify', label: 'Spotify' },
  { key: 'YouTube', label: 'YouTube' },
  { key: 'SoundCloud', label: 'SoundCloud' },
];

export default function SearchResultsView({
  searchState,
  onSubmitSearch,
  onOpenEntity,
  onLoadMore,
  loadingMore = false,
  onPlayTrack,
  onPlayNext,
  onAddToQueue,
  onOpenCredits,
  onRequestAddToPlaylist,
  onSaveToLibrary,
  onFocusSearch,
  token = '',
  userId = null,
  accountScope = '',
  onRequireAuth,
  onLikeError,
  statsByKey = {},
  queueTracks = [],
  queueRevision = 0,
  onRegisterVisibleTracks,
}) {
  const [providerTab, setProviderTab] = useState('all');
  const {
    query,
    local_results = [],
    provider_results = [],
    groups = [],
    artist_results = [],
    album_results = [],
    channel_results = [],
    next_page_token = null,
    provider_status = {},
    loading,
    error,
  } = searchState;

  const hasGroups = Array.isArray(groups) && groups.length > 0;

  const displayRows = useMemo(() => {
    if (hasGroups) {
      return groups
        .filter((group) => {
          const sources = group.sources || [];
          const primary = group.track;
          if (providerTab === 'all') return true;
          if (providerTab === 'local') {
            return primary?._kind !== 'live' || sources.some((s) => (s?.provider || s?.platform) === 'Local_Upload' || s?.source_scope === 'local' || s?.source_scope === 'local_upload' || s?.source_type === 'local');
          }
          return (
            primary?.provider === providerTab ||
            sources.some((s) => (s?.provider || s?.platform) === providerTab)
          );
        })
        .map((group) => ({
          key: group.key,
          track: group.track,
          sources: group.sources || [],
        }));
    }
    const items =
      providerTab === 'all'
        ? [...local_results, ...provider_results]
        : providerTab === 'local'
          ? local_results
          : provider_results.filter((item) => item.provider === providerTab);
    return items.map((item) => ({
      key: item._kind === 'live' ? `${item.provider}:${item.external_id}` : `local:${item.master_track_id}`,
      track: item,
      sources: item._kind === 'live' ? [{ platform: item.provider, external_id: item.external_id, playable: item.playable }] : [],
    }));
  }, [hasGroups, groups, local_results, provider_results, providerTab]);

  const statusEntries = Object.entries(provider_status).filter(
    ([, status]) => status && status.status !== 'ok'
  );

  return (
    <section aria-labelledby={query ? 'search-results-title' : undefined} className="center-inner">
      <div className="mb-4 md:hidden">
        <SearchBar
          onSelectTrack={onPlayTrack}
          onPlayNext={onPlayNext}
          onAddToQueue={onAddToQueue}
          onOpenCredits={onOpenCredits}
          onRequestAddToPlaylist={onRequestAddToPlaylist}
          onSaveToLibrary={onSaveToLibrary}
          onSubmitSearch={onSubmitSearch}
          token={token}
          userId={userId}
          inputId="omni-search-mobile"
          initialQuery={query}
          inSearchView
          skipInitialSearch
        />
      </div>

      {!query ? (
        <>
          <div className="state-block">
            <span className="state-icon">
              <SearchIcon />
            </span>
            <h1 className="state-title">Search across OmniStream</h1>
            <p className="state-text">
              Find tracks in your library and across Spotify, YouTube, and SoundCloud.
            </p>
            <div className="state-actions hidden md:flex">
              <button type="button" onClick={onFocusSearch} className="btn btn-primary btn-sm">
                Focus search
              </button>
            </div>
          </div>
          <SuggestionShelf
            surface="search"
            excludeTracks={queueTracks}
            queueTracks={queueTracks}
            limit={12}
            variant="grid"
            title="Discover something new"
            subtitle="Jump into fresh tracks across providers before you even type"
            token={token}
            accountScope={accountScope}
            queueRevision={queueRevision}
            statsByKey={statsByKey}
            onRegisterVisibleTracks={onRegisterVisibleTracks}
            onPlayTrack={onPlayTrack}
            onPlayNext={onPlayNext}
            onAddToQueue={onAddToQueue}
            onAddToPlaylist={onRequestAddToPlaylist}
            onOpenCredits={onOpenCredits}
            onRequireAuth={onRequireAuth}
            onLikeError={onLikeError}
          />
        </>
      ) : (
        <>
          <header className="view-header">
            <div className="min-w-0">
              <p className="view-kicker">Cross-platform search</p>
              <h1 id="search-results-title" className="view-title">
                Results for “{query}”
              </h1>
              <p className="view-sub">
                {loading
                  ? 'Searching local index and live services…'
                  : `${formatCount(local_results.length)} in library · ${formatCount(provider_results.length)} across services${hasGroups ? ` · ${formatCount(groups.length)} grouped` : ''}`}
              </p>
            </div>
          </header>

          {statusEntries.length > 0 && !loading && (
            <div className="alert alert-info mt-4" role="status">
              {statusEntries.map(([name, info]) => {
                let label = 'unavailable';
                if (info.status === 'disabled') label = 'not configured';
                else if (info.status === 'rate_limited') {
                  label = info.retry_after_seconds
                    ? `rate limited (retry after ${info.retry_after_seconds}s)`
                    : 'rate limited';
                } else if (info.status === 'quota_exceeded') label = 'quota exceeded';
                else if (info.status === 'timeout') label = 'timed out';
                else if (info.status === 'forbidden') {
                  if (info.code === 'ACCOUNT_NOT_ALLOWED') label = 'account not allowed';
                  else if (info.code === 'MISSING_SCOPE') label = 'permission not granted';
                  else if (info.code === 'PROVIDER_NOT_ENABLED') label = 'API not enabled';
                  else label = 'access denied';
                }
                const detail = info.recovery || info.error || '';
                return (
                  <p key={name}>
                    <strong>{name}:</strong> {label}
                    {detail ? ` — ${detail}` : ''}
                  </p>
                );
              })}
            </div>
          )}

          {error && (
            <div role="alert" className="alert alert-error mt-4">
              {error}
            </div>
          )}

          {loading && !error && (
            <>
              <p className="visually-hidden" role="status" aria-live="polite">
                Searching local index and live services…
              </p>
              <div className="search-result-list search-result-skeleton mt-4" aria-hidden="true">
                {[0, 1, 2, 3, 4].map((row) => (
                  <div key={row} className="search-result-skeleton-row">
                    <span className="skeleton search-skeleton-mark" />
                    <span className="search-skeleton-lines">
                      <span className="skeleton skeleton-line" style={{ width: `${44 + row * 7}%` }} />
                      <span className="skeleton skeleton-line" style={{ width: `${28 + row * 5}%` }} />
                    </span>
                    <span className="skeleton search-skeleton-time" />
                  </div>
                ))}
              </div>
            </>
          )}

          {!loading && !error && (
            <>
              {artist_results.length > 0 && (
                <section className="search-entity-section mt-4" aria-label="Matching artists">
                  <h2 className="search-entity-heading">Artists</h2>
                  <div className="search-entity-row">
                    {artist_results.slice(0, 8).map((artist, idx) => {
                      const title = artist.name || artist.title || 'Unknown artist';
                      const provider = artist.provider || (Array.isArray(artist.providers) && artist.providers[0]) || '';
                      const entityPayload = {
                        ...artist,
                        kind: artist.kind || 'artist',
                        name: title,
                        provider,
                      };
                      return (
                        <button
                          key={artist.key || `${provider}:${artist.external_id || title}:${idx}`}
                          type="button"
                          className="search-entity-card"
                          onClick={() => (onOpenEntity ? onOpenEntity(entityPayload) : onSubmitSearch?.(title))}
                        >
                          {artist.artwork_url ? (
                            <TrackArtwork src={artist.artwork_url} title={title} size={40} circle />
                          ) : (
                            <span className="search-entity-icon" aria-hidden="true">
                              <ArtistIcon width={18} height={18} />
                            </span>
                          )}
                          <span className="min-w-0 flex-1 text-left">
                            <span className="block truncate text-sm font-semibold">{title}</span>
                            <span className="flex flex-wrap items-center gap-1 text-xs text-muted mt-0.5">
                              {provider && <ProviderMark platform={provider} showLabel={false} />}
                              <span className="truncate">
                                {provider || 'Artist'}
                                {artist.track_count ? ` · ${formatCount(artist.track_count)} track${Number(artist.track_count) === 1 ? '' : 's'}` : ''}
                              </span>
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {album_results.length > 0 && (
                <section className="search-entity-section mt-3" aria-label="Matching albums">
                  <h2 className="search-entity-heading">Albums</h2>
                  <div className="search-entity-row">
                    {album_results.slice(0, 8).map((album, idx) => {
                      const title = album.title || album.name || 'Untitled album';
                      const artistLabel = album.artist || (Array.isArray(album.artists) ? album.artists.join(', ') : album.artists) || '';
                      const provider = album.provider || (Array.isArray(album.providers) && album.providers[0]) || '';
                      const entityPayload = {
                        ...album,
                        kind: album.kind || 'album',
                        title,
                        artist: artistLabel,
                        provider,
                      };
                      return (
                        <button
                          key={album.key || `${provider}:${album.external_id || title}:${artistLabel}:${idx}`}
                          type="button"
                          className="search-entity-card"
                          onClick={() => (onOpenEntity ? onOpenEntity(entityPayload) : onSubmitSearch?.(`${title} ${artistLabel}`.trim()))}
                        >
                          {album.artwork_url ? (
                            <TrackArtwork src={album.artwork_url} title={title} artists={artistLabel} size={40} />
                          ) : (
                            <span className="search-entity-icon" aria-hidden="true">
                              <AlbumIcon width={18} height={18} />
                            </span>
                          )}
                          <span className="min-w-0 flex-1 text-left">
                            <span className="block truncate text-sm font-semibold">{title}</span>
                            <span className="flex flex-wrap items-center gap-1 text-xs text-muted mt-0.5">
                              {provider && <ProviderMark platform={provider} showLabel={false} />}
                              <span className="truncate">
                                {artistLabel || provider || 'Album'}
                                {album.track_count ? ` · ${formatCount(album.track_count)} track${Number(album.track_count) === 1 ? '' : 's'}` : ''}
                              </span>
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              {channel_results.length > 0 && (
                <section className="search-entity-section mt-3" aria-label="Matching YouTube channels">
                  <h2 className="search-entity-heading">Channels</h2>
                  <div className="search-entity-row">
                    {channel_results.slice(0, 8).map((channel, idx) => {
                      const title = channel.name || channel.title || 'YouTube channel';
                      const provider = channel.provider || 'YouTube';
                      const entityPayload = {
                        ...channel,
                        kind: 'channel',
                        name: title,
                        provider,
                      };
                      return (
                        <button
                          key={channel.key || `${provider}:channel:${channel.external_id || title}:${idx}`}
                          type="button"
                          className="search-entity-card"
                          onClick={() => (onOpenEntity ? onOpenEntity(entityPayload) : onSubmitSearch?.(title))}
                        >
                          {channel.artwork_url ? (
                            <TrackArtwork src={channel.artwork_url} title={title} size={40} circle />
                          ) : (
                            <span className="search-entity-icon" aria-hidden="true">
                              <ArtistIcon width={18} height={18} />
                            </span>
                          )}
                          <span className="min-w-0 flex-1 text-left">
                            <span className="block truncate text-sm font-semibold">{title}</span>
                            <span className="flex flex-wrap items-center gap-1 text-xs text-muted mt-0.5">
                              <ProviderMark platform={provider} showLabel={false} />
                              <span className="truncate">YouTube channel</span>
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              )}

              <div className="library-toolbar">
                <div className="chip-row" role="tablist" aria-label="Filter results by source">
                  {TABS.map((tab) => (
                    <button
                      key={tab.key}
                      type="button"
                      role="tab"
                      aria-selected={providerTab === tab.key}
                      className="chip"
                      onClick={() => setProviderTab(tab.key)}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              {displayRows.length === 0 ? (
                <>
                  <div className="state-block">
                    <h2 className="state-title">No results in this view</h2>
                    <p className="state-text">Try another source filter or broaden your search query.</p>
                  </div>
                  <SuggestionShelf
                    surface="search"
                    query={query}
                    excludeTracks={queueTracks}
                    queueTracks={queueTracks}
                    limit={12}
                    variant="grid"
                    title="Related suggestions"
                    subtitle="Alternatives inspired by your query"
                    token={token}
                    accountScope={accountScope}
                    queueRevision={queueRevision}
                    statsByKey={statsByKey}
                    onRegisterVisibleTracks={onRegisterVisibleTracks}
                    onPlayTrack={onPlayTrack}
                    onPlayNext={onPlayNext}
                    onAddToQueue={onAddToQueue}
                    onAddToPlaylist={onRequestAddToPlaylist}
                    onOpenCredits={onOpenCredits}
                    onRequireAuth={onRequireAuth}
                    onLikeError={onLikeError}
                  />
                </>
              ) : (
                <div className="search-result-list">
                  {displayRows.map(({ key, track: item, sources }) => {
                    const isLive = item._kind === 'live';
                    const isLocalUpload =
                      !isLive &&
                      (item.is_local_upload === true ||
                        item.is_local_upload === 1 ||
                        item.source_scope === 'local_upload');
                    const isScraped = isLive && item.metadata_source === 'scrape';
                    const unavailable = isLive && item.playable === false;
                    const duration = isLive
                      ? formatCatalogMilliseconds(item.duration_ms, '—')
                      : formatCatalogDuration(item.duration_seconds, '—');
                    const statsKey = buildStatsKey(item);
                    const stats = statsKey ? statsByKey[statsKey] : null;
                    const sourceProviders = [...new Map(
                      sources
                        .filter((s) => Boolean(s?.provider || s?.platform))
                        .map((s) => [s.provider || s.platform, s])
                    ).values()];

                    return (
                      <div key={key} className="search-result-row">
                        <TrackArtwork
                          src={isLive ? item.artwork_url : item.cover_art_url}
                          title={item.title}
                          artists={item.artists}
                          size={42}
                        />

                        <div className="min-w-0">
                          <div className="track-title-line">
                            <button
                              type="button"
                              onClick={() => onPlayTrack(item)}
                              className="track-title-btn"
                            >
                              {item.title}
                            </button>
                            {isScraped && (
                              <span className="badge badge-demo" title="Metadata parsed from public SoundCloud page">
                                Scraped
                              </span>
                            )}
                            {unavailable && <span className="badge badge-demo">Unavailable</span>}
                          </div>
                          <p className="track-sub">
                            {item.artists || (isLocalUpload ? 'Local upload' : 'Unknown artist')}
                            {item.genre_name ? ` · ${item.genre_name}` : ''}
                            {duration !== '0:00' ? ` · ${duration}` : ''}
                          </p>
                          {stats && (
                            <div className="mt-1">
                              <TrackStatsBadge stats={stats} compact />
                            </div>
                          )}
                        </div>

                        <div className="search-result-provider">
                          {sourceProviders.length > 1 ? (
                            <div className="flex flex-wrap items-center justify-end gap-1">
                              {sourceProviders.map((src) => {
                                const srcPlatform = src.provider || src.platform;
                                return (
                                  <button
                                    key={srcPlatform}
                                    type="button"
                                    className="source-pill-btn"
                                    title={`Play on ${srcPlatform}`}
                                    onClick={() => onPlayTrack(src.track || item, srcPlatform)}
                                  >
                                    <ProviderMark platform={srcPlatform} showLabel={false} />
                                    <span>{srcPlatform === 'Local_Upload' ? 'Upload' : srcPlatform}</span>
                                  </button>
                                );
                              })}
                            </div>
                          ) : isLive ? (
                            <ProviderMark platform={item.provider} />
                          ) : (
                            <span className={`badge ${isLocalUpload ? 'badge-signal' : 'badge-muted'}`}>
                              {isLocalUpload ? 'Local upload' : 'Library'}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-1">
                          <LikeButton
                            track={item}
                            authToken={token}
                            onRequireAuth={onRequireAuth}
                            onError={onLikeError}
                          />
                          <button
                            type="button"
                            onClick={() => onPlayTrack(item)}
                            className="icon-btn icon-btn-sm"
                            aria-label={`Play ${item.title}`}
                            title="Play"
                          >
                            <PlayIcon width={13} height={13} />
                          </button>
                          <ContextMenu
                            label={`Actions for ${item.title}`}
                            items={[
                              {
                                id: 'play',
                                label: 'Play now',
                                icon: <PlayIcon width={13} height={13} />,
                                onSelect: () => onPlayTrack(item),
                              },
                              {
                                id: 'play-next',
                                label: 'Play next',
                                icon: <QueueIcon width={14} height={14} />,
                                onSelect: () => onPlayNext(item),
                              },
                              {
                                id: 'add-queue',
                                label: 'Add to queue',
                                icon: <ListPlusIcon width={14} height={14} />,
                                onSelect: () => onAddToQueue(item),
                              },
                              ...(isLive ? [{
                                id: 'save-library',
                                label: 'Save to library',
                                icon: <ListPlusIcon width={14} height={14} />,
                                onSelect: () => onSaveToLibrary?.(item),
                              }] : []),
                              {
                                id: 'add-playlist',
                                label: 'Add to playlist',
                                icon: <ListPlusIcon width={14} height={14} />,
                                onSelect: () => onRequestAddToPlaylist?.(item),
                              },
                              ...(onOpenCredits ? [{
                                id: 'credits',
                                label: 'Song credits',
                                icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>,
                                onSelect: () => onOpenCredits(item),
                              }] : []),
                            ]}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {next_page_token && onLoadMore && (
                <div className="flex justify-center mt-5">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    disabled={loadingMore}
                    onClick={onLoadMore}
                  >
                    {loadingMore && <span className="spinner" aria-hidden="true" />}
                    {loadingMore ? 'Loading more…' : 'Load more results'}
                  </button>
                </div>
              )}

              {displayRows.length > 0 && (
                <SuggestionShelf
                  surface="search"
                  query={query}
                  excludeTracks={[...local_results, ...provider_results, ...queueTracks]}
                  queueTracks={queueTracks}
                  limit={8}
                  variant="grid"
                  title="More like this search"
                  subtitle="Distinct suggestions excluding current results and queue"
                  token={token}
                  accountScope={accountScope}
                  queueRevision={queueRevision}
                  statsByKey={statsByKey}
                  onRegisterVisibleTracks={onRegisterVisibleTracks}
                  onPlayTrack={onPlayTrack}
                  onPlayNext={onPlayNext}
                  onAddToQueue={onAddToQueue}
                  onAddToPlaylist={onRequestAddToPlaylist}
                  onOpenCredits={onOpenCredits}
                  onRequireAuth={onRequireAuth}
                  onLikeError={onLikeError}
                />
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
