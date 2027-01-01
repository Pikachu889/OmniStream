import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import {
  AlertIcon,
  CloseIcon,
  DriftIcon,
  HeartIcon,
  LibraryIcon,
  PlusIcon,
  RefreshIcon,
  SidebarIcon,
} from './ui/Icons';
import TrackArtwork from './ui/TrackArtwork';
import BlendAvatarStack from './ui/BlendAvatarStack';
import { FOCUSABLE, formatCount, playlistTypeLabel } from '../lib/format';
import { useLikesCount } from '../lib/likes';
import { normalizeBlendMembers } from '../lib/blendMembers';
import { measureIndicatorRect, shouldAnimateIndicator } from '../lib/travelingIndicator';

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
  driftCount = 0,
  onOpenDrift,
  onRetry,
  onCreatePlaylist,
  onCreateBlend,
  onImport,
}) {
  const [typeFilter, setTypeFilter] = useState('all');
  const [filterIndicator, setFilterIndicator] = useState(null);
  const [animateFilterIndicator, setAnimateFilterIndicator] = useState(false);
  const reduceMotion = useReducedMotion();
  const { count: likesCount, loaded: likesLoaded } = useLikesCount();
  const closeBtnRef = useRef(null);
  const sidebarRef = useRef(null);
  const filtersContainerRef = useRef(null);
  const filterBtnRefs = useRef({});
  const lastFilterKeyRef = useRef(null);
  const filterMeasuredRef = useRef(false);
  const filterReasonRef = useRef('mount');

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

  const showFilters = showExpandedContent && playlists.length > 0;

  useLayoutEffect(() => {
    if (!showFilters || reduceMotion) {
      setFilterIndicator(null);
      setAnimateFilterIndicator(false);
      filterMeasuredRef.current = false;
      lastFilterKeyRef.current = null;
      return undefined;
    }

    const container = filtersContainerRef.current;
    const measure = (reason) => {
      const activeEl = filterBtnRefs.current[typeFilter];
      const rect = measureIndicatorRect(container, activeEl);
      if (!rect) {
        setFilterIndicator(null);
        setAnimateFilterIndicator(false);
        return;
      }
      const shouldAnim = shouldAnimateIndicator({
        prevKey: lastFilterKeyRef.current,
        nextKey: typeFilter,
        hasMeasured: filterMeasuredRef.current,
        reduceMotion,
        reason,
      });
      filterMeasuredRef.current = true;
      lastFilterKeyRef.current = typeFilter;
      setAnimateFilterIndicator(shouldAnim);
      setFilterIndicator(rect);
    };

    const activeReason = filterReasonRef.current;
    filterReasonRef.current = 'layout';
    measure(activeReason);

    const handleResize = () => measure('resize');
    window.addEventListener('resize', handleResize);
    let ro = null;
    if (typeof ResizeObserver !== 'undefined' && container) {
      ro = new ResizeObserver(() => measure('resize'));
      ro.observe(container);
    }
    return () => {
      window.removeEventListener('resize', handleResize);
      ro?.disconnect();
    };
  }, [showFilters, typeFilter, drawerOpen, reduceMotion]);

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

        {showFilters && (
          <div
            ref={filtersContainerRef}
            className={`sidebar-filters${filterIndicator && !reduceMotion ? ' has-traveling-indicator' : ''}`}
          >
            {filterIndicator && !reduceMotion && (
              <span
                className={`traveling-pill-bg${animateFilterIndicator ? ' is-animating' : ''}`}
                aria-hidden="true"
                style={{
                  transform: `translate3d(${filterIndicator.left}px, ${filterIndicator.top}px, 0)`,
                  width: `${filterIndicator.width}px`,
                  height: `${filterIndicator.height}px`,
                }}
              />
            )}
            {TYPE_FILTERS.map((f) => (
              <button
                key={f.key}
                ref={(el) => {
                  if (el) filterBtnRefs.current[f.key] = el;
                  else delete filterBtnRefs.current[f.key];
                }}
                type="button"
                className="chip"
                aria-pressed={typeFilter === f.key}
                onClick={() => {
                  filterReasonRef.current = 'selection';
                  setTypeFilter(f.key);
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
        )}

        <div className="sidebar-scroll">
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
                const isBlend = pl.playlist_type === 'Blend';
                const blendInfo = isBlend ? normalizeBlendMembers(pl, { maxVisible: isRailMode ? 2 : 3 }) : null;
                const hasBlendMembers = Boolean(blendInfo && blendInfo.members.length > 0);
                const memberSuffix = hasBlendMembers ? ` · ${blendInfo.accessibleLabel}` : '';
                const baseLabel = `${pl.title}, ${formatCount(pl.track_count)} track${Number(pl.track_count) === 1 ? '' : 's'}${memberSuffix}`;
                const baseTitle = `${pl.title} · ${formatCount(pl.track_count)} tracks${memberSuffix}`;
                return (
                  <button
                    key={pl.playlist_id}
                    type="button"
                    className={`sidebar-pl-row${hasBlendMembers ? ' is-blend-row' : ''}`}
                    aria-label={baseLabel}
                    aria-current={isCurrent ? 'page' : undefined}
                    title={baseTitle}
                    onClick={() => {
                      onSelectPlaylist(pl.playlist_id);
                      onCloseDrawer?.();
                    }}
                  >
                    <span className="sidebar-pl-art-wrap">
                      <TrackArtwork
                        src={pl.cover_art_url}
                        title={pl.title}
                        artists={pl.owner_username || pl.playlist_type}
                        size={42}
                        active={isCurrent}
                      />
                      {hasBlendMembers && isRailMode && (
                        <BlendAvatarStack playlist={pl} rail maxVisible={2} />
                      )}
                    </span>
                    {showExpandedContent && (
                      <span className="sidebar-pl-text min-w-0 flex-1">
                        <span className="sidebar-pl-title-row">
                          <span className="sidebar-pl-title">{pl.title}</span>
                          {hasBlendMembers && (
                            <BlendAvatarStack playlist={pl} maxVisible={3} />
                          )}
                        </span>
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
