import { useEffect, useState } from 'react';
import SearchBar from './SearchBar';
import { AtlasIcon } from './ListeningAtlasView';
import { fetchMyAvatar } from '../api';
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BlendIcon,
  HomeIcon,
  ReviewIcon,
  SyncIcon,
  UploadIcon,
} from './ui/Icons';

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
        {isAdmin && (
          <button
            type="button"
            onClick={() => onNavigate('admin')}
            className="header-text-btn header-admin-btn"
            aria-current={activeView === 'admin' ? 'page' : undefined}
            aria-label="Open admin dashboard"
          >
            <ReviewIcon width={15} height={15} />
            <span>Admin</span>
          </button>
        )}
        <div className="header-links">
          <button
            type="button"
            onClick={() => onNavigate('charts')}
            className="header-text-btn"
            aria-current={activeView === 'charts' ? 'page' : undefined}
            aria-label="Open charts"
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
            </svg>
            <span>Charts</span>
          </button>
          <button
            type="button"
            onClick={onOpenBlend}
            className="header-text-btn"
            aria-label="Create a blend playlist"
          >
            <BlendIcon width={15} height={15} />
            <span>Blend</span>
          </button>
          <button
            type="button"
            onClick={onOpenUpload}
            className="header-text-btn"
            aria-label="Upload audio"
          >
            <UploadIcon width={15} height={15} />
            <span>Upload</span>
          </button>
          <button
            type="button"
            onClick={onOpenSync}
            className="header-text-btn"
            aria-label="Import or export playlists with a provider"
          >
            <SyncIcon width={15} height={15} />
            <span>Sync</span>
          </button>
          {auth?.user && <>
            <button type="button" onClick={() => onNavigate('atlas')} className="header-text-btn header-atlas-btn"
              aria-current={activeView === 'atlas' ? 'page' : undefined} aria-label="Open Listening Atlas">
              <AtlasIcon width={16} height={16} />
              <span>Atlas</span>
            </button>
            <button type="button" onClick={onOpenHistory} className="header-text-btn" aria-label="Recently played history"><span>History</span></button>
            <button type="button" onClick={onOpenMatchReview} className="header-text-btn" aria-label="Review possible track matches"><span>Review</span></button>
            <button type="button" onClick={onOpenAccountData} className="header-text-btn" aria-label="Account data controls"><span>Data</span></button>
          </>}
        </div>

        <span className="header-divider" aria-hidden="true" />

        <div className="account">
          {auth?.user ? (
            <>
              <button type="button" className="profile-trigger" onClick={onOpenProfile} aria-label={`Open profile for ${username}`}>
                {avatarUrl ? <img className="avatar" src={avatarUrl} alt="" /> : <span className="avatar" aria-hidden="true">{username.slice(0, 2) || 'OS'}</span>}
                <span className="account-name" title={username}>{username}</span>
              </button>
              <button type="button" onClick={onSignOut} className="btn btn-ghost btn-sm">
                Sign out
              </button>
            </>
          ) : (
            <button type="button" onClick={onOpenAuth} className="btn btn-primary">
              Sign in
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
