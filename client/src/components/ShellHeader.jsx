import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import SearchBar from './SearchBar';
import { fetchMyAvatar } from '../api';
import { isTopOverlay, registerOverlay } from '../lib/overlayStack';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BlendIcon,
  DataIcon,
  HistoryIcon,
  HomeIcon,
  PlusIcon,
  ReviewIcon,
  SyncIcon,
  UploadIcon,
} from './ui/Icons';

const VIEWPORT_MARGIN = 8;

function HeaderMenu({
  label,
  triggerClassName,
  triggerContent,
  triggerTitle,
  items,
  align = 'right',
}) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const overlayId = useId();

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return undefined;
    }

    function updatePosition() {
      const trigger = triggerRef.current;
      const menu = menuRef.current;
      if (!trigger || !menu) return;
      const tRect = trigger.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const mRect = menu.getBoundingClientRect();
      const maxWidth = Math.max(180, vw - VIEWPORT_MARGIN * 2);
      const menuWidth = Math.min(Math.max(mRect.width || 212, 192), maxWidth);
      const naturalHeight = mRect.height || 200;

      let left = align === 'left' ? tRect.left : tRect.right - menuWidth;
      left = Math.min(Math.max(VIEWPORT_MARGIN, left), Math.max(VIEWPORT_MARGIN, vw - menuWidth - VIEWPORT_MARGIN));

      const availableBelow = Math.max(120, vh - tRect.bottom - VIEWPORT_MARGIN - 6);
      const top = Math.min(tRect.bottom + 6, Math.max(VIEWPORT_MARGIN, vh - Math.min(naturalHeight, availableBelow) - VIEWPORT_MARGIN));

      setCoords({
        top: Math.round(top),
        left: Math.round(left),
        maxWidth: Math.round(maxWidth),
        maxHeight: naturalHeight > availableBelow ? Math.round(availableBelow) : null,
      });
    }

    updatePosition();
    const rafId = window.requestAnimationFrame(updatePosition);
    window.addEventListener('resize', updatePosition);
    document.addEventListener('scroll', updatePosition, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updatePosition);
      document.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, align, items.length]);

  useEffect(() => {
    if (!open) return undefined;
    const unregister = registerOverlay(overlayId);
    const getButtons = () => Array.from(menuRef.current?.querySelectorAll('[role="menuitem"]:not([disabled])') || []);
    const rafId = window.requestAnimationFrame(() => getButtons()[0]?.focus());

    function handleOutside(event) {
      if (triggerRef.current?.contains(event.target) || menuRef.current?.contains(event.target)) return;
      setOpen(false);
    }

    function handleKeyDown(event) {
      if (!isTopOverlay(overlayId)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      const buttons = getButtons();
      if (!buttons.length) return;
      const idx = buttons.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        buttons[(idx + 1) % buttons.length]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        buttons[(idx - 1 + buttons.length) % buttons.length]?.focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        buttons[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        buttons[buttons.length - 1]?.focus();
      } else if (event.key === 'Tab') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    }

    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKeyDown, true);
      unregister();
    };
  }, [open, overlayId]);

  const portalTarget = typeof document !== 'undefined' ? document.body : null;

  return (
    <div className="header-menu-root">
      <button
        ref={triggerRef}
        type="button"
        className={triggerClassName}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={triggerTitle || label}
        onClick={() => setOpen((prev) => !prev)}
      >
        {triggerContent}
      </button>

      {open && portalTarget && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={label}
          className="context-menu is-portaled header-popover-menu"
          style={{
            position: 'fixed',
            top: coords ? `${coords.top}px` : '-9999px',
            left: coords ? `${coords.left}px` : '-9999px',
            zIndex: 120,
            visibility: coords ? 'visible' : 'hidden',
            maxWidth: coords ? `${coords.maxWidth}px` : undefined,
            ...(coords?.maxHeight ? { maxHeight: `${coords.maxHeight}px`, overflowY: 'auto' } : {}),
          }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          {items.map((item) => item.separator ? (
            <div key={item.id} className="header-menu-separator" role="separator" />
          ) : (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              className={`context-menu-item ${item.danger ? 'is-danger' : ''} ${item.active ? 'is-current' : ''}`.trim()}
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
                item.onSelect?.();
              }}
            >
              {item.icon && <span className="context-menu-icon" aria-hidden="true">{item.icon}</span>}
              <span className="min-w-0 flex-1">
                <span className="block">{item.label}</span>
                {item.hint && <span className="header-menu-hint block">{item.hint}</span>}
              </span>
            </button>
          ))}
        </div>,
        portalTarget
      )}
    </div>
  );
}

export default function ShellHeader({
  activeView,
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward,
  onNavigate,
  onSelectSearchTrack,
  onPlayNext,
  onAddToQueue,
  onOpenCredits,
  onRequestAddToPlaylist,
  onSaveToLibrary,
  onSubmitSearch,
  onOpenFullSearch,
  auth,
  onOpenAuth,
  onSignOut,
  onOpenBlend,
  onOpenUpload,
  onOpenSync,
  onOpenHistory,
  onOpenMatchReview,
  onOpenProfile,
  onOpenAccountData,
}) {
  const username = auth?.user?.username || '';
  const isAdmin = auth?.user?.role === 'Admin';
  const [avatarUrl, setAvatarUrl] = useState('');

  useEffect(() => {
    let active = true;
    let objectUrl = '';
    setAvatarUrl('');
    if (auth?.token) {
      fetchMyAvatar(auth.token).then((blob) => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setAvatarUrl(objectUrl);
      }).catch(() => {});
    }
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [auth?.token, auth?.user?.avatar_url, auth?.user?.avatar_version]);

  const actionMenuItems = [
    {
      id: 'blend',
      label: 'Blend',
      hint: 'Combine tastes with a listener',
      icon: <BlendIcon width={15} height={15} />,
      onSelect: onOpenBlend,
    },
    {
      id: 'upload',
      label: 'Upload',
      hint: 'Add your own audio file',
      icon: <UploadIcon width={15} height={15} />,
      onSelect: onOpenUpload,
    },
    {
      id: 'sync',
      label: 'Sync',
      hint: 'Import or export playlists',
      icon: <SyncIcon width={15} height={15} />,
      onSelect: onOpenSync,
    },
  ];

  const accountMenuItems = auth?.user ? [
    {
      id: 'profile',
      label: 'Profile',
      hint: 'Stats, Milestones, Atlas & Import JSON',
      icon: (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="8" r="4" />
          <path d="M5 20a7 7 0 0 1 14 0" />
        </svg>
      ),
      active: activeView === 'profile' || activeView === 'atlas',
      onSelect: onOpenProfile,
    },
    {
      id: 'history',
      label: 'History',
      icon: <HistoryIcon width={15} height={15} />,
      onSelect: onOpenHistory,
    },
    {
      id: 'review',
      label: 'Review',
      icon: <ReviewIcon width={15} height={15} />,
      onSelect: onOpenMatchReview,
    },
    {
      id: 'data',
      label: 'Data',
      icon: <DataIcon width={15} height={15} />,
      onSelect: onOpenAccountData,
    },
    ...(isAdmin ? [{
      id: 'admin',
      label: 'Admin',
      hint: 'Control Room dashboard',
      icon: (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M12 3 4 7v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V7l-8-4Z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
      ),
      active: activeView === 'admin',
      onSelect: () => onNavigate('admin'),
    }] : []),
    { id: 'sep-signout', separator: true },
    {
      id: 'sign-out',
      label: 'Sign out',
      danger: true,
      icon: (
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
        </svg>
      ),
      onSelect: onSignOut,
    },
  ] : [];

  return (
    <header className="shell-header">
      <div className="header-left">
        <button
          type="button"
          className="brand"
          onClick={() => onNavigate('home')}
          aria-label="OmniStream Home"
        >
          <img className="brand-icon" src="/omnistream-icon.webp" alt="" aria-hidden="true" />
          <span className="brand-word">OmniStream</span>
        </button>

        <div className="history-nav" role="group" aria-label="View history">
          <button
            type="button"
            className="history-circle-btn"
            disabled={!canGoBack}
            onClick={onGoBack}
            aria-label="Go back"
            title="Go back"
          >
            <ArrowLeftIcon />
          </button>
          <button
            type="button"
            className="history-circle-btn"
            disabled={!canGoForward}
            onClick={onGoForward}
            aria-label="Go forward"
            title="Go forward"
          >
            <ArrowRightIcon />
          </button>
        </div>
      </div>

      <div className="header-center">
        <button
          type="button"
          className="home-circle-btn"
          aria-current={activeView === 'home' ? 'page' : undefined}
          onClick={() => onNavigate('home')}
          aria-label="Home"
          title="Home"
        >
          <HomeIcon width={18} height={18} />
        </button>

        <SearchBar
          onSelectTrack={onSelectSearchTrack}
          onPlayNext={onPlayNext}
          onAddToQueue={onAddToQueue}
          onOpenCredits={onOpenCredits}
          onRequestAddToPlaylist={onRequestAddToPlaylist}
          onSaveToLibrary={onSaveToLibrary}
          onSubmitSearch={onSubmitSearch}
          onOpenFullSearch={onOpenFullSearch}
          onBrowseLibrary={() => onNavigate('library')}
          isLibraryActive={activeView === 'library'}
          token={auth?.token || ''}
          userId={auth?.user?.user_id ?? null}
        />
      </div>

      <div className="header-right">
        <button
          type="button"
          onClick={() => onNavigate('charts')}
          className="header-text-btn header-charts-btn"
          aria-current={activeView === 'charts' ? 'page' : undefined}
          aria-label="Open charts"
          title="Charts"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
          </svg>
          <span className="header-btn-label">Charts</span>
        </button>

        <HeaderMenu
          label="Create and sync actions"
          triggerTitle="Blend, Upload, Sync"
          triggerClassName="header-text-btn header-actions-trigger"
          triggerContent={
            <>
              <PlusIcon width={15} height={15} />
              <span className="header-btn-label">Actions</span>
            </>
          }
          items={actionMenuItems}
          align="right"
        />

        <span className="header-divider" aria-hidden="true" />

        <div className="account">
          {auth?.user ? (
            <HeaderMenu
              label={`Account menu for ${username}`}
              triggerTitle={username}
              triggerClassName="profile-trigger"
              triggerContent={
                <>
                  {avatarUrl ? (
                    <img className="avatar" src={avatarUrl} alt="" />
                  ) : (
                    <span className="avatar" aria-hidden="true">{username.slice(0, 2) || 'OS'}</span>
                  )}
                  <span className="account-name" title={username}>{username}</span>
                </>
              }
              items={accountMenuItems}
              align="right"
            />
          ) : (
            <button type="button" onClick={onOpenAuth} className="btn btn-primary btn-sm">
              Sign in
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
