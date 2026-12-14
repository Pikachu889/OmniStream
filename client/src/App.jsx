import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  fetchPlaylistDetail,
  fetchPlaylists,
  fetchSmartShuffle,
  fetchTracks,
  addTrackToPlaylist,
  fetchTrackStream,
  fetchUsers,
  saveCatalogTrack,
} from './api';
import ShellHeader from './components/ShellHeader';
import LibrarySidebar from './components/LibrarySidebar';
import HomeView from './components/HomeView';
import TrackList from './components/TrackList';
import PlaylistView from './components/PlaylistView';
import ArtistView from './components/ArtistView';
import SearchResultsView from './components/SearchResultsView';
import AddToPlaylistDialog from './components/AddToPlaylistDialog';
import NowPlayingPanel from './components/NowPlayingPanel';
import AudioPlayer from './components/AudioPlayer';
import ImportExportModal from './components/ImportExportModal';
import BlendDialog from './components/BlendDialog';
import UploadModal from './components/UploadModal';
import AuthModal from './components/AuthModal';
import { HomeIcon, LibraryIcon, SearchIcon, SyncIcon } from './components/ui/Icons';
import { buildArtistDiscographies } from './lib/artists';
import { useLocalUploadSrc } from './lib/useLocalUploadSrc';
import {
  clearUpcomingQueue,
  enqueueLast,
  enqueueNext,
  playTrackImmediate,
  removeQueueEntry,
  replaceQueueWithTracks,
  stepQueue,
} from './lib/queue';

const AUTH_STORAGE_KEY = 'omnistream_auth';

const STARTER_TRACKS = [
  {
    title: 'Need 2',
    artists: 'Pinegrove',
    artwork_url: 'https://i.ytimg.com/vi/ZzdbigKn6Nw/hqdefault.jpg',
    sources: [
      {
        platform: 'Spotify',
        external_id: '1BDRKVuooLvqayamtAEV4z',
        canonical_url: 'https://open.spotify.com/track/1BDRKVuooLvqayamtAEV4z',
        embed_url: 'https://open.spotify.com/embed/track/1BDRKVuooLvqayamtAEV4z',
      },
      {
        platform: 'YouTube',
        external_id: 'ZzdbigKn6Nw',
        canonical_url: 'https://www.youtube.com/watch?v=ZzdbigKn6Nw',
        embed_url: 'https://www.youtube-nocookie.com/embed/ZzdbigKn6Nw',
      },
    ],
  },
  {
    title: 'Get Lucky',
    artists: 'Daft Punk, Pharrell Williams, Nile Rodgers',
    artwork_url: 'https://i.ytimg.com/vi/5NV6Rdv1a3I/hqdefault.jpg',
    sources: [
      {
        platform: 'Spotify',
        external_id: '2Foc5Q5nqNiosCNqttzHof',
        canonical_url: 'https://open.spotify.com/track/2Foc5Q5nqNiosCNqttzHof',
        embed_url: 'https://open.spotify.com/embed/track/2Foc5Q5nqNiosCNqttzHof',
      },
      {
        platform: 'YouTube',
        external_id: '5NV6Rdv1a3I',
        canonical_url: 'https://www.youtube.com/watch?v=5NV6Rdv1a3I',
        embed_url: 'https://www.youtube-nocookie.com/embed/5NV6Rdv1a3I',
      },
    ],
  },
];

function loadStoredAuth() {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export default function App() {
  const [tracks, setTracks] = useState([]);
  const [tracksLoading, setTracksLoading] = useState(true);
  const [tracksError, setTracksError] = useState('');

  const [playlists, setPlaylists] = useState([]);
  const [playlistsLoading, setPlaylistsLoading] = useState(true);
  const [playlistsError, setPlaylistsError] = useState('');

  const [users, setUsers] = useState([]);
  const [auth, setAuth] = useState(() => loadStoredAuth());
  const currentUserId = auth?.user?.user_id || null;
  const authToken = auth?.token || '';

  // Navigation & layout history state
  const [navHistory, setNavHistory] = useState([{ view: 'home', playlistId: null, artistName: '' }]);
  const [navIndex, setNavIndex] = useState(0);
  const currentNav = navHistory[navIndex] || { view: 'home', playlistId: null, artistName: '' };
  const activeView = currentNav.view;
  const selectedPlaylistId = currentNav.playlistId;
  const selectedArtistName = currentNav.artistName;

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [tabletDrawerOpen, setTabletDrawerOpen] = useState(false);
  const [rightPanelMode, setRightPanelMode] = useState('closed'); // 'now-playing' | 'queue' | 'closed'
  const [stageExpanded, setStageExpanded] = useState(false);

  // Selected playlist detail state
  const [playlistDetail, setPlaylistDetail] = useState(null);
  const [playlistDetailLoading, setPlaylistDetailLoading] = useState(false);
  const [playlistDetailError, setPlaylistDetailError] = useState('');
  const [playlistShuffled, setPlaylistShuffled] = useState(false);

  // Search state synced from SearchBar for SearchResultsView
  const [searchState, setSearchState] = useState({
    query: '',
    local_results: [],
    provider_results: [],
    provider_status: {},
    loading: false,
    error: '',
  });

  // Playback & client-side queue state
  const [activeTrack, setActiveTrack] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [stream, setStream] = useState(null);
  const [streamLoading, setStreamLoading] = useState(false);
  const [streamError, setStreamError] = useState('');
  const [preferredPlatform, setPreferredPlatform] = useState('');
  const [queueState, setQueueState] = useState({ queue: [], queueIndex: -1 });
  const [playHistory, setPlayHistory] = useState([]);

  // Modals
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncInitialMode, setSyncInitialMode] = useState('import');
  const [syncExportPlaylistId, setSyncExportPlaylistId] = useState('');
  const [blendOpen, setBlendOpen] = useState(false);
  const [blendTargetUserId, setBlendTargetUserId] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);
  const [playlistTrack, setPlaylistTrack] = useState(null);

  const { localAudioSrc, localNotice } = useLocalUploadSrc(activeTrack, stream, authToken);

  const artistDiscographies = useMemo(
    () => buildArtistDiscographies(tracks, STARTER_TRACKS),
    [tracks]
  );

  const selectedArtist = useMemo(
    () =>
      artistDiscographies.find(
        (a) => a.name.toLowerCase() === String(selectedArtistName || '').toLowerCase()
      ) || null,
    [artistDiscographies, selectedArtistName]
  );

  const navigateTo = useCallback(
    (nextEntry) => {
      setNavHistory((prev) => {
        const sliced = prev.slice(0, navIndex + 1);
        const top = sliced[sliced.length - 1];
        if (
          top &&
          top.view === nextEntry.view &&
          top.playlistId === nextEntry.playlistId &&
          top.artistName === nextEntry.artistName
        ) {
          return prev;
        }
        const updated = [...sliced, nextEntry];
        setNavIndex(updated.length - 1);
        return updated;
      });
    },
    [navIndex]
  );

  const loadLibrary = useCallback(async () => {
    setTracksLoading(true);
    setTracksError('');
    try {
      const data = await fetchTracks(50);
      setTracks(data.tracks || []);
    } catch (err) {
      setTracksError(err.message);
    } finally {
      setTracksLoading(false);
    }
  }, []);

  const loadPlaylists = useCallback(async () => {
    setPlaylistsLoading(true);
    setPlaylistsError('');
    try {
      const data = await fetchPlaylists(authToken);
      setPlaylists(data.playlists || []);
    } catch (err) {
      setPlaylistsError(err.message);
    } finally {
      setPlaylistsLoading(false);
    }
  }, [authToken]);

  useEffect(() => {
    loadLibrary();
    loadPlaylists();
    fetchUsers()
      .then((d) => setUsers(d.users || []))
      .catch(() => {});
  }, [loadLibrary, loadPlaylists]);

  const fetchDetailForId = useCallback(
    async (playlistId) => {
      if (!playlistId) return;
      setPlaylistDetailLoading(true);
      setPlaylistDetailError('');
      setPlaylistShuffled(false);
      try {
        const detail = await fetchPlaylistDetail(playlistId, authToken);
        setPlaylistDetail(detail);
      } catch (err) {
        setPlaylistDetail(null);
        setPlaylistDetailError(err.message);
      } finally {
        setPlaylistDetailLoading(false);
      }
    },
    [authToken]
  );

  const loadPlaylistDetail = useCallback(
    (playlistId) => {
      if (!playlistId) return;
      navigateTo({ view: 'playlist', playlistId, artistName: '' });
      fetchDetailForId(playlistId);
    },
    [navigateTo, fetchDetailForId]
  );

  // Sync playlist detail when navigating history or auth changes
  useEffect(() => {
    if (activeView === 'playlist' && selectedPlaylistId) {
      fetchDetailForId(selectedPlaylistId);
    }
  }, [activeView, selectedPlaylistId, authToken, fetchDetailForId]);

  useEffect(() => {
    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        if (stageExpanded) setStageExpanded(false);
        if (tabletDrawerOpen) setTabletDrawerOpen(false);
        return;
      }

      if (event.repeat) return;
      const target = event.target;
      const isEditing = target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName || '');
      const isMenuInteraction = target?.closest?.('[role="menu"], [role="menuitem"]');
      if (isEditing || isMenuInteraction || event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === '/' && !event.shiftKey) {
        event.preventDefault();
        document.getElementById('omni-search')?.focus();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        handleStepQueue(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        handleStepQueue(1);
      } else if ((event.key === ' ' || event.key === 'Spacebar') && !/^(BUTTON|A)$/.test(target?.tagName || '')) {
        event.preventDefault();
        togglePlayback();
      }
    }
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [stageExpanded, tabletDrawerOpen, activeTrack, isPlaying, queueState, playHistory, stream]);

  useEffect(() => {
    if (!activeTrack) setStageExpanded(false);
  }, [activeTrack]);

  const summary = useMemo(() => {
    const sources = tracks.reduce(
      (total, track) => total + (Number(track.available_sources) || 0),
      0
    );
    const duration = tracks.reduce(
      (total, track) => total + (Number(track.duration_seconds) || 0),
      0
    );
    return { sources, duration };
  }, [tracks]);

  function handleAuthenticated(data) {
    setAuth(data);
    try {
      localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(data));
    } catch {
      // Ignore storage errors
    }
  }

  function handleSignOut() {
    setAuth(null);
    setPlaylistTrack(null);
    try {
      localStorage.removeItem(AUTH_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  const resolveAndPlay = useCallback(
    async (track, platformOverride) => {
      if (!track) return;
      setRightPanelMode((prev) => (prev === 'closed' ? 'now-playing' : prev));
      setIsPlaying(false);

      if (track._kind === 'live') {
        setActiveTrack(track);
        setStreamLoading(false);
        setStreamError('');
        setStream({
          platform: track.provider,
          external_track_id: track.external_id,
          stream_uri: track.canonical_url,
          canonical_url: track.canonical_url,
          embed_url: track.embed_url,
          embed_valid: Boolean(track.playable && track.embed_url),
          fallback_triggered: false,
          cached: false,
        });
        return;
      }

      const platformToUse =
        platformOverride !== undefined ? platformOverride : preferredPlatform;
      setActiveTrack(track);
      setStreamLoading(true);
      setStreamError('');
      try {
        const resolved = await fetchTrackStream(
          track.master_track_id,
          platformToUse
        );
        setStream(resolved);
      } catch (err) {
        setStream(null);
        setStreamError(
          platformToUse && err.status >= 500
            ? 'This source could not be opened. Switch to Auto to use the available source.'
            : err.message
        );
      } finally {
        setStreamLoading(false);
      }
    },
    [preferredPlatform]
  );

  function handlePlayTrackDirect(track) {
    if (!track) return;
    setPlayHistory([]);
    setQueueState((prev) => playTrackImmediate(prev, track));
    resolveAndPlay(track);
  }

  function handlePlayAll(trackList) {
    const next = replaceQueueWithTracks(trackList, 0);
    setPlayHistory([]);
    setQueueState({ queue: next.queue, queueIndex: next.queueIndex });
    if (next.activeTrack) {
      resolveAndPlay(next.activeTrack);
    }
  }

  function handlePlayNext(track) {
    setQueueState((prev) => enqueueNext(prev, track));
    if (rightPanelMode === 'closed') {
      setRightPanelMode('queue');
    }
  }

  function handleAddToQueue(track) {
    setQueueState((prev) => enqueueLast(prev, track));
    if (rightPanelMode === 'closed') {
      setRightPanelMode('queue');
    }
  }

  function handlePlayQueueIndex(idx) {
    const entry = queueState.queue[idx];
    if (!entry) return;
    if (activeTrack && entry.track !== activeTrack) {
      setPlayHistory((prev) => [...prev, activeTrack].slice(-50));
    }
    setQueueState((prev) => {
      if (prev.queueIndex >= 0 && idx > prev.queueIndex) {
        const queue = prev.queue.filter((_, queueIdx) => queueIdx !== prev.queueIndex);
        return { queue, queueIndex: idx - 1 };
      }
      return { ...prev, queueIndex: idx };
    });
    resolveAndPlay(entry.track);
  }

  function handleStepQueue(delta) {
    if (delta < 0 && playHistory.length === 0 && queueState.queueIndex <= 0) return;
    if (delta < 0 && playHistory.length > 0) {
      const previousTrack = playHistory[playHistory.length - 1];
      const restored = replaceQueueWithTracks(
        [previousTrack, ...queueState.queue.map((entry) => entry.track)],
        0
      );
      setPlayHistory((prev) => prev.slice(0, -1));
      setQueueState({ queue: restored.queue, queueIndex: 0 });
      resolveAndPlay(previousTrack);
      return;
    }

    const target = stepQueue(queueState, delta);
    if (!target) return;
    if (delta > 0 && activeTrack) {
      setPlayHistory((prev) => [...prev, activeTrack].slice(-50));
    }
    setQueueState({ queue: target.queue, queueIndex: target.queueIndex });
    resolveAndPlay(target.track);
  }

  function togglePlayback() {
    if (!activeTrack) return;
    const nextPlaying = !isPlaying;
    const audio = document.querySelector('#now-playing-panel .persistent-host audio');
    const iframe = document.querySelector('#now-playing-panel .persistent-host iframe');

    if (audio) {
      if (nextPlaying) audio.play().catch(() => {});
      else audio.pause();
    } else if (stream?.platform === 'YouTube' && iframe?.contentWindow) {
      iframe.contentWindow.postMessage(
        JSON.stringify({ event: 'command', func: nextPlaying ? 'playVideo' : 'pauseVideo', args: [] }),
        '*'
      );
    }
    setIsPlaying(nextPlaying);
  }

  function handleRemoveQueueEntry(uid) {
    setQueueState((prev) => removeQueueEntry(prev, uid));
  }

  function handleClearQueue() {
    setQueueState((prev) => clearUpcomingQueue(prev));
  }

  function handleChangePlatform(nextPlatform) {
    setPreferredPlatform(nextPlatform);
    if (activeTrack) {
      resolveAndPlay(activeTrack, nextPlatform);
    }
  }

  async function handleSmartShuffle() {
    if (!playlistDetail) return;
    setPlaylistDetailLoading(true);
    setPlaylistDetailError('');
    try {
      const data = await fetchSmartShuffle(playlistDetail.playlist_id, currentUserId, authToken);
      setPlaylistDetail((prev) => {
        if (!prev) return prev;
        const known = new Map((prev.tracks || []).map((track) => [track.master_track_id, track]));
        const nextTracks = (data.tracks || []).map((track) => ({
          ...(known.get(track.master_track_id) || {}),
          ...track,
        }));
        return { ...prev, tracks: nextTracks };
      });
      setPlaylistShuffled(true);
    } catch (err) {
      setPlaylistDetailError(err.message);
    } finally {
      setPlaylistDetailLoading(false);
    }
  }

  function handleToggleSidebar() {
    if (window.innerWidth < 1024) {
      setTabletDrawerOpen((v) => !v);
    } else {
      setSidebarCollapsed((v) => !v);
    }
  }

  function handleToggleRightPanel(targetMode) {
    setRightPanelMode((prev) => {
      if (prev === targetMode) return 'closed';
      return targetMode;
    });
  }

  function openSyncModal(mode = 'import', exportPlaylistId = '') {
    setSyncInitialMode(mode);
    setSyncExportPlaylistId(exportPlaylistId ? String(exportPlaylistId) : '');
    setSyncOpen(true);
  }

  function focusSearch() {
    document.getElementById('omni-search')?.focus();
  }

  function requestSignIn(close) {
    close?.();
    setAuthOpen(true);
  }

  function requestAddToPlaylist(track) {
    if (!authToken) {
      setAuthOpen(true);
      return;
    }
    setPlaylistTrack(track);
  }

  async function handleAddTrackToPlaylist(track, playlistId) {
    let masterTrackId = track?.master_track_id;
    if (track?._kind === 'live' || !masterTrackId) {
      const saved = await saveCatalogTrack(track, authToken);
      masterTrackId = saved.master_track_id;
    }
    await addTrackToPlaylist(playlistId, masterTrackId, authToken);
    await loadPlaylists();
    if (activeView === 'playlist' && selectedPlaylistId === Number(playlistId)) {
      await fetchDetailForId(selectedPlaylistId);
    }
    await loadLibrary();
  }

  const canGoPrev = playHistory.length > 0 || (queueState.queue.length > 0 && queueState.queueIndex > 0);
  const canGoNext =
    queueState.queue.length > 0 &&
    (queueState.queueIndex < 0 || queueState.queueIndex < queueState.queue.length - 1);

  const canNavBack = navIndex > 0;
  const canNavForward = navIndex < navHistory.length - 1;

  return (
    <div className="app-shell">
      <ShellHeader
        activeView={activeView}
        canGoBack={canNavBack}
        canGoForward={canNavForward}
        onGoBack={() => canNavBack && setNavIndex((i) => Math.max(i - 1, 0))}
        onGoForward={() => canNavForward && setNavIndex((i) => Math.min(i + 1, navHistory.length - 1))}
        onNavigate={(view) => navigateTo({ view, playlistId: null, artistName: '' })}
        onSelectSearchTrack={(t) => handlePlayTrackDirect(t)}
        onSearchStateChange={setSearchState}
        onOpenFullSearch={() => navigateTo({ view: 'search', playlistId: null, artistName: '' })}
        auth={auth}
        onOpenAuth={() => setAuthOpen(true)}
        onSignOut={handleSignOut}
        onOpenBlend={() => {
          setBlendTargetUserId('');
          setBlendOpen(true);
        }}
        onOpenUpload={() => setUploadOpen(true)}
        onOpenSync={() => openSyncModal('import')}
      />

      <div className="shell-body">
        <LibrarySidebar
          playlists={playlists}
          loading={playlistsLoading}
          error={playlistsError}
          selectedPlaylistId={selectedPlaylistId}
          activeView={activeView}
          currentUserId={currentUserId}
          collapsed={sidebarCollapsed}
          drawerOpen={tabletDrawerOpen}
          onToggleCollapse={handleToggleSidebar}
          onCloseDrawer={() => setTabletDrawerOpen(false)}
          onSelectPlaylist={loadPlaylistDetail}
          onNavigateLibrary={() => navigateTo({ view: 'library', playlistId: null, artistName: '' })}
          onRetry={loadPlaylists}
          onCreateBlend={() => {
            setBlendTargetUserId('');
            setBlendOpen(true);
          }}
          onImport={() => openSyncModal('import')}
        />

        <main className="center-stage">
          {activeView === 'home' && (
            <HomeView
              auth={auth}
              tracks={tracks}
              tracksLoading={tracksLoading}
              tracksError={tracksError}
              playlists={playlists}
              playlistsLoading={playlistsLoading}
              playlistsError={playlistsError}
              users={users}
              artists={artistDiscographies}
              summary={summary}
              starterTracks={STARTER_TRACKS}
              activeTrackId={activeTrack?.master_track_id}
              onPlayTrack={(t) => handlePlayTrackDirect(t)}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onSelectPlaylist={loadPlaylistDetail}
              onSelectArtist={(name) =>
                navigateTo({ view: 'artist', playlistId: null, artistName: name })
              }
              onNavigateLibrary={() => navigateTo({ view: 'library', playlistId: null, artistName: '' })}
              onOpenAuth={() => setAuthOpen(true)}
              onOpenUpload={() => setUploadOpen(true)}
              onOpenSync={() => openSyncModal('import')}
              onBlendWithUser={(userId) => {
                setBlendTargetUserId(String(userId));
                setBlendOpen(true);
              }}
              onRetryAll={() => {
                loadLibrary();
                loadPlaylists();
              }}
            />
          )}

          {activeView === 'library' && (
            <TrackList
              tracks={tracks}
              loading={tracksLoading}
              error={tracksError}
              activeTrackId={activeTrack?.master_track_id}
              onPlayTrack={(t) => handlePlayTrackDirect(t)}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onRetry={loadLibrary}
              onUpload={() => setUploadOpen(true)}
              onImport={() => openSyncModal('import')}
              onSearchFocus={focusSearch}
              onSelectArtist={(name) =>
                navigateTo({ view: 'artist', playlistId: null, artistName: name })
              }
            />
          )}

          {activeView === 'playlist' && (
            <PlaylistView
              playlist={playlistDetail}
              loading={playlistDetailLoading}
              error={playlistDetailError}
              isShuffled={playlistShuffled}
              activeTrackId={activeTrack?.master_track_id}
              onPlayTrack={(t) => handlePlayTrackDirect(t)}
              onPlayAll={handlePlayAll}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onSmartShuffle={handleSmartShuffle}
              onRefresh={() => fetchDetailForId(selectedPlaylistId)}
              onExport={(playlistId) => openSyncModal('export', playlistId)}
              onSelectArtist={(name) =>
                navigateTo({ view: 'artist', playlistId: null, artistName: name })
              }
              onBackToLibrary={() => navigateTo({ view: 'library', playlistId: null, artistName: '' })}
            />
          )}

          {activeView === 'artist' && (
            <ArtistView
              artist={selectedArtist}
              activeTrack={activeTrack}
              onPlayTrack={(t) => handlePlayTrackDirect(t)}
              onPlayAll={handlePlayAll}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onBack={() =>
                canNavBack
                  ? setNavIndex((i) => Math.max(i - 1, 0))
                  : navigateTo({ view: 'home', playlistId: null, artistName: '' })
              }
            />
          )}

          {activeView === 'search' && (
            <SearchResultsView
              searchState={searchState}
              onSearchStateChange={setSearchState}
              onPlayTrack={(t) => handlePlayTrackDirect(t)}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onRequestAddToPlaylist={requestAddToPlaylist}
              onFocusSearch={focusSearch}
            />
          )}
        </main>

        <NowPlayingPanel
          mode={rightPanelMode}
          expanded={stageExpanded}
          onChangeMode={(mode) => setRightPanelMode(mode)}
          onToggleExpand={() => setStageExpanded((v) => !v)}
          onClose={() => setRightPanelMode('closed')}
          track={activeTrack}
          stream={stream}
          loading={streamLoading}
          error={streamError}
          localAudioSrc={localAudioSrc}
          localNotice={localNotice}
          preferredPlatform={preferredPlatform}
          onChangePlatform={handleChangePlatform}
          onUseAutoSource={() => handleChangePlatform('')}
          queue={queueState.queue}
          queueIndex={queueState.queueIndex}
          onPlayQueueIndex={handlePlayQueueIndex}
          onRemoveQueueEntry={handleRemoveQueueEntry}
          onClearQueue={handleClearQueue}
          onTrackEnded={() => handleStepQueue(1)}
          onPlaybackStateChange={setIsPlaying}
        />
      </div>

      <AudioPlayer
        track={activeTrack}
        stream={stream}
        loading={streamLoading}
        error={streamError}
        localAudioSrc={localAudioSrc}
        localNotice={localNotice}
        preferredPlatform={preferredPlatform}
        onChangePlatform={handleChangePlatform}
        rightPanelMode={rightPanelMode}
        stageExpanded={stageExpanded}
        onToggleRightPanel={handleToggleRightPanel}
        onToggleExpand={() => setStageExpanded((v) => !v)}
        isPlaying={isPlaying}
        onTogglePlay={togglePlayback}
        canGoPrev={canGoPrev}
        canGoNext={canGoNext}
        queueCount={queueState.queue.length}
        onPrev={() => handleStepQueue(-1)}
        onNext={() => handleStepQueue(1)}
      />

      <nav className="mobile-nav" aria-label="Mobile navigation">
        <button
          type="button"
          className="mobile-nav-btn"
          aria-current={activeView === 'home' ? 'page' : undefined}
          onClick={() => navigateTo({ view: 'home', playlistId: null, artistName: '' })}
        >
          <HomeIcon width={18} height={18} />
          <span>Home</span>
        </button>
        <button
          type="button"
          className="mobile-nav-btn"
          aria-current={activeView === 'search' ? 'page' : undefined}
          onClick={() => {
            navigateTo({ view: 'search', playlistId: null, artistName: '' });
            setTimeout(focusSearch, 0);
          }}
        >
          <SearchIcon width={18} height={18} />
          <span>Search</span>
        </button>
        <button
          type="button"
          className="mobile-nav-btn"
          aria-current={
            activeView === 'library' || activeView === 'playlist' || activeView === 'artist'
              ? 'page'
              : undefined
          }
          onClick={() => navigateTo({ view: 'library', playlistId: null, artistName: '' })}
        >
          <LibraryIcon width={18} height={18} />
          <span>Library</span>
        </button>
        <button
          type="button"
          className="mobile-nav-btn"
          onClick={() => openSyncModal('import')}
        >
          <SyncIcon width={18} height={18} />
          <span>Sync</span>
        </button>
      </nav>

      <ImportExportModal
        open={syncOpen}
        onClose={() => setSyncOpen(false)}
        playlists={playlists}
        authToken={authToken}
        initialMode={syncInitialMode}
        initialExportPlaylistId={syncExportPlaylistId}
        onSynced={() => {
          loadLibrary();
          loadPlaylists();
        }}
        onRequestSignIn={() => requestSignIn(() => setSyncOpen(false))}
      />

      <BlendDialog
        open={blendOpen}
        onClose={() => setBlendOpen(false)}
        currentUserId={currentUserId}
        users={users}
        authToken={authToken}
        initialTargetUserId={blendTargetUserId}
        onCreated={() => loadPlaylists()}
        onRequestSignIn={() => requestSignIn(() => setBlendOpen(false))}
      />

      <UploadModal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        authToken={authToken}
        onUploaded={() => loadLibrary()}
        onRequestSignIn={() => requestSignIn(() => setUploadOpen(false))}
      />

      <AddToPlaylistDialog
        open={Boolean(playlistTrack)}
        track={playlistTrack}
        playlists={playlists.filter((playlist) => ['Owner', 'Editor'].includes(playlist.user_permission))}
        onClose={() => setPlaylistTrack(null)}
        onAddTrack={handleAddTrackToPlaylist}
      />

      <AuthModal
        open={authOpen}
        onClose={() => setAuthOpen(false)}
        onAuthenticated={handleAuthenticated}
      />
    </div>
  );
}
