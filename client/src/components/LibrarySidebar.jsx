import { useMemo, useState } from 'react';
import { AtlasIcon } from './ListeningAtlasView';
import {
  AlertIcon,
  BlendIcon,
  DriftIcon,
  HeartIcon,
  LibraryIcon,
  PlusIcon,
  RefreshIcon,
  SidebarIcon,
} from './ui/Icons';
import TrackArtwork from './ui/TrackArtwork';
import { formatCount, playlistTypeLabel } from '../lib/format';
import { useLikesCount } from '../lib/likes';

const TYPE_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'Standard', label: 'Playlists' },
  { key: 'Imported', label: 'Imported' },
  { key: 'Blend', label: 'Blends' },
];

function SidebarSkeleton() {
  return (
    <div className="p-2" aria-hidden="true">
      {[0, 1, 2, 3].map((row) => (
        <div key={row} className="flex items-center gap-2 p-2">
          <span className="skeleton h-10 w-10 shrink-0 rounded-md" />
          <span className="skeleton h-3 flex-1" />
        </div>
      ))}
    </div>
  );
}

export default function LibrarySidebar({
  playlists,
  loading,
  error,
  selectedPlaylistId,
  activeView,
  currentUserId,
  collapsed,
  drawerOpen,
  onToggleCollapse,
  onCloseDrawer,
  onSelectPlaylist,
  onNavigateLibrary,
  onNavigateLikes,
  onNavigateAtlas,
  driftCount = 0,
  onOpenDrift,
  onRetry,
  onCreatePlaylist,
  onCreateBlend,
  onImport,
}) {
  const [typeFilter, setTypeFilter] = useState('all');
  const { count: likesCount, loaded: likesLoaded } = useLikesCount();

  const filteredPlaylists = useMemo(() => {
    if (typeFilter === 'all') return playlists;
    return playlists.filter((pl) => pl.playlist_type === typeFilter);
  }, [playlists, typeFilter]);

  return (
    <aside
      aria-label="Your Library"
      className={`library-sidebar ${collapsed ? 'is-collapsed' : ''} ${drawerOpen ? 'is-drawer-open' : ''}`.trim()}
    >
      <div className="sidebar-head">
        <button
          type="button"
          className="sidebar-title-btn"
          onClick={() => {
            onNavigateLibrary();
            onCloseDrawer?.();
          }}
          title="Open Track Library"
        >
          <LibraryIcon width={18} height={18} />
          <span className="sidebar-label">Your Library</span>
        </button>

        <div className="sidebar-head-actions">
          <button
            type="button"
            onClick={() => {
              onCreatePlaylist?.();
              onCloseDrawer?.();
            }}
            className="icon-btn icon-btn-sm sidebar-label"
            aria-label="Create a new playlist"
            title="New playlist"
          >
            <PlusIcon width={16} height={16} />
          </button>
          <button
            type="button"
            onClick={() => {
              onCreateBlend?.();
              onCloseDrawer?.();
            }}
            className="icon-btn icon-btn-sm sidebar-label"
            aria-label="Create a blend playlist"
            title="Create blend"
          >
            <BlendIcon width={15} height={15} />
          </button>
          <button
            type="button"
            onClick={onToggleCollapse}
            className="icon-btn icon-btn-sm"
            aria-label={collapsed && !drawerOpen ? 'Expand library sidebar' : 'Collapse library sidebar'}
            title={collapsed && !drawerOpen ? 'Expand library' : 'Collapse library'}
          >
            <SidebarIcon width={15} height={15} />
          </button>
        </div>
      </div>

      {playlists.length > 0 && (
        <div className="sidebar-filters">
          {TYPE_FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              className="chip"
              aria-pressed={typeFilter === f.key}
              onClick={() => setTypeFilter(f.key)}
            >
              {f.label}
            </button>
          ))}
        </div>
      )}

      <div className="sidebar-scroll">
        {onNavigateAtlas && (
          <button type="button" className="sidebar-pl-row" title="Listening Atlas" aria-label="Listening Atlas"
            aria-current={activeView === 'atlas' ? 'page' : undefined}
            onClick={() => { onNavigateAtlas(); onCloseDrawer?.(); }}>
            <span className="atlas-row-tile" aria-hidden="true"><AtlasIcon /></span>
            <span className="sidebar-pl-text min-w-0 flex-1">
              <span className="sidebar-pl-title">Listening Atlas</span>
            </span>
          </button>
        )}
        {onNavigateLikes && (
          <button
            type="button"
            className="sidebar-pl-row sidebar-liked-row"
            aria-current={activeView === 'likes' ? 'page' : undefined}
            title={likesLoaded ? `Liked Songs · ${formatCount(likesCount)} tracks` : 'Liked Songs'}
            onClick={() => {
              onNavigateLikes();
              onCloseDrawer?.();
            }}
          >
            <span className="liked-row-tile" aria-hidden="true">
              <HeartIcon width={18} height={18} filled />
            </span>
            <span className="sidebar-pl-text min-w-0 flex-1">
              <span className="sidebar-pl-title">Liked Songs</span>
              <span className="sidebar-pl-meta">
                {likesLoaded
                  ? `${formatCount(likesCount)} track${likesCount === 1 ? '' : 's'}`
                  : 'Pinned collection'}
              </span>
            </span>
          </button>
        )}

        {driftCount > 0 && onOpenDrift && (
          <button
            type="button"
            className="sidebar-pl-row sidebar-drift-row"
            onClick={() => {
              onOpenDrift();
              onCloseDrawer?.();
            }}
            title={`${driftCount} playlist sync difference${driftCount === 1 ? '' : 's'}`}
          >
            <span className="drift-row-tile" aria-hidden="true">
              <DriftIcon width={16} height={16} />
            </span>
            <span className="sidebar-pl-text min-w-0 flex-1">
              <span className="sidebar-pl-title">Sync updates</span>
              <span className="sidebar-pl-meta">
                {driftCount} playlist{driftCount === 1 ? '' : 's'} changed
              </span>
            </span>
          </button>
        )}

        {loading && (
          <>
            <p className="visually-hidden" role="status" aria-live="polite">
              Loading playlists…
            </p>
            <SidebarSkeleton />
          </>
        )}

        {!loading && error && (
          <div className="sidebar-callout" role="alert">
            <div className="flex items-center gap-2 text-xs font-bold text-paper">
              <AlertIcon width={15} height={15} />
              <span>Library API offline</span>
            </div>
            <p className="sidebar-callout-sub">
              Start the backend server to load saved playlists, or play live tracks on Home.
            </p>
            <div className="flex flex-wrap gap-2 mt-1">
              <button type="button" onClick={onRetry} className="btn btn-primary btn-sm">
                <RefreshIcon width={13} height={13} />
                Retry
              </button>
              <button type="button" onClick={onImport} className="btn btn-secondary btn-sm">
                Import
              </button>
            </div>
          </div>
        )}

        {!loading && !error && playlists.length === 0 && (
          <div className="sidebar-callout">
            <h3 className="sidebar-callout-title">Start your collection</h3>
            <p className="sidebar-callout-sub">
              Create a playlist, combine listening tastes in a blend, or import from a service.
            </p>
            <div className="flex flex-wrap gap-2 mt-1">
              <button
                type="button"
                onClick={() => {
                  onCreatePlaylist?.();
                  onCloseDrawer?.();
                }}
                className="btn btn-primary btn-sm"
              >
                New playlist
              </button>
              <button
                type="button"
                onClick={() => {
                  onCreateBlend?.();
                  onCloseDrawer?.();
                }}
                className="btn btn-secondary btn-sm"
              >
                Make a blend
              </button>
              <button
                type="button"
                onClick={() => {
                  onImport?.();
                  onCloseDrawer?.();
                }}
                className="btn btn-secondary btn-sm"
              >
                Import
              </button>
            </div>
          </div>
        )}

        {!loading && !error && playlists.length > 0 && filteredPlaylists.length === 0 && (
          <p className="state-text p-3 sidebar-label">No {typeFilter.toLowerCase()} playlists.</p>
        )}

        {!loading && !error && filteredPlaylists.length > 0 && (
          <nav aria-label="Saved and shared playlists">
            {filteredPlaylists.map((pl) => {
              const isCurrent =
                activeView === 'playlist' && String(selectedPlaylistId) === String(pl.playlist_id);
              return (
                <button
                  key={pl.playlist_id}
                  type="button"
                  className="sidebar-pl-row"
                  aria-current={isCurrent ? 'page' : undefined}
                  title={`${pl.title} · ${formatCount(pl.track_count)} tracks`}
                  onClick={() => {
                    onSelectPlaylist(pl.playlist_id);
                    onCloseDrawer?.();
                  }}
                >
                  <TrackArtwork
                    src={pl.cover_art_url}
                    title={pl.title}
                    artists={pl.owner_username || pl.playlist_type}
                    size={42}
                    active={isCurrent}
                  />
                  <span className="sidebar-pl-text min-w-0 flex-1">
                    <span className="sidebar-pl-title">{pl.title}</span>
                    <span className="sidebar-pl-meta">
                      {playlistTypeLabel(pl)} · {formatCount(pl.track_count)} track
                      {Number(pl.track_count) === 1 ? '' : 's'}
                      {pl.owner_username && pl.owner_id !== currentUserId
                        ? ` · ${pl.owner_username}`
                        : ''}
                    </span>
                  </span>
                </button>
              );
            })}
          </nav>
        )}
      </div>

      <div className="sidebar-foot">
        <div className="sidebar-foot-links">
          <span>Spotify</span>
          <span>YouTube</span>
          <span>SoundCloud</span>
          <span>Local uploads</span>
        </div>
        <span>Provider playback stays on the owning service.</span>
      </div>
    </aside>
  );
}
