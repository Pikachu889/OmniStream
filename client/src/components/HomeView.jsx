import { useMemo, useState } from 'react';
import ProviderMark from './ui/ProviderMark';
import TrackArtwork from './ui/TrackArtwork';
import ContextMenu from './ui/ContextMenu';
import LikeButton from './ui/LikeButton';
import {
  ListPlusIcon,
  PlayIcon,
  QueueIcon,
  RefreshIcon,
  SidebarIcon,
  SignalBars,
  SyncIcon,
  UploadIcon,
} from './ui/Icons';
import { formatCatalogDuration, formatCount, formatLongDuration, playlistTypeLabel } from '../lib/format';
import GuestArtistPicker from './GuestArtistPicker';
import SuggestionShelf from './SuggestionShelf';

const HOME_TABS = [
  { key: 'all', label: 'All' },
  { key: 'live', label: 'Live' },
  { key: 'playlists', label: 'Playlists' },
  { key: 'artists', label: 'Artists' },
  { key: 'library', label: 'Library' },
];

export default function HomeView({
  auth,
  token,
  accountScope = '',
  userArtistInterests = [],
  onMergeGuestArtists,
  onCatalogSearch,
  tracks,
  tracksLoading,
  tracksError,
  playlists,
  playlistsLoading,
  playlistsError,
  users,
  artists,
  summary,
  starterTracks,
  activeTrackId,
  onPlayTrack,
  onPlayNext,
  onAddToQueue,
  onOpenCredits,
  onOpenCharts,
  recommendations = null,
  recommendationsLoading = false,
  recommendationsError = '',
  recommendationsRefreshNotice = null,
  onRefreshRecommendations,
  onSelectPlaylist,
  onSelectArtist,
  onNavigateLibrary,
  onOpenAuth,
  onOpenUpload,
  onOpenSync,
  onOpenLibraryDrawer,
  libraryDrawerOpen = false,
  libraryTriggerRef,
  onBlendWithUser,
  onRetryAll,
  onLikeError,
  statsByKey = {},
  queueTracks = [],
  queueRevision = 0,
  onRegisterVisibleTracks,
  onRequestAddToPlaylist,
}) {
  const [tab, setTab] = useState('all');
  const featuredPlaylists = playlists.slice(0, 8);
  const recentTracks = tracks.slice(0, 6);
  const featuredArtists = artists.slice(0, 8);
  const apiDown = Boolean(tracksError || playlistsError);
  const username = auth?.user?.username || 'Listener';

  const quickPicks = useMemo(() => {
    const items = [];
    for (const item of starterTracks) {
      const firstSource = item.sources?.[0];
      if (!firstSource) continue;
      items.push({
        key: `starter-${item.title}`,
        title: item.title,
        subtitle: item.artists,
        artwork: item.artwork_url,
        onClick: () =>
          onPlayTrack({
            ...item,
            ...firstSource,
            _kind: 'live',
            provider: firstSource.platform,
            playable: true,
          }),
      });
    }
    for (const pl of playlists.slice(0, 6)) {
      items.push({
        key: `pl-${pl.playlist_id}`,
        title: pl.title,
        subtitle: playlistTypeLabel(pl),
        artwork: pl.cover_art_url,
        onClick: () => onSelectPlaylist(pl.playlist_id),
      });
    }
    if (items.length < 8) {
      for (const t of tracks.slice(0, 8 - items.length)) {
        items.push({
          key: `tr-${t.master_track_id}`,
          title: t.title,
          subtitle: t.artists || 'Library track',
          artwork: t.cover_art_url,
          onClick: () => onPlayTrack(t),
        });
      }
    }
    return items.slice(0, 8);
  }, [starterTracks, playlists, tracks, onPlayTrack, onSelectPlaylist]);

  const showLive = tab === 'all' || tab === 'live';
  const showPlaylists = tab === 'all' || tab === 'playlists';
  const showArtists = tab === 'all' || tab === 'artists';
  const showLibrary = tab === 'all' || tab === 'library';

  return (
    <div className="center-inner home-hero-wash">
      {/* Mobile-only top greeting bar */}
      <div className="mobile-home-top">
        <div className="flex items-center gap-2 min-w-0">
          {onOpenLibraryDrawer && (
            <button
              ref={libraryTriggerRef}
              type="button"
              onClick={onOpenLibraryDrawer}
              className="icon-btn icon-btn-sm"
              aria-label="Open library sidebar"
              aria-expanded={libraryDrawerOpen}
              aria-controls="library-sidebar"
              title="Library"
            >
              <SidebarIcon width={16} height={16} />
            </button>
          )}
          {auth?.user ? (
            <span className="avatar" aria-hidden="true">
              {username.slice(0, 2)}
            </span>
          ) : (
            <img className="brand-icon" src="/omnistream-icon.webp" alt="" aria-hidden="true" />
          )}
          <div className="min-w-0">
            <p className="text-xs text-muted">Welcome back,</p>
            <p className="text-sm font-bold text-paper truncate">{username}</p>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {!auth?.user && (
            <button type="button" onClick={onOpenAuth} className="btn btn-primary btn-sm">
              Sign in
            </button>
          )}
        </div>
      </div>

      <div className="view-header desktop-home-head">
        <div>
          <p className="view-kicker">Cross-platform workspace</p>
          <h1 className="view-title">
            {auth?.user ? `Good listening, ${username}` : 'Welcome to OmniStream'}
          </h1>
          <p className="view-sub">
            Stream across Spotify, YouTube, SoundCloud, and your own authenticated uploads.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {onOpenCharts && (
            <button type="button" onClick={onOpenCharts} className="btn btn-secondary btn-sm">
              Charts
            </button>
          )}
          <button type="button" onClick={onOpenUpload} className="btn btn-secondary btn-sm">
            <UploadIcon width={14} height={14} />
            Upload audio
          </button>
        </div>
      </div>

      <div className="chip-row mt-2" role="tablist" aria-label="Home sections">
        {HOME_TABS.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={tab === item.key}
            className="chip"
            onClick={() => setTab(item.key)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <GuestArtistPicker
        auth={auth}
        token={token}
        userArtistInterests={userArtistInterests}
        onMergeGuest={onMergeGuestArtists}
        onCatalogSearch={onCatalogSearch}
        onPlayTrack={onPlayTrack}
      />

      {/* Spotify-inspired 4x2 Quick-Pick Horizontal Shelf */}
      {quickPicks.length > 0 && (
        <div className="quick-pick-grid mt-4" aria-label="Jump back in">
          {quickPicks.map((pick) => (
            <button
              key={pick.key}
              type="button"
              className="quick-pick-tile"
              onClick={pick.onClick}
            >
              <TrackArtwork
                src={pick.artwork}
                title={pick.title}
                artists={pick.subtitle}
                size={52}
                className="quick-pick-art"
              />
              <span className="quick-pick-title">{pick.title}</span>
              <span className="quick-pick-play" aria-hidden="true">
                <PlayIcon width={14} height={14} />
              </span>
            </button>
          ))}
        </div>
      )}

      <dl className="telemetry-strip mt-4" aria-label="Library overview">
        <div className="telemetry-item">
          <dd className="telemetry-value">{tracksLoading ? '–' : formatCount(tracks.length)}</dd>
          <dt className="telemetry-label">Tracks</dt>
        </div>
        <span className="telemetry-sep" aria-hidden="true" />
        <div className="telemetry-item">
          <dd className="telemetry-value">{tracksLoading ? '–' : formatCount(summary.sources)}</dd>
          <dt className="telemetry-label">Linked sources</dt>
        </div>
        <span className="telemetry-sep" aria-hidden="true" />
        <div className="telemetry-item">
          <dd className="telemetry-value">{playlistsLoading ? '–' : formatCount(playlists.length)}</dd>
          <dt className="telemetry-label">Playlists</dt>
        </div>
        <span className="telemetry-sep" aria-hidden="true" />
        <div className="telemetry-item">
          <dd className="telemetry-value">
            {tracksLoading ? '–' : formatLongDuration(summary.duration)}
          </dd>
          <dt className="telemetry-label">Runtime</dt>
        </div>
      </dl>

      {apiDown && !tracksLoading && !playlistsLoading && (
        <div className="alert alert-info mt-4 flex flex-wrap items-center justify-between gap-2" role="status">
          <span>
            The library or playlist service is offline. Retry to load your account&apos;s saved music.
          </span>
          <button type="button" onClick={onRetryAll} className="btn btn-secondary btn-sm">
            <RefreshIcon width={13} height={13} />
            Retry API
          </button>
        </div>
      )}

      {tab === 'all' && (recommendationsLoading || recommendationsError || (recommendations?.shelves?.length > 0)) && (
        <section className="section-block" aria-labelledby="home-recommendations-title">
          <div className="section-head">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 id="home-recommendations-title" className="section-title">
                  {recommendations?.mode === 'personalized' ? 'For you' : 'Popular & starter picks'}
                </h2>
                {recommendations?.mode && (
                  <span className={`badge ${recommendations.mode === 'personalized' ? 'badge-signal' : 'badge-muted'}`}>
                    {recommendations.mode === 'personalized' ? 'Personalized' : 'Starter picks'}
                  </span>
                )}
              </div>
              {recommendations?.mode === 'cold_start' && (
                <p className="text-xs text-muted mt-0.5">
                  Listen to or like a few tracks to personalize these shelves.
                </p>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {onOpenCharts && (
                <button type="button" onClick={onOpenCharts} className="section-link">
                  View charts
                </button>
              )}
              {onRefreshRecommendations && (
                <button
                  type="button"
                  onClick={onRefreshRecommendations}
                  disabled={recommendationsLoading}
                  className="icon-btn icon-btn-sm"
                  aria-label="Refresh recommendations"
                  title="Refresh recommendations"
                >
                  <RefreshIcon width={14} height={14} />
                </button>
              )}
            </div>
          </div>

          {recommendationsLoading && !(recommendations?.shelves?.length > 0) && (
            <div className="state-block" role="status" aria-live="polite">
              <span className="spinner" aria-hidden="true" />
              <p className="state-text">Loading recommendations…</p>
            </div>
          )}

          {recommendationsLoading && (recommendations?.shelves?.length > 0) && (
            <div className="mb-2" role="status" aria-live="polite">
              <span className="suggestion-refresh-pill">Refreshing…</span>
            </div>
          )}

          {!recommendationsLoading && recommendationsRefreshNotice && (
            <div
              className={`suggestion-refresh-notice is-${recommendationsRefreshNotice.tone || 'updated'} mb-2`}
              role="status"
              aria-live="polite"
            >
              <span className="text-xs">{recommendationsRefreshNotice.message}</span>
              {recommendationsRefreshNotice.canRetry && onRefreshRecommendations && (
                <button
                  type="button"
                  onClick={onRefreshRecommendations}
                  disabled={recommendationsLoading}
                  className="btn btn-secondary btn-sm"
                >
                  Retry
                </button>
              )}
            </div>
          )}

          {!recommendationsLoading && recommendationsError && !recommendationsRefreshNotice && (recommendations?.shelves?.length > 0) && (
            <div className="alert alert-info flex flex-wrap items-center justify-between gap-2 mb-2" role="status" aria-live="polite">
              <span className="text-xs">{recommendationsError}</span>
              {onRefreshRecommendations && (
                <button type="button" onClick={onRefreshRecommendations} className="btn btn-secondary btn-sm">
                  Retry
                </button>
              )}
            </div>
          )}

          {!recommendationsLoading && recommendationsError && !(recommendations?.shelves?.length > 0) && (
            <div className="alert alert-info flex flex-wrap items-center justify-between gap-2" role="status">
              <span>{recommendationsError}</span>
              {onRefreshRecommendations && (
                <button type="button" onClick={onRefreshRecommendations} className="btn btn-secondary btn-sm">
                  Retry
                </button>
              )}
            </div>
          )}

          {recommendations?.source_status && typeof recommendations.source_status === 'object' && (
            (() => {
              const entries = Object.entries(recommendations.source_status)
                .filter(([, value]) => value && typeof value === 'object' && value.status && value.status !== 'ok');
              if (entries.length === 0) return null;
              return (
                <div className="flex flex-wrap gap-1.5 mb-2" role="status" aria-label="Recommendation source status">
                  {entries.map(([sourceName, info]) => (
                    <span key={sourceName} className="badge badge-demo">
                      {sourceName}: {String(info.status).replace(/_/g, ' ')}
                      {info.reason ? ` · ${String(info.reason).slice(0, 80)}` : ''}
                    </span>
                  ))}
                </div>
              );
            })()
          )}

          {(recommendations?.shelves || []).map((shelf) => {
            const shelfItems = Array.isArray(shelf.items) ? shelf.items : [];
            const hasShelfNotice = shelfItems.length === 0 && (shelf.empty_reason || (shelf.status && shelf.status !== 'ok'));
            if (shelfItems.length === 0 && !hasShelfNotice) return null;
            return (
              <div key={shelf.id || shelf.title} className="rec-shelf">
                <div className="rec-shelf-head">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-bold text-paper">{shelf.title}</h3>
                    {shelf.status && shelf.status !== 'ok' && (
                      <span className="badge badge-muted">{String(shelf.status).replace(/_/g, ' ')}</span>
                    )}
                  </div>
                  {shelf.subtitle && (
                    <p className="text-xs text-muted">{shelf.subtitle}</p>
                  )}
                </div>
                {shelfItems.length === 0 ? (
                  <p className="alert alert-info text-xs" role="status">
                    {shelf.empty_reason || 'No recommendations are available for this shelf right now.'}
                  </p>
                ) : (
                <div className="media-grid">
                  {shelfItems.map((entry, idx) => {
                    const recTrack = entry?.track;
                    if (!recTrack) return null;
                    const normalized = {
                      ...recTrack,
                      _kind: recTrack._kind || (recTrack.master_track_id != null ? 'local' : 'live'),
                      artists: Array.isArray(recTrack.artists) ? recTrack.artists.join(', ') : recTrack.artists,
                      ...(entry.context_grant ? { context_grant: entry.context_grant } : {}),
                    };
                    const artSrc = normalized._kind === 'live' ? normalized.artwork_url : normalized.cover_art_url;
                    const reasons = Array.isArray(entry.reasons) ? entry.reasons : [];
                    return (
                      <article
                        key={`${shelf.id}:${normalized.master_track_id || normalized.external_id || normalized.title}:${idx}`}
                        className="media-card"
                      >
                        <div className="media-card-art">
                          <TrackArtwork
                            src={artSrc}
                            title={normalized.title}
                            artists={normalized.artists}
                            size={160}
                          />
                          <button
                            type="button"
                            className="card-play-fab"
                            onClick={() => onPlayTrack(normalized)}
                            aria-label={`Play ${normalized.title}`}
                            title="Play"
                          >
                            <PlayIcon width={16} height={16} />
                          </button>
                        </div>
                        <div className="flex items-start justify-between gap-1 min-w-0">
                          <div className="min-w-0">
                            <h4 className="media-card-title">{normalized.title}</h4>
                            <p className="media-card-sub">{normalized.artists || 'Unknown artist'}</p>
                          </div>
                          <div className="flex items-center gap-0.5 shrink-0">
                            <LikeButton
                              track={normalized}
                              authToken={token}
                              onRequireAuth={onOpenAuth}
                              onError={onLikeError}
                              size={14}
                            />
                            <ContextMenu
                              label={`More actions for ${normalized.title}`}
                              items={[
                                {
                                  id: 'play-next',
                                  label: 'Play next',
                                  icon: <QueueIcon width={14} height={14} />,
                                  onSelect: () => onPlayNext(normalized),
                                },
                                {
                                  id: 'add-queue',
                                  label: 'Add to queue',
                                  icon: <ListPlusIcon width={14} height={14} />,
                                  onSelect: () => onAddToQueue(normalized),
                                },
                                ...(onOpenCredits ? [{
                                  id: 'credits',
                                  label: 'Song credits',
                                  icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>,
                                  onSelect: () => onOpenCredits(normalized),
                                }] : []),
                              ]}
                            />
                          </div>
                        </div>
                        {(reasons.length > 0 || entry.is_familiar_fallback || entry.origin === 'familiar_fallback') && (
                          <div className="rec-reason-row">
                            {(entry.is_familiar_fallback || entry.origin === 'familiar_fallback') && (
                              <span className="badge badge-demo">Familiar pick</span>
                            )}
                            {reasons.slice(0, 2).map((reason, rIdx) => (
                              <span key={`${reason.kind || 'reason'}:${rIdx}`} className="badge badge-muted">
                                {reason.label}
                              </span>
                            ))}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>
                )}
              </div>
            );
          })}
        </section>
      )}

      {showLive && starterTracks.length > 0 && (
        <section className="section-block" aria-labelledby="home-starters-title">
          <div className="section-head">
            <h2 id="home-starters-title" className="section-title">
              Jump back in · Live tracks
            </h2>
            <span className="text-xs font-semibold text-muted">Spotify &amp; YouTube</span>
          </div>

          <div className="media-grid">
            {starterTracks.map((item) => {
              const firstLive = {
                ...item,
                ...item.sources[0],
                _kind: 'live',
                provider: item.sources[0].platform,
                playable: true,
              };

              return (
                <article className="media-card" key={item.title}>
                  <div className="media-card-art">
                    <TrackArtwork
                      src={item.artwork_url}
                      title={item.title}
                      artists={item.artists}
                      size={160}
                    />
                    <button
                      type="button"
                      className="card-play-fab"
                      onClick={() => onPlayTrack(firstLive)}
                      aria-label={`Play ${item.title} on ${firstLive.provider}`}
                      title={`Play on ${firstLive.provider}`}
                    >
                      <PlayIcon width={16} height={16} />
                    </button>
                  </div>

                  <div className="flex items-start justify-between gap-1 min-w-0">
                    <div className="min-w-0">
                      <h3 className="media-card-title">{item.title}</h3>
                      <p className="media-card-sub">{item.artists}</p>
                    </div>
                    <div className="flex items-center gap-0.5 shrink-0">
                      <LikeButton
                        track={firstLive}
                        authToken={token}
                        onRequireAuth={onOpenAuth}
                        onError={onLikeError}
                        size={14}
                      />
                      <ContextMenu
                        label={`More actions for ${item.title}`}
                        items={[
                          {
                            id: 'play-next',
                            label: 'Play next',
                            icon: <QueueIcon width={14} height={14} />,
                            onSelect: () => onPlayNext(firstLive),
                          },
                          {
                            id: 'add-queue',
                            label: 'Add to queue',
                            icon: <ListPlusIcon width={14} height={14} />,
                            onSelect: () => onAddToQueue(firstLive),
                          },
                          ...(onOpenCredits ? [{
                            id: 'credits',
                            label: 'Song credits',
                            icon: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></svg>,
                            onSelect: () => onOpenCredits(firstLive),
                          }] : []),
                        ]}
                      />
                    </div>
                  </div>

                  <div className="media-card-actions" aria-label={`Choose provider for ${item.title}`}>
                    {item.sources.map((source) => (
                      <button
                        key={`${item.title}-${source.platform}`}
                        type="button"
                        className="source-pill-btn"
                        onClick={() =>
                          onPlayTrack({
                            ...item,
                            ...source,
                            _kind: 'live',
                            provider: source.platform,
                            playable: true,
                          })
                        }
                      >
                        <ProviderMark platform={source.platform} showLabel={false} />
                        <span>{source.platform}</span>
                      </button>
                    ))}
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}

      {showArtists && featuredArtists.length > 0 && (
        <section className="section-block" aria-labelledby="home-artists-title">
          <div className="section-head">
            <h2 id="home-artists-title" className="section-title">
              Popular artists &amp; discographies
            </h2>
            <button type="button" onClick={onNavigateLibrary} className="section-link">
              Show all
            </button>
          </div>

          <div className="media-grid">
            {featuredArtists.map((artist) => (
              <button
                key={artist.name}
                type="button"
                className="media-card items-center text-center"
                onClick={() => onSelectArtist(artist.name, {
                  master_track_id: artist.tracks?.[0]?.master_track_id ?? null,
                  provider: artist.tracks?.[0]?.provider || '',
                  external_id: artist.tracks?.[0]?.external_id || '',
                })}
              >
                <div className="media-card-art">
                  <TrackArtwork
                    src={artist.artwork_url}
                    title={artist.name}
                    artists={artist.genres.join(', ')}
                    size={160}
                    circle
                  />
                  <span className="card-play-fab" aria-hidden="true">
                    <PlayIcon width={16} height={16} />
                  </span>
                </div>
                <span className="media-card-title w-full">{artist.name}</span>
                <span className="media-card-sub">
                  Artist · {formatCount(artist.trackCount)} track
                  {artist.trackCount === 1 ? '' : 's'}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {showPlaylists && featuredPlaylists.length > 0 && (
        <section className="section-block" aria-labelledby="home-playlists-title">
          <div className="section-head">
            <h2 id="home-playlists-title" className="section-title">
              Made for your room
            </h2>
            <button type="button" onClick={onNavigateLibrary} className="section-link">
              Show all
            </button>
          </div>

          <div className="media-grid">
            {featuredPlaylists.map((pl) => (
              <button
                key={pl.playlist_id}
                type="button"
                className="media-card"
                onClick={() => onSelectPlaylist(pl.playlist_id)}
              >
                <div className="media-card-art">
                  <TrackArtwork
                    src={pl.cover_art_url}
                    title={pl.title}
                    artists={pl.owner_username || pl.playlist_type}
                    size={160}
                  />
                  <span className="card-play-fab" aria-hidden="true">
                    <PlayIcon width={16} height={16} />
                  </span>
                </div>
                <span className="media-card-title">{pl.title}</span>
                <span className="media-card-sub">
                  {playlistTypeLabel(pl)} · {formatCount(pl.track_count)} track
                  {Number(pl.track_count) === 1 ? '' : 's'}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {tab === 'all' && users.length > 0 && (
        <section className="section-block" aria-labelledby="home-listeners-title">
          <div className="section-head">
            <h2 id="home-listeners-title" className="section-title">
              Listeners to blend with
            </h2>
            <span className="text-xs font-semibold text-muted">Click to start a blend</span>
          </div>

          <div className="media-grid">
            {users.slice(0, 6).map((user) => (
              <button
                key={user.user_id}
                type="button"
                className="media-card items-center text-center"
                onClick={() => onBlendWithUser(user.user_id)}
              >
                <div className="media-card-art">
                  <TrackArtwork
                    title={user.username}
                    artists={user.role}
                    size={150}
                    circle
                  />
                </div>
                <span className="media-card-title w-full">{user.username}</span>
                <span className="media-card-sub">{user.role || 'Listener'}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {showLibrary && !tracksLoading && !tracksError && recentTracks.length > 0 && (
        <section className="section-block" aria-labelledby="home-recent-title">
          <div className="section-head">
            <h2 id="home-recent-title" className="section-title">
              In your library
            </h2>
            <button type="button" onClick={onNavigateLibrary} className="section-link">
              Show all ({formatCount(tracks.length)})
            </button>
          </div>

          <div className="track-table-wrap">
            {recentTracks.map((track, idx) => {
              const isActive = track.master_track_id === activeTrackId;
              const artistsText = track.artists || 'Unknown artist';
              const primaryArtist = artistsText.split(',')[0].trim();
              return (
                <div
                  key={track.master_track_id}
                  className={`track-row ${isActive ? 'is-active' : ''}`}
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
                      aria-label={`Play ${track.title} by ${artistsText}`}
                    >
                      <PlayIcon />
                    </button>
                  </div>

                  <div className="track-main">
                    <TrackArtwork
                      src={track.cover_art_url}
                      title={track.title}
                      artists={artistsText}
                      size={40}
                      active={isActive}
                    />
                    <div className="min-w-0">
                      <button
                        type="button"
                        onClick={() => onPlayTrack(track)}
                        className="track-title-btn"
                      >
                        {track.title}
                      </button>
                      <p className="track-sub">
                        {primaryArtist !== 'Unknown artist' ? (
                          <button
                            type="button"
                            onClick={() => onSelectArtist(primaryArtist, {
                              master_track_id: track.master_track_id ?? null,
                              provider: track.provider || '',
                              external_id: track.external_id || '',
                            })}
                            className="track-artist-link"
                          >
                            {artistsText}
                          </button>
                        ) : (
                          artistsText
                        )}
                      </p>
                    </div>
                  </div>

                  <span className="track-sources">
                    {Number(track.available_sources) || 0} source
                    {Number(track.available_sources) === 1 ? '' : 's'}
                  </span>
                  <div className="track-genre">
                    {track.genre_name ? (
                      <span className="badge badge-muted">{track.genre_name}</span>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </div>
                  <span className="track-time">{formatCatalogDuration(track.duration_seconds, '—')}</span>

                  <div className="flex items-center justify-end gap-0.5">
                    <LikeButton
                      track={track}
                      authToken={token}
                      onRequireAuth={onOpenAuth}
                      onError={onLikeError}
                    />
                    <ContextMenu
                      label={`More actions for ${track.title}`}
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
                </div>
              );
            })}
          </div>
        </section>
      )}

      {tab === 'all' && (
        <SuggestionShelf
          surface="home"
          excludeTracks={[...tracks.slice(0, 20), ...queueTracks]}
          queueTracks={queueTracks}
          limit={12}
          variant="grid"
          title="Fresh picks for your room"
          subtitle="Contextual suggestions excluding what is already visible or queued"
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
          onRequireAuth={onOpenAuth}
          onLikeError={onLikeError}
        />
      )}
    </div>
  );
}
