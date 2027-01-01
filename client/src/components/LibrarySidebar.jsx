import { useEffect, useMemo, useRef, useState } from 'react';
import { AtlasIcon } from './ListeningAtlasView';
import {
  AlertIcon,
  BlendIcon,
  CloseIcon,
  DriftIcon,
  HeartIcon,
  LibraryIcon,
  PlusIcon,
  RefreshIcon,
  SidebarIcon,
} from './ui/Icons';
import TrackArtwork from './ui/TrackArtwork';
import { FOCUSABLE, formatCount, playlistTypeLabel } from '../lib/format';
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
  isDesktop = true,
  isTablet = false,
  isMobile = false,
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
  const closeBtnRef = useRef(null);
  const sidebarRef = useRef(null);

  const isDrawerMode = isTablet || isMobile;
  const isModalDrawer = isDrawerMode && drawerOpen;
  const isRailMode = (isDesktop && collapsed) || (isTablet && !drawerOpen);
  const showExpandedContent = (isDesktop && !collapsed) || (isDrawerMode && drawerOpen);
  const toggleExpanded = isDesktop ? !collapsed : Boolean(drawerOpen);
  const toggleLabel = isDesktop
    ? (collapsed ? 'Expand library sidebar' : 'Collapse library sidebar')
    : (drawerOpen ? 'Close library drawer' : 'Expand library sidebar');
  const toggleTitle = isDesktop
    ? (collapsed ? 'Expand library' : 'Collapse library')
    : (drawerOpen ? 'Close library' : 'Expand library');

  useEffect(() => {
    if (isDrawerMode && drawerOpen) {
      closeBtnRef.current?.focus();
    }
  }, [isDrawerMode, drawerOpen]);

  useEffect(() => {
    if (!isModalDrawer) return undefined;

    function containTabFocus(event) {
      if (event.key !== 'Tab') return;
      const sidebar = sidebarRef.current;
      if (!sidebar) return;
      const items = [...sidebar.querySelectorAll(FOCUSABLE)].filter((item) => item.getClientRects().length);
      const active = document.activeElement;
      const boundary = event.shiftKey ? items[0] : items.at(-1);
      if (sidebar.contains(active) && active !== boundary) return;
      event.preventDefault();
      const target = event.shiftKey ? items.at(-1) : items[0];
      (target || closeBtnRef.current)?.focus();
    }

    document.addEventListener('keydown', containTabFocus);
    return () => document.removeEventListener('keydown', containTabFocus);
  }, [isModalDrawer]);

  const filteredPlaylists = useMemo(() => {
    if (typeFilter === 'all') return playlists;
    return playlists.filter((pl) => pl.playlist_type === typeFilter);
  }, [playlists, typeFilter]);

  return (
    <>
      {isDrawerMode && drawerOpen && (
        <div
          className="sidebar-backdrop"
          aria-hidden="true"
          onClick={() => onCloseDrawer?.()}
        />
      )}
      <aside
        id="library-sidebar"
        ref={sidebarRef}
        aria-label="Your Library"
        aria-modal={isModalDrawer ? 'true' : undefined}
        role={isModalDrawer ? 'dialog' : undefined}
        className={`library-sidebar ${isRailMode ? 'is-collapsed' : ''} ${drawerOpen ? 'is-drawer-open' : ''}`.trim()}
      >
        <div className="sidebar-head">
          {showExpandedContent ? (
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
          ) : (
            <button
              type="button"
              onClick={onToggleCollapse}
              className="icon-btn icon-btn-sm sidebar-expand-btn"
              aria-label={toggleLabel}
              aria-expanded={toggleExpanded}
              aria-controls="library-sidebar"
              title={toggleTitle}
            >
              <SidebarIcon width={16} height={16} />
            </button>
          )}

          {showExpandedContent && (
            <div className="sidebar-head-actions">
              <button
                type="button"
                onClick={() => {
                  onCreatePlaylist?.();
                  onCloseDrawer?.();
                }}
                className="icon-btn icon-btn-sm"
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
                className="icon-btn icon-btn-sm"
                aria-label="Create a blend playlist"
                title="Create blend"
              >
                <BlendIcon width={15} height={15} />
              </button>
              {isMobile && drawerOpen ? (
                <button
                  ref={closeBtnRef}
                  type="button"
                  onClick={() => onCloseDrawer?.()}
                  className="icon-btn icon-btn-sm"
                  aria-label="Close library drawer"
                  title="Close library"
                >
                  <CloseIcon width={16} height={16} />
                </button>
              ) : (
                <button
                  ref={isTablet && drawerOpen ? closeBtnRef : undefined}
                  type="button"
                  onClick={onToggleCollapse}
                  className="icon-btn icon-btn-sm"
                  aria-label={toggleLabel}
                  aria-expanded={toggleExpanded}
                  aria-controls="library-sidebar"
                  title={toggleTitle}
                >
                  <SidebarIcon width={15} height={15} />
                </button>
              )}
            </div>
          )}
        </div>

        {isRailMode && (
          <div className="sidebar-rail-actions">
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={() => {
                onNavigateLibrary();
                onCloseDrawer?.();
              }}
              aria-label="Open Track Library"
              aria-current={activeView === 'library' ? 'page' : undefined}
              title="Your Library"
            >
              <LibraryIcon width={18} height={18} />
            </button>
            <button
              type="button"
              onClick={() => {
                onCreatePlaylist?.();
                onCloseDrawer?.();
              }}
              className="icon-btn icon-btn-sm"
              aria-label="Create a new playlist"
              title="New playlist"
            >
              <PlusIcon width={16} height={16} />
            </button>
          </div>
        )}

        {showExpandedContent && playlists.length > 0 && (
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
            <button
              type="button"
              className="sidebar-pl-row"
              title="Listening Atlas"
              aria-label="Listening Atlas"
              aria-current={activeView === 'atlas' ? 'page' : undefined}
              onClick={() => { onNavigateAtlas(); onCloseDrawer?.(); }}
            >
              <span className="atlas-row-tile" aria-hidden="true"><AtlasIcon /></span>
              {showExpandedContent && (
                <span className="sidebar-pl-text min-w-0 flex-1">
                  <span className="sidebar-pl-title">Listening Atlas</span>
                </span>
              )}
            </button>
          )}
          {onNavigateLikes && (
            <button
              type="button"
              className="sidebar-pl-row sidebar-liked-row"
              aria-label={likesLoaded ? `Liked Songs, ${formatCount(likesCount)} tracks` : 'Liked Songs'}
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
              {showExpandedContent && (
                <span className="sidebar-pl-text min-w-0 flex-1">
                  <span className="sidebar-pl-title">Liked Songs</span>
                  <span className="sidebar-pl-meta">
                    {likesLoaded
                      ? `${formatCount(likesCount)} track${likesCount === 1 ? '' : 's'}`
                      : 'Pinned collection'}
                  </span>
                </span>
              )}
            </button>
          )}

          {driftCount > 0 && onOpenDrift && (
            <button
              type="button"
              className="sidebar-pl-row sidebar-drift-row"
              aria-label={`Sync updates, ${driftCount} playlist difference${driftCount === 1 ? '' : 's'}`}
              onClick={() => {
                onOpenDrift();
                onCloseDrawer?.();
              }}
              title={`${driftCount} playlist sync difference${driftCount === 1 ? '' : 's'}`}
            >
              <span className="drift-row-tile" aria-hidden="true">
                <DriftIcon width={16} height={16} />
              </span>
              {showExpandedContent && (
                <span className="sidebar-pl-text min-w-0 flex-1">
                  <span className="sidebar-pl-title">Sync updates</span>
                  <span className="sidebar-pl-meta">
                    {driftCount} playlist{driftCount === 1 ? '' : 's'} changed
                  </span>
                </span>
              )}
            </button>
          )}

          {loading && showExpandedContent && (
            <>
              <p className="visually-hidden" role="status" aria-live="polite">
                Loading playlists…
              </p>
              <SidebarSkeleton />
            </>
          )}

          {!loading && error && showExpandedContent && (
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

          {!loading && !error && playlists.length === 0 && showExpandedContent && (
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

          {!loading && !error && playlists.length > 0 && filteredPlaylists.length === 0 && showExpandedContent && (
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
                    aria-label={`${pl.title}, ${formatCount(pl.track_count)} track${Number(pl.track_count) === 1 ? '' : 's'}`}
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
                    {showExpandedContent && (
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
                    )}
                  </button>
                );
              })}
            </nav>
          )}
        </div>

        {showExpandedContent && (
          <div className="sidebar-foot">
            <div className="sidebar-foot-links">
              <span>Spotify</span>
              <span>YouTube</span>
              <span>SoundCloud</span>
              <span>Local uploads</span>
            </div>
            <span>Provider playback stays on the owning service.</span>
          </div>
        )}
      </aside>
    </>
  );
}
