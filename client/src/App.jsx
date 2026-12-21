import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  fetchPlaylistDetail,
  fetchPlaylists,
  fetchSmartShuffle,
  fetchSavedTracks,
  fetchTrackSources,
  removeSavedTrack,
  addTracksToPlaylistBatch,
  recordListeningHistory,
  addTrackToPlaylist,
  fetchTrackStream,
  fetchUsers,
  saveCatalogTrack,
  searchCatalog,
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
import HistoryPanel from './components/HistoryPanel';
import MatchReviewModal from './components/MatchReviewModal';
import ProfilePage from './components/ProfilePage';
import StartupIntro from './components/StartupIntro';
import { DataIcon, HistoryIcon, HomeIcon, LibraryIcon, ReviewIcon, SearchIcon, SyncIcon } from './components/ui/Icons';
import { buildArtistDiscographies } from './lib/artists';
import { isPlayableArtistSearchResult } from './lib/artistSearch';
import { apiErrorText } from './lib/providerMessages';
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
const AdminDashboard = lazy(() => import('./components/AdminDashboard'));

function readPasswordResetToken() {
  if (typeof window === 'undefined') return '';
  const url = new URL(window.location.href);
  const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
  return hashParams.get('password_reset') || url.searchParams.get('password_reset') || '';
}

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
  const [libraryScope, setLibraryScope] = useState('saved');
  const [trackSources, setTrackSources] = useState([]);
  const [tracksLoading, setTracksLoading] = useState(true);
  const [tracksError, setTracksError] = useState('');

  const [playlists, setPlaylists] = useState([]);
  const [playlistsLoading, setPlaylistsLoading] = useState(true);
  const [playlistsError, setPlaylistsError] = useState('');

  const [users, setUsers] = useState([]);
  const [passwordResetToken, setPasswordResetToken] = useState(readPasswordResetToken);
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
  const [pendingSearchFocus, setPendingSearchFocus] = useState(false);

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
  const catalogSearchControllerRef = useRef(null);

  // Playback & client-side queue state
  const [activeTrack, setActiveTrack] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [stream, setStream] = useState(null);
  const playbackIdentity = `${activeTrack?._kind === 'live' ? activeTrack.external_id : activeTrack?.master_track_id || activeTrack?.title || ''}|${stream?.platform || ''}|${stream?.external_track_id || stream?.embed_url || ''}`;
  const playbackIdentityRef = useRef(playbackIdentity);
  playbackIdentityRef.current = playbackIdentity;
  const wantsAutoplayRef = useRef(false);
  const autoplayConfirmedRef = useRef(false);
  const suppressPauseIdentityRef = useRef(null);
  const handleProviderPlaybackState = useCallback((playing, eventIdentity) => {
    if (eventIdentity !== playbackIdentityRef.current) return;
    // Spotify emits pause as a track ends, and that event can arrive after the
    // queue has already moved on. Ignore pauses until the next embed confirms
    // it actually started, otherwise Spotify -> Spotify and Spotify -> YouTube
    // stay paused.
    if (!playing && wantsAutoplayRef.current && !autoplayConfirmedRef.current) return;
    if (!playing && suppressPauseIdentityRef.current != null && eventIdentity === suppressPauseIdentityRef.current) {
      return;
    }
    if (playing) autoplayConfirmedRef.current = true;
    if (!playing) wantsAutoplayRef.current = false;
    setIsPlaying(playing);
  }, []);

  useEffect(() => {
    if (!wantsAutoplayRef.current) return;
    if (suppressPauseIdentityRef.current != null && playbackIdentity === suppressPauseIdentityRef.current) return;
    setIsPlaying(true);
  }, [playbackIdentity]);
  const [streamLoading, setStreamLoading] = useState(false);
  const [streamError, setStreamError] = useState('');
  const [preferredPlatform, setPreferredPlatform] = useState('');
  const [queueState, setQueueState] = useState({ queue: [], queueIndex: -1 });
  const [playHistory, setPlayHistory] = useState([]);

  // Modals
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncWelcome, setSyncWelcome] = useState(false);
  const [syncInitialMode, setSyncInitialMode] = useState('import');
  const [syncExportPlaylistId, setSyncExportPlaylistId] = useState('');
  const [blendOpen, setBlendOpen] = useState(false);
  const [blendTargetUserId, setBlendTargetUserId] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(() => Boolean(passwordResetToken));
  const [historyOpen, setHistoryOpen] = useState(false);
  const [matchReviewOpen, setMatchReviewOpen] = useState(false);
  const [playlistTrack, setPlaylistTrack] = useState(null);

  const { localAudioSrc, localNotice } = useLocalUploadSrc(activeTrack, stream, authToken);

  useEffect(() => {
    if (!passwordResetToken || typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(url.hash.replace(/^#/, ''));
    if (hashParams.get('password_reset') === passwordResetToken) {
      hashParams.delete('password_reset');
      url.hash = hashParams.toString();
    }
    if (url.searchParams.get('password_reset') === passwordResetToken) {
      url.searchParams.delete('password_reset');
    }
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, [passwordResetToken]);

  const artistDiscographies = useMemo(
    () => buildArtistDiscographies(tracks, []),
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
          top.artistName === nextEntry.artistName &&
          (top.profileSection || 'profile') === (nextEntry.profileSection || 'profile')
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

  const loadLibrary = useCallback(async (scope = libraryScope) => {
    setTracksLoading(Boolean(authToken));
    setTracksError('');
    if (!authToken) {
      setTracks([]);
      setTracksLoading(false);
      return;
    }
    try {
      const data = await fetchSavedTracks(authToken, scope, 200);
      setTracks(data.tracks || []);
    } catch (err) {
      setTracksError(err.message);
    } finally {
      setTracksLoading(false);
    }
  }, [authToken, libraryScope]);

  const loadPlaylists = useCallback(async () => {
    setPlaylistsLoading(Boolean(authToken));
    setPlaylistsError('');
    if (!authToken) {
      setPlaylists([]);
      setPlaylistsLoading(false);
      return;
    }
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

  useEffect(() => {
    if (!authToken || !isPlaying || !activeTrack?.master_track_id || !stream?.platform) return undefined;
    let listenedSeconds = 0;
    const timer = window.setInterval(() => { listenedSeconds += 5; }, 5000);
    return () => {
      window.clearInterval(timer);
      if (listenedSeconds > 0) {
        recordListeningHistory({
          master_track_id: activeTrack.master_track_id,
          source_used: stream.platform,
          duration_listened_seconds: listenedSeconds,
        }, authToken).catch(() => {});
      }
    };
  }, [authToken, isPlaying, activeTrack?.master_track_id, stream?.platform]);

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

  function handleAuthenticated(data, isNewAccount = false) {
    setTracks([]);
    setPlaylists([]);
    setLibraryScope('saved');
    setAuth(data);
    try {
      localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(data));
    } catch {
      // Ignore storage errors
    }
    if (isNewAccount) {
      setSyncInitialMode('import');
      setSyncWelcome(true);
      setSyncOpen(true);
    }
  }

  function handleSignOut() {
    setTracks([]);
    setPlaylists([]);
    setLibraryScope('saved');
    setTrackSources([]);
    setAuth(null);
    setPlaylistTrack(null);
    try {
      localStorage.removeItem(AUTH_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }

  }

  function handleProfileUpdated(profile) {
    setAuth((current) => {
      if (!current) return current;
      const next = {
        ...current,
        user: {
          ...current.user,
          ...(profile.username ? { username: profile.username } : {}),
          ...('avatar_url' in profile ? { avatar_url: profile.avatar_url, avatar_version: Date.now() } : {}),
        },
      };
      try {
        localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  }

  const resolveAndPlay = useCallback(
    async (track, platformOverride, autoplay = false) => {
      if (!track) return;
      setRightPanelMode((prev) => (prev === 'closed' ? 'now-playing' : prev));
      if (autoplay) {
        wantsAutoplayRef.current = true;
        autoplayConfirmedRef.current = false;
        suppressPauseIdentityRef.current = playbackIdentityRef.current;
      } else {
        wantsAutoplayRef.current = false;
        autoplayConfirmedRef.current = false;
        suppressPauseIdentityRef.current = null;
      }
      setIsPlaying(autoplay);

      if (track._kind === 'live') {
        setActiveTrack(track);
        setTrackSources([{
          platform: track.provider,
          external_track_id: track.external_id,
          canonical_url: track.canonical_url,
          is_available: track.playable !== false,
        }]);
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
      setTrackSources([]);
      setStreamLoading(true);
      setStreamError('');
      try {
        if (authToken && track.master_track_id) {
          const sourceData = await fetchTrackSources(track.master_track_id, authToken);
          setTrackSources(sourceData.sources || []);
        }
        const resolved = await fetchTrackStream(
          track.master_track_id,
          platformToUse
        );
        setStream(resolved);
      } catch (err) {
        wantsAutoplayRef.current = false;
        autoplayConfirmedRef.current = false;
        setIsPlaying(false);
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
    [preferredPlatform, authToken]
  );

  function handlePlayTrackDirect(track) {
    if (!track) return;
    setPlayHistory([]);
    setQueueState((prev) => playTrackImmediate(prev, track));
    resolveAndPlay(track, undefined, true);
  }

  function handlePlayAll(trackList) {
    const next = replaceQueueWithTracks(trackList, 0);
    setPlayHistory([]);
    setQueueState({ queue: next.queue, queueIndex: next.queueIndex });
    if (next.activeTrack) {
      resolveAndPlay(next.activeTrack, undefined, true);
    }
  }

  function handleLibraryScopeChange(scope) {
    setLibraryScope(scope);
    loadLibrary(scope);
  }

  async function handleRemoveSavedTracks(trackIds) {
    const savedIds = trackIds.filter((trackId) => tracks.some(
      (track) => Number(track.master_track_id) === Number(trackId) && (track.is_saved === true || track.is_saved === 1 || track.is_saved === '1')
    ));
    if (!savedIds.length) return;
    await Promise.all(savedIds.map((trackId) => removeSavedTrack(trackId, authToken)));
    setTracks((previous) => previous.filter((track) => !savedIds.includes(Number(track.master_track_id))));
    await loadLibrary(libraryScope);
  }

  async function handleBatchAddToPlaylist(trackIds, playlistId) {
    if (!playlistId || !trackIds.length) return;
    await addTracksToPlaylistBatch(playlistId, trackIds, authToken);
    await loadPlaylists();
    if (activeView === 'playlist' && selectedPlaylistId === Number(playlistId)) await fetchDetailForId(selectedPlaylistId);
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
    resolveAndPlay(entry.track, undefined, true);
  }

  function handleStepQueue(delta, autoplay = true) {
    if (delta < 0 && playHistory.length === 0 && queueState.queueIndex <= 0) return;
    if (delta < 0 && playHistory.length > 0) {
      const previousTrack = playHistory[playHistory.length - 1];
      const restored = replaceQueueWithTracks(
        [previousTrack, ...queueState.queue.map((entry) => entry.track)],
        0
      );
      setPlayHistory((prev) => prev.slice(0, -1));
      setQueueState({ queue: restored.queue, queueIndex: 0 });
      resolveAndPlay(previousTrack, undefined, true);
      return;
    }

    const target = stepQueue(queueState, delta);
    if (!target) return;
    if (delta > 0 && activeTrack) {
      setPlayHistory((prev) => [...prev, activeTrack].slice(-50));
    }
    setQueueState({ queue: target.queue, queueIndex: target.queueIndex });
    resolveAndPlay(target.track, undefined, autoplay);
  }

  function togglePlayback() {
    if (!activeTrack) return;
    setIsPlaying((playing) => {
      if (playing) {
        wantsAutoplayRef.current = false;
        suppressPauseIdentityRef.current = null;
      }
      return !playing;
    });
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
      // Resolve the new source without dropping current playback; keep paused tracks paused.
      resolveAndPlay(activeTrack, nextPlatform, isPlaying);
    }
  }

  async function handleSmartShuffle() {
    if (!playlistDetail) return;
    setPlaylistDetailLoading(true);
    setPlaylistDetailError('');
    try {
      const data = await fetchSmartShuffle(playlistDetail.playlist_id, authToken);
      const known = new Map((playlistDetail.tracks || []).map((track) => [Number(track.master_track_id), track]));
      const nextTracks = (data.tracks || []).map((track) => ({
        ...(known.get(Number(track.master_track_id)) || {}),
        ...track,
      }));
      setPlaylistDetail((prev) => prev ? { ...prev, tracks: nextTracks } : prev);
      setPlaylistShuffled(true);

      // If this playlist is the active queue, apply the new order there too while
      // keeping the currently playing track selected.
      const playlistTrackIds = new Set(nextTracks.map((track) => Number(track.master_track_id)));
      const queueBelongsToPlaylist = queueState.queue.length > 0 && queueState.queue.every(
        (entry) => playlistTrackIds.has(Number(entry.track?.master_track_id))
      );
      if (activeTrack && playlistTrackIds.has(Number(activeTrack.master_track_id)) && queueBelongsToPlaylist) {
        const activeIndex = nextTracks.findIndex(
          (track) => Number(track.master_track_id) === Number(activeTrack.master_track_id)
        );
        if (activeIndex >= 0) {
          const shuffledQueue = replaceQueueWithTracks(nextTracks, activeIndex);
          setQueueState({ queue: shuffledQueue.queue, queueIndex: shuffledQueue.queueIndex });
        }
      }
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
    setSyncWelcome(false);
    setSyncExportPlaylistId(exportPlaylistId ? String(exportPlaylistId) : '');
    setSyncOpen(true);
  }

  function focusSearch() {
    for (const id of ['omni-search-mobile', 'omni-search']) {
      const input = document.getElementById(id);
      if (input && input.getClientRects().length > 0) {
        input.focus();
        return;
      }
    }
  }

  useEffect(() => {
    if (!pendingSearchFocus || activeView !== 'search') return undefined;
    const frame = window.requestAnimationFrame(() => {
      focusSearch();
      setPendingSearchFocus(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [pendingSearchFocus, activeView]);

  useEffect(() => () => catalogSearchControllerRef.current?.abort(), []);

  function requestSignIn(close) {
    close?.();
    setAuthOpen(true);
  }

  async function handleCatalogSearch(artists) {
    const artistNames = (Array.isArray(artists) ? artists : [artists])
      .map((artist) => String(artist || '').trim().slice(0, 100))
      .filter(Boolean)
      .slice(0, 5);
    if (!artistNames.length) return;
    const queryLabel = artistNames.join(', ');

    catalogSearchControllerRef.current?.abort();
    const controller = new AbortController();
    catalogSearchControllerRef.current = controller;
    navigateTo({ view: 'search', playlistId: null, artistName: '' });
    setSearchState({
      query: queryLabel,
      local_results: [],
      provider_results: [],
      provider_status: {},
      loading: true,
      error: '',
    });

    try {
      const outcomes = await Promise.allSettled(artistNames.map((artistName) => (
        searchCatalog(artistName, controller.signal, authToken, ['Spotify', 'YouTube'])
      )));
      if (controller.signal.aborted) return;

      const fulfilled = outcomes
        .map((outcome, index) => ({ outcome, artistName: artistNames[index] }))
        .filter(({ outcome }) => outcome.status === 'fulfilled');
      if (!fulfilled.length) {
        const failure = outcomes.find((outcome) => outcome.status === 'rejected')?.reason;
        throw failure || new Error('Search is unavailable right now.');
      }

      const seenTracks = new Set();
      const providerResults = [];
      const providerStatus = {};
      for (const provider of ['Spotify', 'YouTube']) {
        const providerStatuses = [];
        for (const { outcome, artistName } of fulfilled) {
          const data = outcome.value;
          if (data.provider_status?.[provider]) {
            providerStatuses.push(data.provider_status[provider]);
          }
          for (const track of data.provider_results || []) {
            if (track.provider !== provider || !isPlayableArtistSearchResult(track, artistName)) {
              continue;
            }
            const key = `${track.provider}:${track.external_id}`;
            if (seenTracks.has(key)) continue;
            seenTracks.add(key);
            providerResults.push({
              ...track,
              _kind: 'live',
              artists: Array.isArray(track.artists) ? track.artists.join(', ') : track.artists,
            });
          }
        }

        const matchedCount = providerResults.filter((track) => track.provider === provider).length;
        const successfulSearch = providerStatuses.some((status) => status.status === 'ok');
        providerStatus[provider] = successfulSearch
          ? { status: 'ok', count: matchedCount, retry_after_seconds: null }
          : providerStatuses[0] || {
              status: 'error',
              count: 0,
              retry_after_seconds: null,
              error: 'Search request failed',
            };
      }

      setSearchState({
        query: queryLabel,
        local_results: [],
        provider_results: providerResults,
        provider_status: providerStatus,
        loading: false,
        error: '',
      });
    } catch (error) {
      if (error.name !== 'AbortError' && !controller.signal.aborted) {
        setSearchState({
          query: queryLabel,
          local_results: [],
          provider_results: [],
          provider_status: {},
          loading: false,
          error: apiErrorText(error, 'Search is unavailable right now.'),
        });
      }
    } finally {
      if (catalogSearchControllerRef.current === controller) {
        catalogSearchControllerRef.current = null;
      }
    }
  }

  async function handleSaveToLibrary(track) {
    if (!authToken) {
      setAuthOpen(true);
      return;
    }
    if (track?._kind !== 'live') return;
    try {
      await saveCatalogTrack(track, authToken);
      await loadLibrary();
    } catch (err) {
      setTracksError(err.message || 'This provider result could not be saved.');
    }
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
      <StartupIntro />
      <ShellHeader
        activeView={activeView}
        canGoBack={canNavBack}
        canGoForward={canNavForward}
        onGoBack={() => canNavBack && setNavIndex((i) => Math.max(i - 1, 0))}
        onGoForward={() => canNavForward && setNavIndex((i) => Math.min(i + 1, navHistory.length - 1))}
        onNavigate={(view) => {
          if (view === 'admin' && auth?.user?.role !== 'Admin') return;
          navigateTo({ view, playlistId: null, artistName: '' });
        }}
        onSelectSearchTrack={(t) => handlePlayTrackDirect(t)}
        onPlayNext={handlePlayNext}
        onAddToQueue={handleAddToQueue}
        onRequestAddToPlaylist={requestAddToPlaylist}
        onSaveToLibrary={handleSaveToLibrary}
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
        onOpenHistory={() => setHistoryOpen(true)}
        onOpenMatchReview={() => setMatchReviewOpen(true)}
        onOpenProfile={() => navigateTo({ view: 'profile', profileSection: 'profile', playlistId: null, artistName: '' })}
        onOpenAccountData={() => navigateTo({ view: 'profile', profileSection: 'data', playlistId: null, artistName: '' })}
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

        <motion.main className="center-stage" layoutScroll>
          {activeView === 'home' && (
            <HomeView
              auth={auth}
              token={authToken}
              onCatalogSearch={handleCatalogSearch}
              tracks={tracks}
              tracksLoading={tracksLoading}
              tracksError={tracksError}
              playlists={playlists}
              playlistsLoading={playlistsLoading}
              playlistsError={playlistsError}
              users={users}
              artists={artistDiscographies}
              summary={summary}
              starterTracks={[]}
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
              onRequestAddToPlaylist={requestAddToPlaylist}
              playlists={playlists.filter((playlist) => ['Owner', 'Editor'].includes(playlist.user_permission))}
              scope={libraryScope}
              onScopeChange={handleLibraryScopeChange}
              onRemoveSaved={handleRemoveSavedTracks}
              onBatchAddToPlaylist={handleBatchAddToPlaylist}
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
              onSaveToLibrary={handleSaveToLibrary}
              onFocusSearch={focusSearch}
              token={authToken}
            />
          )}

          {activeView === 'profile' && auth?.user && (
            <ProfilePage
              token={authToken}
              section={currentNav.profileSection || 'profile'}
              onSectionChange={(profileSection) => navigateTo({ view: 'profile', profileSection, playlistId: null, artistName: '' })}
              onProfileUpdated={handleProfileUpdated}
              onDeleted={() => {
                handleSignOut();
                navigateTo({ view: 'home', playlistId: null, artistName: '' });
              }}
            />
          )}

          {activeView === 'profile' && !auth?.user && (
            <div className="state-block" role="alert">
              <h2>Sign in to view your profile</h2>
              <button type="button" className="btn btn-primary mt-3" onClick={() => setAuthOpen(true)}>Sign in</button>
            </div>
          )}

          {activeView === 'admin' && auth?.user?.role === 'Admin' && (
            <Suspense fallback={<div className="state-block" role="status">Opening the Control Room…</div>}>
              <AdminDashboard token={authToken} currentUserId={currentUserId} />
            </Suspense>
          )}

          {activeView === 'admin' && auth?.user?.role !== 'Admin' && (
            <div className="state-block" role="alert">
              <h2>Administrator access required</h2>
              <p>This account does not have permission to open the Control Room.</p>
            </div>
          )}
        </motion.main>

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
          sources={trackSources}
          onChangePlatform={handleChangePlatform}
          onUseAutoSource={() => handleChangePlatform('')}
          queue={queueState.queue}
          queueIndex={queueState.queueIndex}
          onPlayQueueIndex={handlePlayQueueIndex}
          onRemoveQueueEntry={handleRemoveQueueEntry}
          onClearQueue={handleClearQueue}
          isPlaying={isPlaying}
          playbackIdentity={playbackIdentity}
          onTrackEnded={(eventIdentity) => {
            if (eventIdentity !== playbackIdentityRef.current) return;
            handleStepQueue(1, true);
          }}
          onPlaybackStateChange={handleProviderPlaybackState}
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

      <nav className={`mobile-nav${auth?.user?.role === 'Admin' ? ' has-admin' : ''}`} aria-label="Mobile navigation">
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
            if (activeView === 'search') {
              focusSearch();
              return;
            }
            navigateTo({ view: 'search', playlistId: null, artistName: '' });
            setPendingSearchFocus(true);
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
        {auth?.user && (
          <>
            <button
              type="button"
              className="mobile-nav-btn"
              onClick={() => setHistoryOpen(true)}
              aria-label="Recently played history"
            >
              <HistoryIcon width={18} height={18} />
              <span>History</span>
            </button>
            <button
              type="button"
              className="mobile-nav-btn"
              onClick={() => setMatchReviewOpen(true)}
              aria-label="Review possible track matches"
            >
              <ReviewIcon width={18} height={18} />
              <span>Review</span>
            </button>
            <button
              type="button"
              className="mobile-nav-btn"
              aria-current={activeView === 'profile' && (currentNav.profileSection || 'profile') === 'profile' ? 'page' : undefined}
              onClick={() => navigateTo({ view: 'profile', profileSection: 'profile', playlistId: null, artistName: '' })}
              aria-label="Open profile"
            >
              <span className="mobile-nav-profile-mark" aria-hidden="true">{auth.user.username.slice(0, 1) || 'O'}</span>
              <span>Profile</span>
            </button>
            <button
              type="button"
              className="mobile-nav-btn"
              aria-current={activeView === 'profile' && currentNav.profileSection === 'data' ? 'page' : undefined}
              onClick={() => navigateTo({ view: 'profile', profileSection: 'data', playlistId: null, artistName: '' })}
              aria-label="Account data controls"
            >
              <DataIcon width={18} height={18} />
              <span>Data</span>
            </button>
            {auth.user.role === 'Admin' && (
              <button
                type="button"
                className="mobile-nav-btn"
                aria-current={activeView === 'admin' ? 'page' : undefined}
                onClick={() => navigateTo({ view: 'admin', playlistId: null, artistName: '' })}
                aria-label="Open admin dashboard"
              >
                <ReviewIcon width={18} height={18} />
                <span>Admin</span>
              </button>
            )}
          </>
        )}
      </nav>

      <ImportExportModal
        open={syncOpen}
        welcome={syncWelcome}
        onClose={() => {
          setSyncOpen(false);
          setSyncWelcome(false);
        }}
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

      <HistoryPanel
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        token={authToken}
        onPlayTrack={handlePlayTrackDirect}
      />

      <MatchReviewModal
        open={matchReviewOpen}
        onClose={() => setMatchReviewOpen(false)}
        token={authToken}
        onResolved={() => loadLibrary()}
      />

      <AuthModal
        open={authOpen}
        onClose={() => setAuthOpen(false)}
        onAuthenticated={handleAuthenticated}
        initialResetToken={passwordResetToken}
        onConsumeResetToken={() => setPasswordResetToken('')}
        onPasswordResetComplete={() => {
          if (auth) {
            handleSignOut();
            navigateTo({ view: 'home', playlistId: null, artistName: '' });
          }
        }}
      />
    </div>
  );
}
