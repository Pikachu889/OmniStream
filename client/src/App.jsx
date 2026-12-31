import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  fetchLikedTracks,
  fetchListeningCounts,
  fetchPlaylistDetail,
  fetchPlaylistDrift,
  fetchPlaylists,
  fetchSmartShuffle,
  fetchSavedTracks,
  fetchTrackSources,
  removeSavedTrack,
  removeTrackFromPlaylist,
  resolvePlaybackFallback,
  resolveStrictPlayback,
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
import LikedSongsView from './components/LikedSongsView';
import PlaylistView from './components/PlaylistView';
import ArtistView from './components/ArtistView';
import SearchResultsView from './components/SearchResultsView';
import AddToPlaylistDialog from './components/AddToPlaylistDialog';
import NowPlayingPanel from './components/NowPlayingPanel';
import AudioPlayer from './components/AudioPlayer';
import ImportExportModal from './components/ImportExportModal';
import PlaylistDriftModal from './components/PlaylistDriftModal';
import BlendDialog from './components/BlendDialog';
import CreatePlaylistDialog from './components/CreatePlaylistDialog';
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
import { likesStore } from './lib/likes';
import {
  advanceOccurrenceProgress,
  buildOccurrencePayload,
  buildStatsKey,
  createOccurrenceState,
  generateOccurrenceId,
} from './lib/listeningOccurrence';
import {
  isSameResolvedSource,
  loadPlaybackSession,
  savePlaybackSession,
} from './lib/playbackSession';
import {
  clearUpcomingQueue,
  enqueueLast,
  enqueueNext,
  playTrackImmediate,
  removeQueueEntry,
  replaceQueueWithTracks,
  restoreQueueEntries,
  shuffleQueueEntries,
  stepQueueWithOptions,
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
  const accountEpochRef = useRef(0);
  const prevAccountIdRef = useRef(currentUserId);
  const currentUserIdRef = useRef(currentUserId);
  currentUserIdRef.current = currentUserId;
  const authTokenRef = useRef(authToken);
  authTokenRef.current = authToken;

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
  const [playlistActionError, setPlaylistActionError] = useState('');
  const [playlistShuffled, setPlaylistShuffled] = useState(false);
  const [removingTrackIds, setRemovingTrackIds] = useState(() => new Set());
  const selectedPlaylistIdRef = useRef(selectedPlaylistId);
  selectedPlaylistIdRef.current = selectedPlaylistId;
  const playlistDetailSeqRef = useRef(0);
  const playlistMutationEpochRef = useRef(0);

  // Centralized full catalog search state & generation counter
  const [searchState, setSearchState] = useState({
    query: '',
    local_results: [],
    provider_results: [],
    groups: [],
    artist_results: [],
    album_results: [],
    next_page_token: null,
    provider_status: {},
    loading: false,
    error: '',
  });
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const catalogSearchControllerRef = useRef(null);
  const searchGenRef = useRef(0);

  // Track stats (separate per-source counts, never summed)
  const [statsByKey, setStatsByKey] = useState({});
  const statsAbortRef = useRef(null);
  const [noticeBanner, setNoticeBanner] = useState('');
  const noticeTimerRef = useRef(0);

  // Playlist drift detection state
  const [driftState, setDriftState] = useState({ links: [], partial: false, checked: false });
  const [driftOpen, setDriftOpen] = useState(false);
  const driftAbortRef = useRef(null);
  const driftCheckedKeyRef = useRef('');
  const driftAutoOpenedKeyRef = useRef('');

  // Playback & client-side queue state
  const [activeTrack, setActiveTrack] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [stream, setStream] = useState(null);
  const [sourceGeneration, setSourceGeneration] = useState(0);
  const [repeatMode, setRepeatMode] = useState('off'); // 'off' | 'all' | 'one'
  const [shuffle, setShuffle] = useState(false);
  const [volume, setVolume] = useState(1);
  const [positionSeconds, setPositionSeconds] = useState(0);
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [pendingSeekSeconds, setPendingSeekSeconds] = useState(null);
  const [replayToken, setReplayToken] = useState(0);
  const [restoredPaused, setRestoredPaused] = useState(false);

  const playbackIdentity = `${activeTrack?._kind === 'live' ? activeTrack.external_id : activeTrack?.master_track_id || activeTrack?.title || ''}|${stream?.platform || ''}|${stream?.external_track_id || stream?.embed_url || ''}`;
  const playbackIdentityRef = useRef(playbackIdentity);
  playbackIdentityRef.current = playbackIdentity;
  const wantsAutoplayRef = useRef(false);
  const autoplayConfirmedRef = useRef(false);
  const suppressPauseIdentityRef = useRef(null);
  const lastResolvedRef = useRef(null);
  const playbackContextRef = useRef(null);
  const baseQueueRef = useRef(null);
  const positionSecondsRef = useRef(0);
  const durationSecondsRef = useRef(0);
  const occurrenceRef = useRef(null);
  const lastSessionWriteAtRef = useRef(0);
  const hydratedAccountRef = useRef(null);
  const pendingRestoreSeekRef = useRef(null);
  const repeatModeRef = useRef(repeatMode);
  repeatModeRef.current = repeatMode;
  const shuffleRef = useRef(shuffle);
  shuffleRef.current = shuffle;
  const volumeRef = useRef(volume);
  volumeRef.current = volume;

  const showNotice = useCallback((message) => {
    if (!message) return;
    setNoticeBanner(String(message));
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNoticeBanner(''), 4200);
  }, []);

  useEffect(() => () => {
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
  }, []);

  const handleProviderPlaybackState = useCallback((playing, eventIdentity, eventSourceGen) => {
    if (eventSourceGen != null && eventSourceGen !== playSessionRef.current.sessionId) return;
    if (eventIdentity !== playbackIdentityRef.current) return;
    if (!playing && wantsAutoplayRef.current && !autoplayConfirmedRef.current) return;
    if (!playing && suppressPauseIdentityRef.current != null && eventIdentity === suppressPauseIdentityRef.current) {
      return;
    }
    if (playing) {
      autoplayConfirmedRef.current = true;
      setRestoredPaused(false);
    }
    if (!playing) wantsAutoplayRef.current = false;
    setIsPlaying(playing);
  }, []);

  useEffect(() => {
    if (!wantsAutoplayRef.current) return;
    if (suppressPauseIdentityRef.current != null && playbackIdentity === suppressPauseIdentityRef.current) return;
    setIsPlaying(true);
  }, [playbackIdentity]);
  const [streamLoading, setStreamLoading] = useState(false);
  const [fallbackLoading, setFallbackLoading] = useState(false);
  const [streamError, setStreamError] = useState('');
  const [fallbackExhausted, setFallbackExhausted] = useState(null);
  const [preferredPlatform, setPreferredPlatform] = useState('');
  const [queueState, setQueueState] = useState({ queue: [], queueIndex: -1 });
  const [playHistory, setPlayHistory] = useState([]);
  const activeTrackRef = useRef(activeTrack);
  activeTrackRef.current = activeTrack;
  const streamRef = useRef(stream);
  streamRef.current = stream;
  const queueStateRef = useRef(queueState);
  queueStateRef.current = queueState;
  const preferredPlatformRef = useRef(preferredPlatform);
  preferredPlatformRef.current = preferredPlatform;
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const playSessionRef = useRef({
    sessionId: 0,
    excludedPlatforms: new Set(),
    inFlight: false,
    fallbackAbortController: null,
    streamAbortController: null,
    autoplay: false,
    strict: false,
  });

  useEffect(() => () => {
    playSessionRef.current.fallbackAbortController?.abort();
    playSessionRef.current.streamAbortController?.abort();
    catalogSearchControllerRef.current?.abort();
    statsAbortRef.current?.abort();
    driftAbortRef.current?.abort();
  }, []);

  // Modals
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncWelcome, setSyncWelcome] = useState(false);
  const [syncInitialMode, setSyncInitialMode] = useState('import');
  const [syncExportPlaylistId, setSyncExportPlaylistId] = useState('');
  const [createPlaylistOpen, setCreatePlaylistOpen] = useState(false);
  const [blendOpen, setBlendOpen] = useState(false);
  const [blendTargetUserId, setBlendTargetUserId] = useState('');
  const [uploadOpen, setUploadOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(() => Boolean(passwordResetToken));
  const [historyOpen, setHistoryOpen] = useState(false);
  const [matchReviewOpen, setMatchReviewOpen] = useState(false);
  const [playlistTrack, setPlaylistTrack] = useState(null);

  const anyOtherModalOpen = Boolean(
    authOpen ||
    syncOpen ||
    uploadOpen ||
    blendOpen ||
    createPlaylistOpen ||
    matchReviewOpen ||
    historyOpen ||
    playlistTrack
  );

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

  const fetchStatsForTracks = useCallback(async (items = []) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const queries = [];
    const seen = new Set();
    for (const track of items) {
      if (!track) continue;
      const key = buildStatsKey(track);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (track.master_track_id != null) {
        queries.push({ master_track_id: Number(track.master_track_id) });
      } else if (track.provider && track.external_id) {
        queries.push({ provider: String(track.provider), external_id: String(track.external_id) });
      }
      if (queries.length >= 50) break;
    }
    if (!queries.length) return;

    const capturedEpoch = accountEpochRef.current;
    statsAbortRef.current?.abort();
    const controller = new AbortController();
    statsAbortRef.current = controller;

    try {
      const data = await fetchListeningCounts(queries, authTokenRef.current, controller.signal);
      if (controller.signal.aborted || capturedEpoch !== accountEpochRef.current) return;
      const rows = data?.counts || [];
      if (!rows.length) return;
      setStatsByKey((prev) => {
        const next = { ...prev };
        for (const row of rows) {
          if (row.master_track_id != null) next[`local:${row.master_track_id}`] = row;
          if (row.provider && row.external_id) next[`live:${row.provider}:${row.external_id}`] = row;
          if (row.key && row.master_track_id == null && !(row.provider && row.external_id)) next[row.key] = row;
        }
        return next;
      });
    } catch {
      // Ignore silent stats errors
    } finally {
      if (statsAbortRef.current === controller) statsAbortRef.current = null;
    }
  }, []);

  const persistCurrentSession = useCallback((userIdOverride) => {
    const targetUserId = userIdOverride !== undefined ? userIdOverride : currentUserIdRef.current;
    const qs = queueStateRef.current;
    const currentUid = qs.queueIndex >= 0 && qs.queue[qs.queueIndex]
      ? qs.queue[qs.queueIndex].uid
      : null;
    savePlaybackSession(targetUserId, {
      v: 1,
      savedAt: Date.now(),
      queue: qs.queue,
      currentUid,
      activeTrack: activeTrackRef.current,
      requestedPlatform: preferredPlatformRef.current,
      lastResolved: lastResolvedRef.current,
      positionSeconds: positionSecondsRef.current,
      repeat: repeatModeRef.current,
      shuffle: shuffleRef.current,
      volume: volumeRef.current,
      context: playbackContextRef.current,
      occurrenceId: occurrenceRef.current?.occurrenceId || null,
      measuredSeconds: occurrenceRef.current?.measuredSeconds || 0,
    });
    lastSessionWriteAtRef.current = Date.now();
  }, []);

  const abortAllInFlight = useCallback(() => {
    playSessionRef.current.fallbackAbortController?.abort();
    playSessionRef.current.streamAbortController?.abort();
    playSessionRef.current.fallbackAbortController = null;
    playSessionRef.current.streamAbortController = null;
    playSessionRef.current.inFlight = false;
    playSessionRef.current.sessionId += 1;
    catalogSearchControllerRef.current?.abort();
    catalogSearchControllerRef.current = null;
    searchGenRef.current += 1;
    statsAbortRef.current?.abort();
    statsAbortRef.current = null;
    driftAbortRef.current?.abort();
    driftAbortRef.current = null;
  }, []);

  const loadLibrary = useCallback(async (scope = libraryScope) => {
    const capturedEpoch = accountEpochRef.current;
    const token = authTokenRef.current;
    setTracksLoading(Boolean(token));
    setTracksError('');
    if (!token) {
      setTracks([]);
      setTracksLoading(false);
      return;
    }
    try {
      const data = await fetchSavedTracks(token, scope, 200);
      if (capturedEpoch !== accountEpochRef.current) return;
      const list = data.tracks || [];
      setTracks(list);
      likesStore.hydrateFromTracks(list, token);
      fetchStatsForTracks(list.slice(0, 50));
    } catch (err) {
      if (capturedEpoch === accountEpochRef.current) setTracksError(err.message);
    } finally {
      if (capturedEpoch === accountEpochRef.current) setTracksLoading(false);
    }
  }, [authToken, libraryScope, fetchStatsForTracks]);

  const loadPlaylists = useCallback(async ({ silent = false } = {}) => {
    const capturedEpoch = accountEpochRef.current;
    const token = authTokenRef.current;
    if (!silent) {
      setPlaylistsLoading(Boolean(token));
      setPlaylistsError('');
    }
    if (!token) {
      setPlaylists([]);
      setPlaylistsLoading(false);
      return;
    }
    try {
      const data = await fetchPlaylists(token);
      if (capturedEpoch !== accountEpochRef.current) return;
      setPlaylists(data.playlists || []);
    } catch (err) {
      if (!silent && capturedEpoch === accountEpochRef.current) setPlaylistsError(err.message);
    } finally {
      if (!silent && capturedEpoch === accountEpochRef.current) setPlaylistsLoading(false);
    }
  }, [authToken]);

  const runDriftCheck = useCallback(async (force = false) => {
    const token = authTokenRef.current;
    const userId = currentUserIdRef.current;
    if (!token || !userId) return;
    const key = `${userId}:${accountEpochRef.current}`;
    if (!force && driftCheckedKeyRef.current === key) return;
    driftCheckedKeyRef.current = key;

    const capturedEpoch = accountEpochRef.current;
    driftAbortRef.current?.abort();
    const controller = new AbortController();
    driftAbortRef.current = controller;

    try {
      const data = await fetchPlaylistDrift(token, controller.signal);
      if (controller.signal.aborted || capturedEpoch !== accountEpochRef.current) return;
      setDriftState({
        links: Array.isArray(data?.links) ? data.links : [],
        partial: Boolean(data?.partial),
        checked: true,
      });
    } catch {
      if (controller.signal.aborted || capturedEpoch !== accountEpochRef.current) return;
      setDriftState((prev) => ({ ...prev, checked: true }));
    } finally {
      if (driftAbortRef.current === controller) driftAbortRef.current = null;
    }
  }, []);

  useEffect(() => {
    likesStore.setAccount(authToken, currentUserId);
    loadLibrary();
    loadPlaylists();
    fetchUsers()
      .then((d) => setUsers(d.users || []))
      .catch(() => {});

    if (authToken && currentUserId) {
      const capturedEpoch = accountEpochRef.current;
      fetchLikedTracks(authToken, { limit: 1 })
        .then((res) => {
          if (capturedEpoch === accountEpochRef.current && typeof res?.total_count === 'number') {
            likesStore.setTotalCount(res.total_count);
          }
        })
        .catch(() => {});
      runDriftCheck(false);
    }
  }, [authToken, currentUserId, loadLibrary, loadPlaylists, runDriftCheck]);

  // Auto-open drift modal ONLY when unsuppressed drift exists and NO other modal is open
  const unsuppressedDriftLinks = useMemo(
    () => (driftState.links || []).filter((link) => link.status === 'drift' && !link.suppressed),
    [driftState.links]
  );

  useEffect(() => {
    if (!authToken || !currentUserId || !driftState.checked) return;
    if (unsuppressedDriftLinks.length === 0) return;
    if (anyOtherModalOpen) return;
    const autoKey = `${currentUserId}:${accountEpochRef.current}:${unsuppressedDriftLinks.map((l) => `${l.link_id}:${l.revision || ''}`).join(',')}`;
    if (driftAutoOpenedKeyRef.current === autoKey) return;
    driftAutoOpenedKeyRef.current = autoKey;
    setDriftOpen(true);
  }, [authToken, currentUserId, driftState.checked, unsuppressedDriftLinks, anyOtherModalOpen]);

  // Persist playback session on visibilitychange (hidden) and pagehide
  useEffect(() => {
    function handleFlush() {
      if (hydratedAccountRef.current !== (currentUserIdRef.current ?? 'guest')) return;
      persistCurrentSession();
    }
    function handleVisibility() {
      if (document.visibilityState === 'hidden') handleFlush();
    }
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('pagehide', handleFlush);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('pagehide', handleFlush);
    };
  }, [persistCurrentSession]);

  // Save session whenever durable playback preferences or queue change
  useEffect(() => {
    const scope = currentUserId ?? 'guest';
    if (hydratedAccountRef.current !== scope) return;
    persistCurrentSession();
  }, [currentUserId, queueState, activeTrack, preferredPlatform, repeatMode, shuffle, volume, persistCurrentSession]);

  const submitQualifiedOccurrence = useCallback((track, streamObj) => {
    const token = authTokenRef.current;
    const occ = occurrenceRef.current;
    if (!token || !occ || occ.submitted || occ.submitting) return;
    const payload = buildOccurrencePayload(occ, track, streamObj);
    if (!payload) return;

    const capturedEpoch = accountEpochRef.current;
    const capturedOccId = occ.occurrenceId;
    occ.submitting = true;

    recordListeningHistory(payload, token)
      .then(() => {
        if (capturedEpoch !== accountEpochRef.current) return;
        if (occurrenceRef.current?.occurrenceId === capturedOccId) {
          occurrenceRef.current.submitted = true;
          occurrenceRef.current.submitting = false;
        }
        if (track) fetchStatsForTracks([track]);
      })
      .catch(() => {
        if (capturedEpoch !== accountEpochRef.current) return;
        if (occurrenceRef.current?.occurrenceId === capturedOccId) {
          occurrenceRef.current.submitting = false;
        }
      });
  }, [fetchStatsForTracks]);

  const handlePlaybackProgress = useCallback((info = {}) => {
    const {
      positionSeconds: nextPos,
      durationSeconds: nextDur,
      sourceGeneration: eventGen,
      isPreview = false,
    } = info;
    if (eventGen != null && eventGen !== playSessionRef.current.sessionId) return;
    if (Number.isFinite(Number(nextPos)) && Number(nextPos) >= 0) {
      const pos = Number(nextPos);
      positionSecondsRef.current = pos;
      setPositionSeconds(pos);
    }
    if (Number.isFinite(Number(nextDur)) && Number(nextDur) > 0) {
      const dur = Number(nextDur);
      durationSecondsRef.current = dur;
      setDurationSeconds(dur);
    }

    const occ = occurrenceRef.current;
    if (occ) {
      const res = advanceOccurrenceProgress(occ, {
        positionSeconds: nextPos,
        durationSeconds: nextDur,
        isPlaying: typeof info.adapterPlaying === 'boolean' ? info.adapterPlaying : false,
        isPreview,
      });
      occurrenceRef.current = res.state;
      if (res.qualified && authTokenRef.current && !res.state.submitted && !res.state.submitting) {
        submitQualifiedOccurrence(activeTrackRef.current, streamRef.current);
      }
    }

    if (Date.now() - lastSessionWriteAtRef.current >= 5000) {
      persistCurrentSession();
    }
  }, [persistCurrentSession, submitQualifiedOccurrence]);

  const handleSeekApplied = useCallback((eventGen) => {
    if (eventGen != null && eventGen !== playSessionRef.current.sessionId) return;
    pendingRestoreSeekRef.current = null;
    setPendingSeekSeconds(null);
  }, []);

  const fetchDetailForId = useCallback(
    async (playlistId) => {
      if (!playlistId) return;
      const reqSeq = ++playlistDetailSeqRef.current;
      const reqEpoch = playlistMutationEpochRef.current;
      setPlaylistDetailLoading(true);
      setPlaylistDetailError('');
      setPlaylistActionError('');
      setPlaylistShuffled(false);
      try {
        const detail = await fetchPlaylistDetail(playlistId, authToken);
        if (
          reqSeq !== playlistDetailSeqRef.current ||
          reqEpoch !== playlistMutationEpochRef.current ||
          Number(selectedPlaylistIdRef.current) !== Number(playlistId)
        ) {
          return;
        }
        setPlaylistDetail(detail);
        const plTracks = detail?.tracks || [];
        if (plTracks.length) {
          likesStore.hydrateFromTracks(plTracks, authToken);
          fetchStatsForTracks(plTracks.slice(0, 50));
        }
      } catch (err) {
        if (
          reqSeq !== playlistDetailSeqRef.current ||
          Number(selectedPlaylistIdRef.current) !== Number(playlistId)
        ) {
          return;
        }
        setPlaylistDetail(null);
        setPlaylistDetailError(err.message);
      } finally {
        if (reqSeq === playlistDetailSeqRef.current) {
          setPlaylistDetailLoading(false);
        }
      }
    },
    [authToken]
  );

  const loadPlaylistDetail = useCallback(
    (playlistId) => {
      if (!playlistId) return;
      selectedPlaylistIdRef.current = playlistId;
      setPlaylistActionError('');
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

  function resetAccountScopedState(nextUserId) {
    // Save outgoing account's playback session before clearing
    if (hydratedAccountRef.current !== null && hydratedAccountRef.current === (prevAccountIdRef.current ?? 'guest')) {
      persistCurrentSession(prevAccountIdRef.current);
    }
    abortAllInFlight();
    accountEpochRef.current += 1;
    playlistDetailSeqRef.current += 1;
    playlistMutationEpochRef.current += 1;
    driftCheckedKeyRef.current = '';
    driftAutoOpenedKeyRef.current = '';
    hydratedAccountRef.current = null;
    prevAccountIdRef.current = nextUserId;

    setTracks([]);
    setPlaylists([]);
    setPlaylistDetail(null);
    setPlaylistDetailError('');
    setPlaylistActionError('');
    setRemovingTrackIds(new Set());
    setCreatePlaylistOpen(false);
    setLibraryScope('saved');
    setTrackSources([]);
    setPlaylistTrack(null);
    setStatsByKey({});
    setDriftState({ links: [], partial: false, checked: false });
    setDriftOpen(false);
    setSearchState({
      query: '',
      local_results: [],
      provider_results: [],
      groups: [],
      artist_results: [],
      album_results: [],
      next_page_token: null,
      provider_status: {},
      loading: false,
      error: '',
    });
    setSearchLoadingMore(false);

    // Clear in-memory playback completely (never leak across accounts!)
    wantsAutoplayRef.current = false;
    autoplayConfirmedRef.current = false;
    suppressPauseIdentityRef.current = null;
    lastResolvedRef.current = null;
    playbackContextRef.current = null;
    baseQueueRef.current = null;
    pendingRestoreSeekRef.current = null;
    occurrenceRef.current = null;
    positionSecondsRef.current = 0;
    durationSecondsRef.current = 0;
    setIsPlaying(false);
    setActiveTrack(null);
    setStream(null);
    setStreamError('');
    setStreamLoading(false);
    setFallbackLoading(false);
    setFallbackExhausted(null);
    setPreferredPlatform('');
    setQueueState({ queue: [], queueIndex: -1 });
    setPlayHistory([]);
    setPositionSeconds(0);
    setDurationSeconds(0);
    setPendingSeekSeconds(null);
    setRestoredPaused(false);
  }

  function handleAuthenticated(data, isNewAccount = false) {
    const nextUserId = data?.user?.user_id || null;
    resetAccountScopedState(nextUserId);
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
    resetAccountScopedState(null);
    setAuth(null);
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

  function handleEmailChanged(result) {
    if (!result?.token && !result?.user) return;
    setAuth((current) => {
      const prevUser = current?.user || {};
      const nextUser = {
        ...prevUser,
        ...(result.user || {}),
        ...(result.profile && 'avatar_url' in result.profile
          ? { avatar_url: result.profile.avatar_url }
          : {}),
      };
      const next = {
        user: nextUser,
        token: result.token || current?.token || '',
      };
      try {
        localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors
      }
      return next;
    });
  }

  const triggerPlaybackFallback = useCallback(
    async (track, failedPlatform, failedExternalTrackId, reason, options = {}) => {
      if (!track) return;
      const session = playSessionRef.current;
      if (options.sessionId != null && options.sessionId !== session.sessionId) return;
      if (session.inFlight) return;

      const normalizedFailed = failedPlatform ? String(failedPlatform) : '';
      if (normalizedFailed) {
        session.excludedPlatforms.add(normalizedFailed);
      }

      session.fallbackAbortController?.abort();
      const controller = new AbortController();
      session.fallbackAbortController = controller;
      session.inFlight = true;

      const sessionId = session.sessionId;
      const fallbackOpenUrl = options.fallbackOpenUrl || streamRef.current?.canonical_url || track.canonical_url || null;
      const fallbackOpenPlatform = normalizedFailed || streamRef.current?.platform || track.provider || '';

      setFallbackLoading(true);
      setStreamLoading(false);
      setStreamError('');
      setFallbackExhausted(null);

      const isLive = track._kind === 'live';
      const payload = {
        ...(isLive
          ? {
              track: {
                title: track.title,
                artists: Array.isArray(track.artists)
                  ? track.artists
                  : String(track.artists || '')
                      .split(',')
                      .map((part) => part.trim())
                      .filter(Boolean),
                duration_ms:
                  Number(track.duration_ms) ||
                  (Number(track.duration_seconds) ? Math.round(Number(track.duration_seconds) * 1000) : 0),
                ...(track.isrc ? { isrc: track.isrc } : {}),
              },
            }
          : { master_track_id: track.master_track_id }),
        failed_platform: normalizedFailed || null,
        ...(failedExternalTrackId ? { failed_external_track_id: String(failedExternalTrackId) } : {}),
        excluded_platforms: Array.from(session.excludedPlatforms),
        reason,
      };

      try {
        const resolved = await resolvePlaybackFallback(payload, authToken, controller.signal);
        if (controller.signal.aborted || sessionId !== playSessionRef.current.sessionId) return;

        if (resolved?.platform) {
          session.excludedPlatforms.add(resolved.platform);
        }

        const isLocal = resolved?.platform === 'Local_Upload';
        const validEmbed = isLocal || (Boolean(resolved?.embed_url) && resolved?.embed_valid !== false);
        if (!resolved || !validEmbed) {
          wantsAutoplayRef.current = false;
          autoplayConfirmedRef.current = false;
          setIsPlaying(false);
          setStream(null);
          setFallbackExhausted({
            code: 'NO_PLAYBACK_FALLBACK',
            message: 'No playable alternate source was found on another provider.',
            triedPlatforms: Array.from(session.excludedPlatforms),
            openUrl: resolved?.canonical_url || fallbackOpenUrl,
            openPlatform: resolved?.platform || fallbackOpenPlatform,
          });
          setStreamError('No playable alternate source was found on another provider.');
          return;
        }

        lastResolvedRef.current = {
          platform: resolved.platform || '',
          externalTrackId: resolved.external_track_id != null ? String(resolved.external_track_id) : '',
          sourceId: resolved.source_id != null ? String(resolved.source_id) : '',
        };
        if (session.autoplay) {
          wantsAutoplayRef.current = true;
          autoplayConfirmedRef.current = false;
          suppressPauseIdentityRef.current = playbackIdentityRef.current;
          setIsPlaying(true);
        }
        setStream(resolved);
        setStreamError('');
        setFallbackExhausted(null);
      } catch (err) {
        if (
          err?.name === 'AbortError' ||
          controller.signal.aborted ||
          sessionId !== playSessionRef.current.sessionId
        ) {
          return;
        }
        wantsAutoplayRef.current = false;
        autoplayConfirmedRef.current = false;
        setIsPlaying(false);
        setStream(null);

        if (err.status === 404 || err.code === 'NO_PLAYBACK_FALLBACK') {
          const message = err.message || 'No playable alternate source was found on another provider.';
          setFallbackExhausted({
            code: err.code || 'NO_PLAYBACK_FALLBACK',
            message,
            triedPlatforms: Array.from(session.excludedPlatforms),
            openUrl: fallbackOpenUrl,
            openPlatform: fallbackOpenPlatform,
          });
          setStreamError(message);
        } else {
          setStreamError(err.message || 'Could not resolve an alternate playback source.');
        }
      } finally {
        if (sessionId === playSessionRef.current.sessionId) {
          session.inFlight = false;
          setFallbackLoading(false);
        }
      }
    },
    [authToken]
  );

  const resolveAndPlay = useCallback(
    async (track, platformOverride, autoplay = false, options = {}) => {
      if (!track) return;
      const {
        keepOccurrence = false,
        preservePosition = false,
        restoreSessionData = null,
        openPanel = true,
      } = options;

      // Cancel any in-flight stream or fallback requests from the previous selection.
      playSessionRef.current.fallbackAbortController?.abort();
      playSessionRef.current.streamAbortController?.abort();
      const streamController = new AbortController();
      const sessionId = playSessionRef.current.sessionId + 1;
      const platformToUse =
        platformOverride !== undefined ? platformOverride : preferredPlatformRef.current;
      const isStrictManual = Boolean(platformToUse);

      playSessionRef.current = {
        sessionId,
        excludedPlatforms: new Set(),
        inFlight: false,
        fallbackAbortController: null,
        streamAbortController: streamController,
        autoplay,
        strict: isStrictManual,
      };
      setSourceGeneration(sessionId);

      // Separate occurrenceId (same across pause/fallback/switch/hydrate) from sourceGeneration (new on every attempt)
      if (restoreSessionData) {
        occurrenceRef.current = createOccurrenceState({
          occurrenceId: restoreSessionData.occurrenceId || generateOccurrenceId(),
          measuredSeconds: restoreSessionData.measuredSeconds || 0,
          track,
        });
      } else if (!keepOccurrence || !occurrenceRef.current) {
        occurrenceRef.current = createOccurrenceState({
          occurrenceId: generateOccurrenceId(),
          measuredSeconds: 0,
          track,
        });
      } else {
        occurrenceRef.current = {
          ...occurrenceRef.current,
          lastPositionSeconds: null,
        };
      }

      if (!preservePosition && !restoreSessionData) {
        positionSecondsRef.current = 0;
        durationSecondsRef.current = 0;
        setPositionSeconds(0);
        setDurationSeconds(0);
        pendingRestoreSeekRef.current = null;
        setPendingSeekSeconds(null);
      }

      if (openPanel) {
        setRightPanelMode((prev) => (prev === 'closed' ? 'now-playing' : prev));
      }
      if (autoplay) {
        wantsAutoplayRef.current = true;
        autoplayConfirmedRef.current = false;
        suppressPauseIdentityRef.current = playbackIdentityRef.current;
        setRestoredPaused(false);
      } else {
        wantsAutoplayRef.current = false;
        autoplayConfirmedRef.current = false;
        suppressPauseIdentityRef.current = null;
      }
      setIsPlaying(autoplay);
      setFallbackLoading(false);
      setFallbackExhausted(null);

      // Hydrate like & stats for active track
      const currentToken = authTokenRef.current;
      if (currentToken) {
        likesStore.hydrateFromTracks([track], currentToken);
      }
      fetchStatsForTracks([track]);

      const applyRestoreSeekIfEligible = (resolved) => {
        const pending = pendingRestoreSeekRef.current;
        if (!pending || !resolved) return;
        const reliableSeekAdapter = ['Local_Upload', 'YouTube', 'SoundCloud'].includes(resolved.platform);
        if (reliableSeekAdapter && isSameResolvedSource(pending.lastResolved, resolved) && pending.positionSeconds > 1) {
          setPendingSeekSeconds(pending.positionSeconds);
        } else {
          pendingRestoreSeekRef.current = null;
          setPendingSeekSeconds(null);
        }
      };

      if (track._kind === 'live') {
        const rawSources = Array.isArray(track.sources) && track.sources.length > 0
          ? track.sources
          : [{
              platform: track.provider,
              external_track_id: track.external_id,
              canonical_url: track.canonical_url,
              embed_url: track.embed_url,
              playable: track.playable !== false,
            }];
        const availableLiveSources = [...new Map(
          rawSources
            .map((s) => ({
              platform: s?.provider || s?.platform || '',
              external_track_id: s?.external_id || s?.external_track_id || '',
              canonical_url: s?.canonical_url || null,
              embed_url: s?.embed_url || null,
              is_available: s?.playable !== false && s?.is_available !== false && s?.is_available !== 0,
            }))
            .filter((s) => Boolean(s.platform))
            .map((s) => [s.platform, s])
        ).values()];

        setActiveTrack(track);
        setTrackSources(availableLiveSources);
        setStreamLoading(false);
        setStreamError('');

        // Strict manual selection: use an exact known source from the group if present, else resolve on that provider
        if (isStrictManual) {
          const matchedSource = availableLiveSources.find(
            (s) => s.platform === platformToUse && s.is_available && s.embed_url
          );
          if (matchedSource) {
            playSessionRef.current.excludedPlatforms.add(matchedSource.platform);
            const directGroupStream = {
              platform: matchedSource.platform,
              external_track_id: matchedSource.external_track_id,
              stream_uri: matchedSource.canonical_url,
              canonical_url: matchedSource.canonical_url,
              embed_url: matchedSource.embed_url,
              embed_valid: true,
              fallback_triggered: false,
              cached: false,
            };
            lastResolvedRef.current = {
              platform: directGroupStream.platform,
              externalTrackId: directGroupStream.external_track_id != null ? String(directGroupStream.external_track_id) : '',
              sourceId: '',
            };
            applyRestoreSeekIfEligible(directGroupStream);
            setStream(directGroupStream);
            return;
          }
        }

        if (isStrictManual && platformToUse !== track.provider) {
          setStreamLoading(true);
          try {
            const payload = {
              track: {
                title: track.title,
                artists: Array.isArray(track.artists)
                  ? track.artists
                  : String(track.artists || '').split(',').map((p) => p.trim()).filter(Boolean),
                duration_ms:
                  Number(track.duration_ms) ||
                  (Number(track.duration_seconds) ? Math.round(Number(track.duration_seconds) * 1000) : 0),
                ...(track.isrc ? { isrc: track.isrc } : {}),
              },
              platform: platformToUse,
            };
            const resolved = await resolveStrictPlayback(payload, currentToken, streamController.signal);
            if (streamController.signal.aborted || playSessionRef.current.sessionId !== sessionId) return;
            const isLocal = resolved?.platform === 'Local_Upload';
            if (!resolved || (!isLocal && (!resolved.embed_url || resolved.embed_valid === false))) {
              throw new Error(`Requested source (${platformToUse}) is unavailable for this track.`);
            }
            lastResolvedRef.current = {
              platform: resolved.platform || '',
              externalTrackId: resolved.external_track_id != null ? String(resolved.external_track_id) : '',
              sourceId: resolved.source_id != null ? String(resolved.source_id) : '',
            };
            applyRestoreSeekIfEligible(resolved);
            setStream(resolved);
          } catch (err) {
            if (err?.name === 'AbortError' || streamController.signal.aborted || playSessionRef.current.sessionId !== sessionId) return;
            wantsAutoplayRef.current = false;
            autoplayConfirmedRef.current = false;
            setIsPlaying(false);
            setStream(null);
            setStreamError(err.message || `Requested source (${platformToUse}) is unavailable.`);
          } finally {
            if (playSessionRef.current.sessionId === sessionId) setStreamLoading(false);
          }
          return;
        }

        if (track.playable === false || !track.embed_url) {
          setStream(null);
          if (isStrictManual) {
            wantsAutoplayRef.current = false;
            autoplayConfirmedRef.current = false;
            setIsPlaying(false);
            setStreamError(`Requested source (${platformToUse}) is unavailable for this track.`);
            return;
          }
          triggerPlaybackFallback(track, track.provider, track.external_id, 'source_unavailable', {
            sessionId,
            fallbackOpenUrl: track.canonical_url,
          });
          return;
        }

        playSessionRef.current.excludedPlatforms.add(track.provider);
        const directStream = {
          platform: track.provider,
          external_track_id: track.external_id,
          stream_uri: track.canonical_url,
          canonical_url: track.canonical_url,
          embed_url: track.embed_url,
          embed_valid: true,
          fallback_triggered: false,
          cached: false,
        };
        lastResolvedRef.current = {
          platform: directStream.platform,
          externalTrackId: directStream.external_track_id != null ? String(directStream.external_track_id) : '',
          sourceId: '',
        };
        applyRestoreSeekIfEligible(directStream);
        setStream(directStream);
        return;
      }

      setActiveTrack(track);
      setTrackSources([]);
      setStreamLoading(true);
      setStreamError('');
      try {
        if (currentToken && track.master_track_id) {
          fetchTrackSources(track.master_track_id, currentToken)
            .then((sourceData) => {
              if (playSessionRef.current.sessionId === sessionId) {
                setTrackSources(sourceData.sources || []);
              }
            })
            .catch(() => {});
        }
        const resolved = await fetchTrackStream(
          track.master_track_id,
          platformToUse,
          streamController.signal,
          { strict: isStrictManual, token: currentToken }
        );
        if (streamController.signal.aborted || playSessionRef.current.sessionId !== sessionId) return;

        const isLocal = resolved?.platform === 'Local_Upload';
        if (!isLocal && !track.is_demo && (!resolved?.embed_url || resolved?.embed_valid === false)) {
          setStream(null);
          setStreamLoading(false);
          if (isStrictManual) {
            wantsAutoplayRef.current = false;
            autoplayConfirmedRef.current = false;
            setIsPlaying(false);
            setStreamError(`Requested source (${platformToUse.replace('_', ' ')}) is unavailable for this track.`);
            return;
          }
          triggerPlaybackFallback(
            track,
            resolved?.platform || platformToUse || '',
            resolved?.external_track_id,
            'source_unavailable',
            {
              sessionId,
              fallbackOpenUrl: resolved?.canonical_url || resolved?.stream_uri || null,
            }
          );
          return;
        }

        if (resolved?.platform) {
          playSessionRef.current.excludedPlatforms.add(resolved.platform);
        }
        lastResolvedRef.current = {
          platform: resolved?.platform || '',
          externalTrackId: resolved?.external_track_id != null ? String(resolved.external_track_id) : '',
          sourceId: resolved?.source_id != null ? String(resolved.source_id) : '',
        };
        applyRestoreSeekIfEligible(resolved);
        setStream(resolved);
      } catch (err) {
        if (
          err?.name === 'AbortError' ||
          streamController.signal.aborted ||
          playSessionRef.current.sessionId !== sessionId
        ) {
          return;
        }
        if (isStrictManual) {
          wantsAutoplayRef.current = false;
          autoplayConfirmedRef.current = false;
          setIsPlaying(false);
          setStream(null);
          setStreamError(err.message || `Requested source (${platformToUse.replace('_', ' ')}) is unavailable.`);
          return;
        }
        if (!track.is_demo && (
          err.status == null || [401, 403, 404, 408, 409, 429].includes(err.status) || err.status >= 500
        )) {
          setStream(null);
          setStreamLoading(false);
          triggerPlaybackFallback(
            track,
            platformToUse || '',
            '',
            'source_unavailable',
            { sessionId }
          );
          return;
        }
        wantsAutoplayRef.current = false;
        autoplayConfirmedRef.current = false;
        setIsPlaying(false);
        setStream(null);
        setStreamError(err.message);
      } finally {
        if (playSessionRef.current.sessionId === sessionId) {
          setStreamLoading(false);
        }
      }
    },
    [triggerPlaybackFallback, fetchStatsForTracks]
  );

  // Hydrate account-scoped playback session (always PAUSED under browser autoplay rules)
  useEffect(() => {
    const scope = currentUserId ?? 'guest';
    if (hydratedAccountRef.current === scope) return;
    hydratedAccountRef.current = scope;
    prevAccountIdRef.current = currentUserId;

    const session = loadPlaybackSession(currentUserId);
    if (!session) return;

    setRepeatMode(session.repeat || 'off');
    setShuffle(Boolean(session.shuffle));
    setVolume(typeof session.volume === 'number' ? session.volume : 1);
    setPreferredPlatform(session.requestedPlatform || '');
    preferredPlatformRef.current = session.requestedPlatform || '';
    playbackContextRef.current = session.context || null;

    const restored = restoreQueueEntries(session.queue || [], session.currentUid);
    setQueueState({ queue: restored.queue, queueIndex: restored.queueIndex });
    if (session.shuffle) {
      baseQueueRef.current = restored.queue;
    }

    const trackToRestore = session.activeTrack || restored.activeTrack;
    if (trackToRestore) {
      lastResolvedRef.current = session.lastResolved || null;
      positionSecondsRef.current = session.positionSeconds || 0;
      setPositionSeconds(session.positionSeconds || 0);
      setRestoredPaused(true);
      if (session.positionSeconds > 1 && session.lastResolved) {
        pendingRestoreSeekRef.current = {
          lastResolved: session.lastResolved,
          positionSeconds: session.positionSeconds,
        };
      }
      resolveAndPlay(trackToRestore, session.requestedPlatform || '', false, {
        keepOccurrence: true,
        preservePosition: true,
        restoreSessionData: {
          occurrenceId: session.occurrenceId,
          measuredSeconds: session.measuredSeconds || 0,
        },
        openPanel: false,
      });
    }
  }, [currentUserId, resolveAndPlay]);

  const handleEmbedFailure = useCallback(
    (reason, details = {}) => {
      if (details.sourceGeneration != null && details.sourceGeneration !== playSessionRef.current.sessionId) {
        return;
      }
      if (!details.playbackIdentity || details.playbackIdentity !== playbackIdentityRef.current) {
        return;
      }
      const track = activeTrackRef.current;
      if (!track) return;
      // NEVER auto-fallback when user manually locked a platform
      if (playSessionRef.current.strict || preferredPlatformRef.current) {
        wantsAutoplayRef.current = false;
        autoplayConfirmedRef.current = false;
        setIsPlaying(false);
        setStream(null);
        setStreamError(
          details.message ||
          `Requested source (${details.platform || preferredPlatformRef.current}) could not be loaded.`
        );
        return;
      }
      triggerPlaybackFallback(
        track,
        details.platform || streamRef.current?.platform || '',
        details.externalTrackId || streamRef.current?.external_track_id || '',
        reason,
        {
          sessionId: playSessionRef.current.sessionId,
          fallbackOpenUrl: streamRef.current?.canonical_url || track.canonical_url || null,
        }
      );
    },
    [triggerPlaybackFallback]
  );

  const handleRetryPlayback = useCallback(() => {
    if (!activeTrack) return;
    resolveAndPlay(activeTrack, preferredPlatform, true, { keepOccurrence: true });
  }, [activeTrack, preferredPlatform, resolveAndPlay]);

  function handlePlayTrackDirect(track, platformOverride) {
    if (!track) return;
    if (platformOverride !== undefined) {
      setPreferredPlatform(platformOverride);
      preferredPlatformRef.current = platformOverride;
    }
    baseQueueRef.current = null;
    setPlayHistory([]);
    setQueueState((prev) => playTrackImmediate(prev, track));
    resolveAndPlay(track, platformOverride, true, { keepOccurrence: false });
  }

  function handlePlayAll(trackList, context = null) {
    const next = replaceQueueWithTracks(trackList, 0);
    if (context) playbackContextRef.current = context;
    baseQueueRef.current = next.queue;
    setPlayHistory([]);
    if (shuffle && next.queue.length > 1) {
      const shuffled = shuffleQueueEntries({ queue: next.queue, queueIndex: next.queueIndex });
      setQueueState(shuffled);
      if (shuffled.queue[0]?.track) {
        resolveAndPlay(shuffled.queue[0].track, undefined, true, { keepOccurrence: false });
      }
      return;
    }
    setQueueState({ queue: next.queue, queueIndex: next.queueIndex });
    if (next.activeTrack) {
      resolveAndPlay(next.activeTrack, undefined, true, { keepOccurrence: false });
    }
  }

  function handlePlayAllShuffled(trackList, context = null) {
    const next = replaceQueueWithTracks(trackList, 0);
    if (context) playbackContextRef.current = context;
    baseQueueRef.current = next.queue;
    setShuffle(true);
    setPlayHistory([]);
    const shuffled = shuffleQueueEntries({ queue: next.queue, queueIndex: -1 });
    setQueueState({ queue: shuffled.queue, queueIndex: shuffled.queue.length ? 0 : -1 });
    if (shuffled.queue[0]?.track) {
      resolveAndPlay(shuffled.queue[0].track, undefined, true, { keepOccurrence: false });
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
    playlistMutationEpochRef.current += 1;
    await addTracksToPlaylistBatch(playlistId, trackIds, authToken);
    playlistMutationEpochRef.current += 1;
    await loadPlaylists({ silent: true });
    if (activeView === 'playlist' && Number(selectedPlaylistId) === Number(playlistId)) {
      await fetchDetailForId(selectedPlaylistId);
    }
  }

  function handlePlaylistCreated(playlist) {
    if (!playlist?.playlist_id) return;
    playlistMutationEpochRef.current += 1;
    playlistDetailSeqRef.current += 1;
    selectedPlaylistIdRef.current = playlist.playlist_id;
    setPlaylists((prev) => {
      const exists = prev.some((p) => Number(p.playlist_id) === Number(playlist.playlist_id));
      if (exists) {
        return prev.map((p) =>
          Number(p.playlist_id) === Number(playlist.playlist_id) ? { ...p, ...playlist } : p
        );
      }
      return [playlist, ...prev];
    });
    setPlaylistDetailError('');
    setPlaylistActionError('');
    setPlaylistDetailLoading(false);
    setPlaylistShuffled(false);
    setPlaylistDetail({ ...playlist, tracks: [] });
    navigateTo({ view: 'playlist', playlistId: playlist.playlist_id, artistName: '' });
    loadPlaylists({ silent: true });
  }

  async function handleRemoveTrackFromPlaylist(playlistId, track) {
    if (!playlistId || !track?.master_track_id) return;
    const removeKey = `${playlistId}:${track.master_track_id}`;
    if (removingTrackIds.has(removeKey)) return;

    const durationDelta = Number(track.duration_seconds) || 0;
    const previousIndex =
      playlistDetail && Number(playlistDetail.playlist_id) === Number(playlistId)
        ? (playlistDetail.tracks || []).findIndex(
            (item) => Number(item.master_track_id) === Number(track.master_track_id)
          )
        : -1;

    playlistMutationEpochRef.current += 1;
    setPlaylistActionError('');
    setRemovingTrackIds((prev) => {
      const next = new Set(prev);
      next.add(removeKey);
      return next;
    });

    // Optimistic removal without clobbering concurrent mutations on other rows.
    setPlaylistDetail((prev) => {
      if (!prev || Number(prev.playlist_id) !== Number(playlistId)) return prev;
      const prevTracks = prev.tracks || [];
      if (!prevTracks.some((item) => Number(item.master_track_id) === Number(track.master_track_id))) {
        return prev;
      }
      return {
        ...prev,
        tracks: prevTracks.filter(
          (item) => Number(item.master_track_id) !== Number(track.master_track_id)
        ),
        track_count: Math.max((Number(prev.track_count) || prevTracks.length) - 1, 0),
        total_duration_seconds: Math.max(
          (Number(prev.total_duration_seconds) || 0) - durationDelta,
          0
        ),
      };
    });
    setPlaylists((prev) =>
      prev.map((pl) => {
        if (Number(pl.playlist_id) !== Number(playlistId)) return pl;
        return {
          ...pl,
          track_count: Math.max((Number(pl.track_count) || 0) - 1, 0),
          total_duration_seconds: Math.max(
            (Number(pl.total_duration_seconds) || 0) - durationDelta,
            0
          ),
        };
      })
    );

    try {
      const res = await removeTrackFromPlaylist(playlistId, track.master_track_id, authToken);
      playlistMutationEpochRef.current += 1;
      const serverCount = typeof res?.track_count === 'number' ? res.track_count : null;
      const serverDuration =
        typeof res?.total_duration_seconds === 'number' ? res.total_duration_seconds : null;

      if (serverCount != null || serverDuration != null) {
        setPlaylistDetail((prev) => {
          if (!prev || Number(prev.playlist_id) !== Number(playlistId)) return prev;
          return {
            ...prev,
            ...(serverCount != null ? { track_count: serverCount } : {}),
            ...(serverDuration != null ? { total_duration_seconds: serverDuration } : {}),
          };
        });
        setPlaylists((prev) =>
          prev.map((pl) => {
            if (Number(pl.playlist_id) !== Number(playlistId)) return pl;
            return {
              ...pl,
              ...(serverCount != null ? { track_count: serverCount } : {}),
              ...(serverDuration != null ? { total_duration_seconds: serverDuration } : {}),
            };
          })
        );
      }
    } catch (err) {
      playlistMutationEpochRef.current += 1;
      // Roll back ONLY this specific row/delta so concurrent mutations stay intact.
      setPlaylistDetail((prev) => {
        if (!prev || Number(prev.playlist_id) !== Number(playlistId)) return prev;
        const prevTracks = prev.tracks || [];
        if (prevTracks.some((item) => Number(item.master_track_id) === Number(track.master_track_id))) {
          return prev;
        }
        const nextTracks = [...prevTracks];
        const insertAt = previousIndex >= 0 ? Math.min(previousIndex, nextTracks.length) : nextTracks.length;
        nextTracks.splice(insertAt, 0, track);
        return {
          ...prev,
          tracks: nextTracks,
          track_count: (Number(prev.track_count) || 0) + 1,
          total_duration_seconds: (Number(prev.total_duration_seconds) || 0) + durationDelta,
        };
      });
      setPlaylists((prev) =>
        prev.map((pl) => {
          if (Number(pl.playlist_id) !== Number(playlistId)) return pl;
          return {
            ...pl,
            track_count: (Number(pl.track_count) || 0) + 1,
            total_duration_seconds: (Number(pl.total_duration_seconds) || 0) + durationDelta,
          };
        })
      );
      setPlaylistActionError(err.message || 'Could not remove this track from the playlist.');
    } finally {
      setRemovingTrackIds((prev) => {
        if (!prev.has(removeKey)) return prev;
        const next = new Set(prev);
        next.delete(removeKey);
        return next;
      });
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
    resolveAndPlay(entry.track, undefined, true);
  }

  function handleStepQueue(delta, autoplay = true, isAutoAdvance = false) {
    if (isAutoAdvance && repeatModeRef.current === 'one' && activeTrackRef.current) {
      occurrenceRef.current = createOccurrenceState({
        occurrenceId: generateOccurrenceId(),
        measuredSeconds: 0,
        track: activeTrackRef.current,
        stream: streamRef.current,
      });
      positionSecondsRef.current = 0;
      setPositionSeconds(0);
      setReplayToken((t) => t + 1);
      setIsPlaying(true);
      return;
    }

    if (delta < 0 && repeatModeRef.current !== 'all' && playHistory.length === 0 && queueState.queueIndex <= 0) return;
    if (delta < 0 && repeatModeRef.current !== 'all' && !shuffleRef.current && playHistory.length > 0) {
      const previousTrack = playHistory[playHistory.length - 1];
      const restored = replaceQueueWithTracks(
        [previousTrack, ...queueState.queue.map((entry) => entry.track)],
        0
      );
      setPlayHistory((prev) => prev.slice(0, -1));
      setQueueState({ queue: restored.queue, queueIndex: 0 });
      resolveAndPlay(previousTrack, undefined, true, { keepOccurrence: false });
      return;
    }

    const target = stepQueueWithOptions(queueState, delta, {
      repeat: repeatModeRef.current,
      shuffle: shuffleRef.current,
      isAutoAdvance,
    });
    if (!target) return;
    if (delta > 0 && activeTrack) {
      setPlayHistory((prev) => [...prev, activeTrack].slice(-50));
    }
    setQueueState({ queue: target.queue, queueIndex: target.queueIndex });
    resolveAndPlay(target.track, undefined, autoplay, { keepOccurrence: false });
  }

  function handleCycleRepeat() {
    setRepeatMode((prev) => {
      if (prev === 'off') return 'all';
      if (prev === 'all') return 'one';
      return 'off';
    });
  }

  function handleToggleShuffle() {
    setShuffle((prev) => {
      const next = !prev;
      if (next) {
        baseQueueRef.current = queueStateRef.current.queue;
        setQueueState((qs) => shuffleQueueEntries(qs));
      } else if (baseQueueRef.current && baseQueueRef.current.length > 0) {
        const currentUid = queueStateRef.current.queueIndex >= 0
          ? queueStateRef.current.queue[queueStateRef.current.queueIndex]?.uid
          : null;
        const base = baseQueueRef.current;
        const idx = currentUid ? base.findIndex((e) => e.uid === currentUid) : -1;
        setQueueState({ queue: base, queueIndex: idx >= 0 ? idx : (base.length ? 0 : -1) });
        baseQueueRef.current = null;
      }
      return next;
    });
  }

  function togglePlayback() {
    if (!activeTrack) return;
    setIsPlaying((playing) => {
      if (playing) {
        wantsAutoplayRef.current = false;
        suppressPauseIdentityRef.current = null;
      } else {
        setRestoredPaused(false);
      }
      return !playing;
    });
  }

  function handleRemoveQueueEntry(uid) {
    setQueueState((prev) => removeQueueEntry(prev, uid));
    if (baseQueueRef.current) {
      baseQueueRef.current = baseQueueRef.current.filter((e) => e.uid !== uid);
    }
  }

  function handleClearQueue() {
    setQueueState((prev) => clearUpcomingQueue(prev));
    baseQueueRef.current = null;
  }

  function handleChangePlatform(nextPlatform) {
    setPreferredPlatform(nextPlatform);
    preferredPlatformRef.current = nextPlatform;
    if (activeTrack) {
      // Preserve occurrenceId and position when switching source on the same track
      resolveAndPlay(activeTrack, nextPlatform, isPlaying, {
        keepOccurrence: true,
        preservePosition: true,
      });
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

  const handleFullSearch = useCallback(async (rawQuery, { pageToken = null, append = false } = {}) => {
    const trimmed = String(rawQuery || '').trim();
    if (!trimmed) return;

    catalogSearchControllerRef.current?.abort();
    const controller = new AbortController();
    catalogSearchControllerRef.current = controller;
    const gen = searchGenRef.current + 1;
    searchGenRef.current = gen;
    const capturedEpoch = accountEpochRef.current;

    if (!append) {
      setSearchLoadingMore(false);
      navigateTo({ view: 'search', playlistId: null, artistName: '' });
      setSearchState({
        query: trimmed,
        local_results: [],
        provider_results: [],
        groups: [],
        artist_results: [],
        album_results: [],
        next_page_token: null,
        provider_status: {},
        loading: true,
        error: '',
      });
    } else {
      setSearchLoadingMore(true);
    }

    try {
      const data = await searchCatalog(trimmed, controller.signal, authTokenRef.current, undefined, {
        limit: 10,
        pageToken,
      });
      if (controller.signal.aborted || gen !== searchGenRef.current || capturedEpoch !== accountEpochRef.current) {
        return;
      }
      const local = (data.local_results || []).map((item) => ({ ...item, _kind: 'local' }));
      const live = (data.provider_results || []).map((item) => ({
        ...item,
        _kind: 'live',
        artists: Array.isArray(item.artists) ? item.artists.join(', ') : item.artists,
      }));
      const groups = (data.groups || []).map((g) => ({
        ...g,
        track: g.track ? {
          ...g.track,
          _kind: g.track._kind || (g.track.master_track_id != null ? 'local' : 'live'),
          artists: Array.isArray(g.track.artists) ? g.track.artists.join(', ') : g.track.artists,
        } : null,
      })).filter((g) => g.track);

      setSearchState((prev) => {
        if (!append) {
          return {
            query: trimmed,
            local_results: local,
            provider_results: live,
            groups,
            artist_results: data.artist_results || [],
            album_results: data.album_results || [],
            next_page_token: data.next_page_token || null,
            provider_status: data.provider_status || {},
            loading: false,
            error: '',
          };
        }
        const seenLocal = new Set(prev.local_results.map((t) => Number(t.master_track_id)));
        const seenLive = new Set(prev.provider_results.map((t) => `${t.provider}:${t.external_id}`));
        const seenGroups = new Set(prev.groups.map((g) => g.key));
        return {
          ...prev,
          local_results: [...prev.local_results, ...local.filter((t) => !seenLocal.has(Number(t.master_track_id)))],
          provider_results: [...prev.provider_results, ...live.filter((t) => !seenLive.has(`${t.provider}:${t.external_id}`))],
          groups: [...prev.groups, ...groups.filter((g) => !seenGroups.has(g.key))],
          next_page_token: data.next_page_token || null,
          provider_status: data.provider_status || prev.provider_status,
          loading: false,
          error: '',
        };
      });

      const itemsForMeta = [...local, ...live].slice(0, 50);
      if (authTokenRef.current && itemsForMeta.length) {
        likesStore.hydrateFromTracks(itemsForMeta, authTokenRef.current);
      }
      if (itemsForMeta.length) {
        fetchStatsForTracks(itemsForMeta);
      }
    } catch (error) {
      if (error?.name !== 'AbortError' && !controller.signal.aborted && gen === searchGenRef.current && capturedEpoch === accountEpochRef.current) {
        const message = apiErrorText(error, 'Search is unavailable right now.');
        if (append) {
          showNotice(message);
        } else {
          setSearchState({
            query: trimmed,
            local_results: [],
            provider_results: [],
            groups: [],
            artist_results: [],
            album_results: [],
            next_page_token: null,
            provider_status: {},
            loading: false,
            error: message,
          });
        }
      }
    } finally {
      if (gen === searchGenRef.current) {
        if (append) setSearchLoadingMore(false);
      }
      if (catalogSearchControllerRef.current === controller) {
        catalogSearchControllerRef.current = null;
      }
    }
  }, [navigateTo, fetchStatsForTracks, showNotice]);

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
    const gen = searchGenRef.current + 1;
    searchGenRef.current = gen;
    const capturedEpoch = accountEpochRef.current;

    navigateTo({ view: 'search', playlistId: null, artistName: '' });
    setSearchLoadingMore(false);
    setSearchState({
      query: queryLabel,
      local_results: [],
      provider_results: [],
      groups: [],
      artist_results: [],
      album_results: [],
      next_page_token: null,
      provider_status: {},
      loading: true,
      error: '',
    });

    try {
      const outcomes = await Promise.allSettled(artistNames.map((artistName) => (
        searchCatalog(artistName, controller.signal, authToken, ['Spotify', 'YouTube'])
      )));
      if (controller.signal.aborted || gen !== searchGenRef.current || capturedEpoch !== accountEpochRef.current) return;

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
        groups: [],
        artist_results: [],
        album_results: [],
        next_page_token: null,
        provider_status: providerStatus,
        loading: false,
        error: '',
      });
      if (authToken && providerResults.length) {
        likesStore.hydrateFromTracks(providerResults.slice(0, 50), authToken);
      }
      if (providerResults.length) fetchStatsForTracks(providerResults.slice(0, 50));
    } catch (error) {
      if (error.name !== 'AbortError' && !controller.signal.aborted && gen === searchGenRef.current && capturedEpoch === accountEpochRef.current) {
        setSearchState({
          query: queryLabel,
          local_results: [],
          provider_results: [],
          groups: [],
          artist_results: [],
          album_results: [],
          next_page_token: null,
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
    playlistMutationEpochRef.current += 1;
    let masterTrackId = track?.master_track_id;
    if (track?._kind === 'live' || !masterTrackId) {
      const saved = await saveCatalogTrack(track, authToken);
      masterTrackId = saved.master_track_id;
    }
    await addTrackToPlaylist(playlistId, masterTrackId, authToken);
    playlistMutationEpochRef.current += 1;
    await loadPlaylists({ silent: true });
    if (activeView === 'playlist' && Number(selectedPlaylistId) === Number(playlistId)) {
      await fetchDetailForId(selectedPlaylistId);
    }
    await loadLibrary();
  }

  const canGoPrev =
    repeatMode === 'all'
      ? queueState.queue.length > 1
      : (playHistory.length > 0 || (queueState.queue.length > 0 && queueState.queueIndex > 0));
  const canGoNext =
    queueState.queue.length > 0 &&
    (repeatMode === 'all' || shuffle || queueState.queueIndex < 0 || queueState.queueIndex < queueState.queue.length - 1);
  const activeTrackStats = activeTrack ? statsByKey[buildStatsKey(activeTrack)] || null : null;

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
        onSubmitSearch={(q) => handleFullSearch(q)}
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
          onNavigateLikes={() => navigateTo({ view: 'likes', playlistId: null, artistName: '' })}
          driftCount={unsuppressedDriftLinks.length}
          onOpenDrift={() => setDriftOpen(true)}
          onRetry={loadPlaylists}
          onCreatePlaylist={() => {
            if (!authToken) {
              setAuthOpen(true);
              return;
            }
            setCreatePlaylistOpen(true);
          }}
          onCreateBlend={() => {
            setBlendTargetUserId('');
            setBlendOpen(true);
          }}
          onImport={() => openSyncModal('import')}
        />

        <motion.main className="center-stage" layoutScroll>
          {noticeBanner && (
            <div className="app-notice-banner" role="status" aria-live="polite">
              <span>{noticeBanner}</span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setNoticeBanner('')}>
                Dismiss
              </button>
            </div>
          )}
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
              onLikeError={showNotice}
            />
          )}

          {activeView === 'likes' && (
            <LikedSongsView
              key={currentUserId || 'guest'}
              authToken={authToken}
              activeTrackId={activeTrack?.master_track_id}
              onPlayTrack={(t, p) => {
                playbackContextRef.current = { type: 'likes' };
                handlePlayTrackDirect(t, p);
              }}
              onPlayAll={(list) => handlePlayAll(list, { type: 'likes' })}
              onPlayAllShuffled={(list) => handlePlayAllShuffled(list, { type: 'likes' })}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onRequestAddToPlaylist={requestAddToPlaylist}
              onSelectArtist={(name) =>
                navigateTo({ view: 'artist', playlistId: null, artistName: name })
              }
              onRequireAuth={() => setAuthOpen(true)}
              onLikeError={showNotice}
              statsByKey={statsByKey}
              onTracksLoaded={fetchStatsForTracks}
            />
          )}

          {activeView === 'library' && (
            <TrackList
              tracks={tracks}
              loading={tracksLoading}
              error={tracksError}
              activeTrackId={activeTrack?.master_track_id}
              onPlayTrack={(t) => {
                playbackContextRef.current = { type: 'library' };
                handlePlayTrackDirect(t);
              }}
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
              authToken={authToken}
              onRequireAuth={() => setAuthOpen(true)}
              onLikeError={showNotice}
              statsByKey={statsByKey}
            />
          )}

          {activeView === 'playlist' && (
            <PlaylistView
              playlist={playlistDetail}
              loading={playlistDetailLoading}
              error={playlistDetailError}
              isShuffled={playlistShuffled}
              activeTrackId={activeTrack?.master_track_id}
              onPlayTrack={(t) => {
                playbackContextRef.current = { type: 'playlist', id: String(selectedPlaylistId || '') };
                handlePlayTrackDirect(t);
              }}
              onPlayAll={(list) => handlePlayAll(list, { type: 'playlist', id: String(selectedPlaylistId || '') })}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onSmartShuffle={handleSmartShuffle}
              onRefresh={() => fetchDetailForId(selectedPlaylistId)}
              onExport={(playlistId) => openSyncModal('export', playlistId)}
              onRemoveTrack={handleRemoveTrackFromPlaylist}
              removingTrackIds={removingTrackIds}
              actionError={playlistActionError}
              onDismissActionError={() => setPlaylistActionError('')}
              onSelectArtist={(name) =>
                navigateTo({ view: 'artist', playlistId: null, artistName: name })
              }
              onBackToLibrary={() => navigateTo({ view: 'library', playlistId: null, artistName: '' })}
              authToken={authToken}
              onRequireAuth={() => setAuthOpen(true)}
              onLikeError={showNotice}
              statsByKey={statsByKey}
            />
          )}

          {activeView === 'artist' && (
            <ArtistView
              artist={selectedArtist}
              activeTrack={activeTrack}
              onPlayTrack={(t) => {
                playbackContextRef.current = { type: 'artist', id: selectedArtistName || '' };
                handlePlayTrackDirect(t);
              }}
              onPlayAll={(list) => handlePlayAll(list, { type: 'artist', id: selectedArtistName || '' })}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onBack={() =>
                canNavBack
                  ? setNavIndex((i) => Math.max(i - 1, 0))
                  : navigateTo({ view: 'home', playlistId: null, artistName: '' })
              }
              authToken={authToken}
              onRequireAuth={() => setAuthOpen(true)}
              onLikeError={showNotice}
              statsByKey={statsByKey}
            />
          )}

          {activeView === 'search' && (
            <SearchResultsView
              searchState={searchState}
              onSubmitSearch={(q) => handleFullSearch(q)}
              onLoadMore={() => {
                if (searchState.query && searchState.next_page_token && !searchLoadingMore) {
                  handleFullSearch(searchState.query, { pageToken: searchState.next_page_token, append: true });
                }
              }}
              loadingMore={searchLoadingMore}
              onPlayTrack={(t, platformOverride) => {
                playbackContextRef.current = { type: 'search', id: searchState.query || '' };
                handlePlayTrackDirect(t, platformOverride);
              }}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onRequestAddToPlaylist={requestAddToPlaylist}
              onSaveToLibrary={handleSaveToLibrary}
              onFocusSearch={focusSearch}
              token={authToken}
              userId={currentUserId}
              onRequireAuth={() => setAuthOpen(true)}
              onLikeError={showNotice}
              statsByKey={statsByKey}
            />
          )}

          {activeView === 'profile' && auth?.user && (
            <ProfilePage
              token={authToken}
              section={currentNav.profileSection || 'profile'}
              onSectionChange={(profileSection) => navigateTo({ view: 'profile', profileSection, playlistId: null, artistName: '' })}
              onProfileUpdated={handleProfileUpdated}
              onEmailChanged={handleEmailChanged}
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
          fallbackLoading={fallbackLoading}
          error={streamError}
          fallbackExhausted={fallbackExhausted}
          localAudioSrc={localAudioSrc}
          localNotice={localNotice}
          preferredPlatform={preferredPlatform}
          sources={trackSources}
          onChangePlatform={handleChangePlatform}
          onUseAutoSource={() => handleChangePlatform('')}
          onRetryPlayback={handleRetryPlayback}
          onEmbedFailure={handleEmbedFailure}
          queue={queueState.queue}
          queueIndex={queueState.queueIndex}
          onPlayQueueIndex={handlePlayQueueIndex}
          onRemoveQueueEntry={handleRemoveQueueEntry}
          onClearQueue={handleClearQueue}
          isPlaying={isPlaying}
          volume={volume}
          onVolumeChange={setVolume}
          initialSeekSeconds={pendingSeekSeconds}
          onSeekApplied={handleSeekApplied}
          replayToken={replayToken}
          repeatMode={repeatMode}
          onCycleRepeat={handleCycleRepeat}
          shuffle={shuffle}
          onToggleShuffle={handleToggleShuffle}
          positionSeconds={positionSeconds}
          durationSeconds={durationSeconds}
          activeTrackStats={activeTrackStats}
          authToken={authToken}
          onRequireAuth={() => setAuthOpen(true)}
          onLikeError={showNotice}
          playbackIdentity={playbackIdentity}
          sourceGeneration={sourceGeneration}
          onTrackEnded={(eventIdentity, eventSourceGen) => {
            if (eventSourceGen != null && eventSourceGen !== playSessionRef.current.sessionId) return;
            if (eventIdentity !== playbackIdentityRef.current) return;
            handleStepQueue(1, true, true);
          }}
          onPlaybackStateChange={handleProviderPlaybackState}
          onProgress={handlePlaybackProgress}
        />
      </div>

      <AudioPlayer
        track={activeTrack}
        stream={stream}
        loading={streamLoading}
        fallbackLoading={fallbackLoading}
        error={streamError}
        fallbackExhausted={fallbackExhausted}
        localAudioSrc={localAudioSrc}
        localNotice={localNotice}
        preferredPlatform={preferredPlatform}
        sources={trackSources}
        onChangePlatform={handleChangePlatform}
        onRetryPlayback={handleRetryPlayback}
        rightPanelMode={rightPanelMode}
        stageExpanded={stageExpanded}
        onToggleRightPanel={handleToggleRightPanel}
        onToggleExpand={() => setStageExpanded((v) => !v)}
        isPlaying={isPlaying}
        onTogglePlay={togglePlayback}
        canGoPrev={canGoPrev}
        canGoNext={canGoNext}
        queueCount={queueState.queue.length}
        onPrev={() => handleStepQueue(-1, true, false)}
        onNext={() => handleStepQueue(1, true, false)}
        repeatMode={repeatMode}
        onCycleRepeat={handleCycleRepeat}
        shuffle={shuffle}
        onToggleShuffle={handleToggleShuffle}
        volume={volume}
        onVolumeChange={setVolume}
        positionSeconds={positionSeconds}
        durationSeconds={durationSeconds}
        restoredPaused={restoredPaused}
        authToken={authToken}
        onRequireAuth={() => setAuthOpen(true)}
        onLikeError={showNotice}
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
            activeView === 'library' || activeView === 'likes' || activeView === 'playlist' || activeView === 'artist'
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
        currentUserId={currentUserId}
        authToken={authToken}
        initialMode={syncInitialMode}
        initialExportPlaylistId={syncExportPlaylistId}
        onSynced={() => {
          loadLibrary();
          loadPlaylists();
          runDriftCheck(true);
        }}
        onRequestSignIn={() => requestSignIn(() => setSyncOpen(false))}
      />

      <PlaylistDriftModal
        key={currentUserId || 'guest'}
        open={driftOpen}
        onClose={() => setDriftOpen(false)}
        links={driftState.links}
        partial={driftState.partial}
        authToken={authToken}
        onRefresh={() => runDriftCheck(true)}
        onResolved={() => {
          loadLibrary();
          loadPlaylists();
        }}
      />

      <CreatePlaylistDialog
        open={createPlaylistOpen}
        authToken={authToken}
        onClose={() => setCreatePlaylistOpen(false)}
        onCreated={handlePlaylistCreated}
        onRequestSignIn={() => requestSignIn(() => setCreatePlaylistOpen(false))}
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
        onCreatePlaylist={() => {
          if (!authToken) {
            setAuthOpen(true);
            return;
          }
          setCreatePlaylistOpen(true);
        }}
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
