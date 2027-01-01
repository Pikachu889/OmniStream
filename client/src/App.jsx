import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import {
  checkpointPlaybackEvidence,
  discoverPlaybackSources,
  fetchContextualSuggestions,
  fetchLikedTracks,
  fetchListeningCounts,
  fetchPlaylistDetail,
  fetchPlaylistDrift,
  fetchPlaylists,
  fetchRecommendations,
  refreshRecommendations,
  fetchSmartShuffle,
  fetchSavedTracks,
  fetchTrackSources,
  recordPlaybackFeedback,
  removeSavedTrack,
  removeTrackFromPlaylist,
  resolvePlaybackFallback,
  resolveStrictPlayback,
  startPlaybackEvidence,
  stopPlaybackEvidence,
  addTracksToPlaylistBatch,
  recordListeningHistory,
  resolveCatalogArtist,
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
import PersistentPlayerHost from './components/PersistentPlayerHost';
import ImportExportModal from './components/ImportExportModal';
import PlaylistDriftModal from './components/PlaylistDriftModal';
import BlendDialog from './components/BlendDialog';
import CreatePlaylistDialog from './components/CreatePlaylistDialog';
import UploadModal from './components/UploadModal';
import AuthModal from './components/AuthModal';
import HistoryPanel from './components/HistoryPanel';
import MatchReviewModal from './components/MatchReviewModal';
import ProfilePage from './components/ProfilePage';
import ListeningAtlasView from './components/ListeningAtlasView';
import StartupIntro from './components/StartupIntro';
import SongCreditsDialog, {
  getTrackInformationIdentity,
  parseCreditsParam,
} from './components/SongCreditsDialog';
import ChartsView from './components/ChartsView';
import {
  BlendIcon,
  CloseIcon,
  DataIcon,
  HistoryIcon,
  HomeIcon,
  LibraryIcon,
  MoreIcon,
  ReviewIcon,
  SearchIcon,
  SyncIcon,
  UploadIcon,
} from './components/ui/Icons';
import { acquireBodyScrollLock, isTopOverlay, registerOverlay } from './lib/overlayStack';
import { buildArtistDiscographies } from './lib/artists';
import { isPlayableArtistSearchResult } from './lib/artistSearch';
import { apiErrorText } from './lib/providerMessages';
import { useLocalUploadSrc } from './lib/useLocalUploadSrc';
import { likesStore } from './lib/likes';
import {
  advanceOccurrenceProgress,
  buildFeedbackPayload,
  buildOccurrencePayload,
  buildOccurrenceUpdatePayload,
  buildStatsKey,
  createOccurrenceState,
  generateOccurrenceId,
  getBrowserTimezone,
  isCompletionFeedback,
  shouldSendSkipFeedback,
  shouldSyncOccurrenceDuration,
} from './lib/listeningOccurrence';
import {
  buildSourceDiscoveryKey,
  buildSourceDiscoveryPayload,
  createSourceDiscoveryCache,
} from './lib/sourceDiscovery';
import {
  isSameResolvedSource,
  loadPlaybackSession,
} from './lib/playbackSession';
import { createPlaybackOwnershipCoordinator } from './lib/playbackOwnership';
import {
  applyClearUpcoming,
  applyEnqueueLast,
  applyEnqueueNext,
  applyPlayTrackImmediate,
  applyRemoveQueueEntry,
  applyReorderQueue,
  applyReplaceQueue,
  applyReplaceUpcoming,
  applyStepQueue,
  applySwapUpcomingEntry,
  applyToggleShuffle,
  filterUniqueSuggestions,
  getTrackKey,
  normalizeQueueSnapshot,
  restoreQueueEntries,
} from './lib/queue';
import { createStatsPoller } from './lib/statsPoller';
import {
  buildExcludeDescriptors,
  buildRecentBatchScopeKey,
  buildSuggestionSeed,
  createRecentBatchRing,
  diffAliasUniqueSuggestions,
  getSuggestionTrackKey,
  mergePrioritizedExcludes,
  normalizeSuggestionItem,
} from './lib/suggestions';
import {
  createAdapterFence,
  createPlaybackMachineState,
  isFenceValid,
  reducePlaybackState,
  shouldAcceptProgressSample,
} from './lib/playbackStateMachine';

const AUTH_STORAGE_KEY = 'omnistream_auth';
const SIDEBAR_COLLAPSED_KEY = 'omnistream.ui.sidebarCollapsed.v1';
const PENDING_HISTORY_PREFIX = 'omnistream.history.pending.v1:';
const PENDING_HISTORY_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PENDING_HISTORY_MAX_ENTRIES = 25;
const HISTORY_CHECKPOINT_DELTA_SECONDS = 15;
const EVIDENCE_CHECKPOINT_DELTA_MS = 10_000;
const STATS_LOCAL_POLL_MS = 3000;
const STATS_REPORTED_TTL_MS = 25_000;
const STATS_REQUEST_TIMEOUT_MS = 12_000;
const DRIFT_STALE_MS = 60_000;
const DRIFT_DEBOUNCE_MS = 450;
const AdminDashboard = lazy(() => import('./components/AdminDashboard'));

function loadSidebarCollapsed() {
  try {
    const raw = localStorage.getItem(SIDEBAR_COLLAPSED_KEY);
    if (raw === 'true' || raw === '1') return true;
    if (raw === 'false' || raw === '0') return false;
    return false;
  } catch {
    return false;
  }
}

function saveSidebarCollapsed(value) {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, value ? 'true' : 'false');
  } catch {
    // Ignore storage errors
  }
}

function getPendingHistoryKey(userId) {
  return `${PENDING_HISTORY_PREFIX}${String(userId)}`;
}

function sanitizePendingHistoryEntry(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const occurrenceId = typeof raw.occurrence_id === 'string' && /^[0-9a-f-]{16,64}$/i.test(raw.occurrence_id)
    ? raw.occurrence_id
    : '';
  const sourceUsed = typeof raw.source_used === 'string' ? raw.source_used.trim().slice(0, 64) : '';
  const duration = Math.round(Number(raw.duration_listened_seconds) || 0);
  const savedAt = Number(raw.savedAt);
  if (!occurrenceId || !sourceUsed || duration <= 0 || !Number.isFinite(savedAt)) return null;
  if (now - savedAt > PENDING_HISTORY_MAX_AGE_MS || savedAt > now + 5 * 60 * 1000) return null;
  const entry = {
    occurrence_id: occurrenceId,
    source_used: sourceUsed,
    duration_listened_seconds: duration,
    update_only: Boolean(raw.update_only),
    savedAt,
  };
  if (raw.master_track_id != null && Number.isInteger(Number(raw.master_track_id)) && Number(raw.master_track_id) > 0) {
    entry.master_track_id = Number(raw.master_track_id);
  }
  if (typeof raw.external_id === 'string' && raw.external_id.trim()) {
    entry.external_id = raw.external_id.trim().slice(0, 255);
  }
  if (typeof raw.track_title === 'string' && raw.track_title.trim()) {
    entry.track_title = raw.track_title.trim().slice(0, 255);
  }
  if (typeof raw.track_artists === 'string' && raw.track_artists.trim()) {
    entry.track_artists = raw.track_artists.trim().slice(0, 255);
  }
  if (typeof raw.artwork_url === 'string' && raw.artwork_url.startsWith('https://') && !raw.artwork_url.includes('cdn.omnistream.local')) {
    try {
      const parsed = new URL(raw.artwork_url);
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
        entry.artwork_url = parsed.href;
      }
    } catch {
      // Omit invalid artwork URL
    }
  }
  return entry;
}

function readPendingHistoryQueue(userId) {
  if (!userId) return [];
  try {
    const raw = localStorage.getItem(getPendingHistoryKey(userId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    const cleaned = parsed.map((item) => sanitizePendingHistoryEntry(item, now)).filter(Boolean);
    if (cleaned.length !== parsed.length) {
      writePendingHistoryQueue(userId, cleaned);
    }
    return cleaned.slice(-PENDING_HISTORY_MAX_ENTRIES);
  } catch {
    return [];
  }
}

function writePendingHistoryQueue(userId, entries) {
  if (!userId) return;
  try {
    const key = getPendingHistoryKey(userId);
    if (!Array.isArray(entries) || entries.length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(entries.slice(-PENDING_HISTORY_MAX_ENTRIES)));
    }
  } catch {
    // Ignore storage errors
  }
}

function enqueuePendingHistory(userId, payload) {
  if (!userId || !payload?.occurrence_id) return;
  const candidate = sanitizePendingHistoryEntry({ ...payload, savedAt: Date.now() });
  if (!candidate) return;
  const current = readPendingHistoryQueue(userId);
  const idx = current.findIndex((item) => item.occurrence_id === candidate.occurrence_id);
  if (idx >= 0) {
    const existing = current[idx];
    current[idx] = {
      ...existing,
      ...candidate,
      master_track_id: existing.master_track_id ?? candidate.master_track_id,
      source_used: existing.source_used || candidate.source_used,
      external_id: existing.external_id || candidate.external_id,
      duration_listened_seconds: Math.max(existing.duration_listened_seconds, candidate.duration_listened_seconds),
      update_only: existing.update_only && candidate.update_only,
      savedAt: Date.now(),
    };
  } else {
    current.push(candidate);
  }
  writePendingHistoryQueue(userId, current);
}

function removePendingHistory(userId, occurrenceId) {
  if (!userId || !occurrenceId) return;
  const current = readPendingHistoryQueue(userId);
  const next = current.filter((item) => item.occurrence_id !== occurrenceId);
  if (next.length !== current.length) {
    writePendingHistoryQueue(userId, next);
  }
}

function buildPendingHistoryRequestBody(entry) {
  return {
    occurrence_id: entry.occurrence_id,
    ...(entry.master_track_id != null ? { master_track_id: entry.master_track_id } : {}),
    source_used: entry.source_used,
    ...(entry.external_id ? { external_id: entry.external_id } : {}),
    duration_listened_seconds: entry.duration_listened_seconds,
    update_only: Boolean(entry.update_only),
    ...(entry.track_title ? { track_title: entry.track_title } : {}),
    ...(entry.track_artists ? { track_artists: entry.track_artists } : {}),
    ...(entry.artwork_url ? { artwork_url: entry.artwork_url } : {}),
  };
}

function mergeSearchGroups(existing = [], incoming = []) {
  const result = existing.map((g) => ({
    ...g,
    sources: Array.isArray(g.sources) ? [...g.sources] : [],
  }));
  const indexByKey = new Map();
  const register = (group, idx) => {
    if (group.key) indexByKey.set(`k:${group.key}`, idx);
    const t = group.track;
    if (t?.master_track_id != null) indexByKey.set(`m:${Number(t.master_track_id)}`, idx);
    if (t?.provider && t?.external_id) indexByKey.set(`p:${t.provider}:${t.external_id}`, idx);
    for (const s of group.sources || []) {
      const p = s?.provider || s?.platform;
      const ext = s?.external_id || s?.external_track_id;
      if (p && ext) indexByKey.set(`p:${p}:${ext}`, idx);
    }
  };
  result.forEach(register);

  for (const group of incoming || []) {
    if (!group?.track) continue;
    const t = group.track;
    const candidateKeys = [];
    if (group.key) candidateKeys.push(`k:${group.key}`);
    if (t.master_track_id != null) candidateKeys.push(`m:${Number(t.master_track_id)}`);
    if (t.provider && t.external_id) candidateKeys.push(`p:${t.provider}:${t.external_id}`);
    for (const s of group.sources || []) {
      const p = s?.provider || s?.platform;
      const ext = s?.external_id || s?.external_track_id;
      if (p && ext) candidateKeys.push(`p:${p}:${ext}`);
    }

    let matchIdx = -1;
    for (const k of candidateKeys) {
      if (indexByKey.has(k)) {
        matchIdx = indexByKey.get(k);
        break;
      }
    }

    if (matchIdx === -1) {
      const newEntry = {
        ...group,
        sources: Array.isArray(group.sources) ? [...group.sources] : [],
      };
      const newIdx = result.length;
      result.push(newEntry);
      register(newEntry, newIdx);
    } else {
      const target = result[matchIdx];
      const existingSrcKeys = new Set(
        (target.sources || []).map((s) => `${s?.provider || s?.platform || ''}:${s?.external_id || s?.external_track_id || ''}`)
      );
      for (const s of group.sources || []) {
        const sk = `${s?.provider || s?.platform || ''}:${s?.external_id || s?.external_track_id || ''}`;
        if (!existingSrcKeys.has(sk)) {
          target.sources.push(s);
          existingSrcKeys.add(sk);
        }
      }
      if (target.track._kind === 'live' && t._kind !== 'live' && t.master_track_id != null) {
        target.track = { ...target.track, ...t };
      }
      register(target, matchIdx);
    }
  }

  return result;
}

function readCreditsParamFromUrl() {
  if (typeof window === 'undefined') return null;
  try {
    const url = new URL(window.location.href);
    return parseCreditsParam(url.searchParams.get('credits'));
  } catch {
    return null;
  }
}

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
  const accountEpoch = accountEpochRef.current;
  const [milestoneToasts, setMilestoneToasts] = useState([]);
  const seenMilestones = useRef(new Set());
  const reduceMotion = useReducedMotion();
  const milestoneToast = milestoneToasts[0];

  // Navigation & layout history state
  const [navHistory, setNavHistory] = useState([{ view: 'home', playlistId: null, artistName: '', entity: null }]);
  const [navIndex, setNavIndex] = useState(0);
  const currentNav = navHistory[navIndex] || { view: 'home', playlistId: null, artistName: '', entity: null };
  const activeView = currentNav.view;
  const selectedPlaylistId = currentNav.playlistId;
  const selectedArtistName = currentNav.artistName;
  const selectedEntity = currentNav.entity || null;

  const [sidebarCollapsed, setSidebarCollapsed] = useState(loadSidebarCollapsed);
  const [tabletDrawerOpen, setTabletDrawerOpen] = useState(false);
  const [viewportMode, setViewportMode] = useState(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return 'desktop';
    if (window.matchMedia('(max-width: 767px)').matches) return 'mobile';
    if (window.matchMedia('(min-width: 1024px)').matches) return 'desktop';
    return 'tablet';
  });
  const isDesktopViewport = viewportMode === 'desktop';
  const isTabletViewport = viewportMode === 'tablet';
  const isMobileViewport = viewportMode === 'mobile';
  const libraryTriggerRef = useRef(null);
  const wasDrawerOpenedByTriggerRef = useRef(false);
  const artistResolveAbortRef = useRef(null);
  const artistResolveSeqRef = useRef(0);
  const [artistResolution, setArtistResolution] = useState({ status: '', reason: '' });
  const [autoplayBlocked, setAutoplayBlocked] = useState(false);
  const handledEndKeysRef = useRef(new Set());
  const historySyncRef = useRef({
    inFlightByOccId: new Map(),
    pendingByOccId: new Map(),
    retryInFlight: false,
  });

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return undefined;
    const mqDesktop = window.matchMedia('(min-width: 1024px)');
    const mqMobile = window.matchMedia('(max-width: 767px)');
    const update = () => {
      if (mqMobile.matches) setViewportMode('mobile');
      else if (mqDesktop.matches) {
        setViewportMode('desktop');
        setTabletDrawerOpen(false);
      } else {
        setViewportMode('tablet');
      }
    };
    update();
    mqDesktop.addEventListener?.('change', update);
    mqMobile.addEventListener?.('change', update);
    return () => {
      mqDesktop.removeEventListener?.('change', update);
      mqMobile.removeEventListener?.('change', update);
    };
  }, []);

  const [rightPanelMode, setRightPanelMode] = useState('closed'); // 'now-playing' | 'lyrics' | 'queue' | 'closed'
  const [stageExpanded, setStageExpanded] = useState(false);
  const [pendingSearchFocus, setPendingSearchFocus] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const mobileMoreBtnRef = useRef(null);
  const mobileSheetRef = useRef(null);
  const [seekCapability, setSeekCapability] = useState({
    canSeek: false,
    platform: '',
    isPreview: false,
    durationSeconds: 0,
    reason: 'No seekable source ready.',
    fence: null,
  });
  const [queueAnnouncement, setQueueAnnouncement] = useState('');
  const playerRef = useRef(null);
  const stageAnchorRef = useRef(null);
  const [measuredStageHeight, setMeasuredStageHeight] = useState(0);
  const takeoverReqSeqRef = useRef(0);
  const [localRetryNonce, setLocalRetryNonce] = useState(0);
  const [adapterRetryGeneration, setAdapterRetryGeneration] = useState(0);
  const [queueRevision, setQueueRevision] = useState(0);
  const queueRevisionRef = useRef(0);
  const queueSuggestionsRef = useRef([]);
  const backgroundQueueSuggestionsRef = useRef([]);
  const endAutoContinueFenceRef = useRef({ key: '', queueRevision: -1 });

  // Song credits dialog + URL deep-link (?credits=...)
  const [creditsTarget, setCreditsTarget] = useState(() => readCreditsParamFromUrl());
  const [creditsSeedTrack, setCreditsSeedTrack] = useState(null);

  // Recommendations & separate opt-in auto-queue state
  const [recommendations, setRecommendations] = useState(null);
  const [recommendationsLoading, setRecommendationsLoading] = useState(false);
  const [recommendationsError, setRecommendationsError] = useState('');
  const [recommendationsRefreshNotice, setRecommendationsRefreshNotice] = useState(null);
  const [dismissedAutoQueueKeys, setDismissedAutoQueueKeys] = useState(() => new Set());
  const [autoContinue, setAutoContinue] = useState(false);
  const autoContinueRef = useRef(autoContinue);
  autoContinueRef.current = autoContinue;
  const recommendationsAbortRef = useRef(null);
  const recommendationsSeqRef = useRef(0);
  const recommendationsInFlightRef = useRef(false);
  const recommendationsRotationRef = useRef(0);
  const recommendationsPageRef = useRef(0);
  const recommendationsRef = useRef(null);
  recommendationsRef.current = recommendations;
  const homeRecentRingRef = useRef(null);
  if (!homeRecentRingRef.current) {
    homeRecentRingRef.current = createRecentBatchRing({ maxEntriesPerScope: 48, maxScopes: 24 });
  }

  // Selected playlist detail state
  const [playlistDetail, setPlaylistDetail] = useState(null);
  const [playlistDetailLoading, setPlaylistDetailLoading] = useState(false);
  const [playlistDetailError, setPlaylistDetailError] = useState('');
  const [playlistActionError, setPlaylistActionError] = useState('');
  const [playlistShuffled, setPlaylistShuffled] = useState(false);
  const [removingTrackIds, setRemovingTrackIds] = useState(() => new Set());
  const [lastConfirmedTrackRemoval, setLastConfirmedTrackRemoval] = useState(null);
  const confirmedRemovalSeqRef = useRef(0);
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
    channel_results: [],
    next_page_token: null,
    provider_status: {},
    loading: false,
    error: '',
  });
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const catalogSearchControllerRef = useRef(null);
  const searchGenRef = useRef(0);

  // Track stats (separate per-source counts, never summed; coalesced local & reported lanes)
  const [statsByKey, setStatsByKey] = useState({});
  const statsLocalAbortRef = useRef(null);
  const statsReportedAbortRef = useRef(null);
  const statsLocalInFlightRef = useRef(false);
  const statsReportedInFlightRef = useRef(false);
  const statsReportedFetchedAtRef = useRef(new Map());
  const statsViewTracksRef = useRef([]);
  const statsPollerRef = useRef(null);
  const [noticeBanner, setNoticeBanner] = useState('');
  const noticeTimerRef = useRef(0);

  // Playlist drift detection state (Home-gated, debounced, single-flight)
  const [driftState, setDriftState] = useState({ links: [], partial: false, checked: false });
  const [driftOpen, setDriftOpen] = useState(false);
  const driftAbortRef = useRef(null);
  const driftInFlightRef = useRef(false);
  const driftDebounceRef = useRef(0);
  const driftLastSuccessAtRef = useRef(0);
  const driftAutoOpenedKeyRef = useRef('');

  // Playback & client-side queue state
  const [activeTrack, setActiveTrack] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [stream, setStream] = useState(null);
  const [sourceGeneration, setSourceGeneration] = useState(0);
  const [repeatMode, setRepeatMode] = useState('off'); // 'off' | 'all' | 'one'
  const [shuffle, setShuffle] = useState(false);
  const [preferredVolume, setPreferredVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [lastNonZeroVolume, setLastNonZeroVolume] = useState(0.8);
  const effectiveVolume = muted ? 0 : preferredVolume;
  const [positionSeconds, setPositionSeconds] = useState(0);
  const [durationSeconds, setDurationSeconds] = useState(0);
  const [pendingSeekSeconds, setPendingSeekSeconds] = useState(null);
  const [replayToken, setReplayToken] = useState(0);
  const [restoredPaused, setRestoredPaused] = useState(false);
  const [playbackMachine, setPlaybackMachine] = useState(() => createPlaybackMachineState());
  const playbackMachineRef = useRef(playbackMachine);

  const dispatchPlaybackMachine = useCallback((event) => {
    const next = reducePlaybackState(playbackMachineRef.current, event);
    playbackMachineRef.current = next;
    setPlaybackMachine(next);
  }, []);

  const playbackIdentity = `${getTrackKey(activeTrack)}|${stream?.platform || ''}|${stream?.external_track_id || ''}`;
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
  const preferredVolumeRef = useRef(preferredVolume);
  preferredVolumeRef.current = preferredVolume;
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const lastNonZeroVolumeRef = useRef(lastNonZeroVolume);
  lastNonZeroVolumeRef.current = lastNonZeroVolume;
  const effectiveVolumeRef = useRef(effectiveVolume);
  effectiveVolumeRef.current = effectiveVolume;
  const ownershipRef = useRef(null);

  const showNotice = useCallback((message) => {
    if (!message) return;
    setNoticeBanner(String(message));
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setNoticeBanner(''), 4200);
  }, []);

  useEffect(() => () => {
    if (noticeTimerRef.current) window.clearTimeout(noticeTimerRef.current);
  }, []);

  const handleAutoplayBlocked = useCallback((eventIdentity, eventSourceGen, eventFence) => {
    if (eventSourceGen != null && eventSourceGen !== playSessionRef.current.sessionId) return;
    if (eventIdentity && eventIdentity !== playbackIdentityRef.current) return;
    if (!isFenceValid(
      createAdapterFence({
        playbackIdentity: playbackIdentityRef.current,
        sourceGeneration: playSessionRef.current.sessionId,
        ownerEpoch: ownershipRef.current?.getCursor?.()?.ownerEpoch || 0,
      }),
      eventFence,
      Boolean(ownershipRef.current?.isAudioOwner?.())
    )) return;
    wantsAutoplayRef.current = false;
    autoplayConfirmedRef.current = false;
    suppressPauseIdentityRef.current = null;
    dispatchPlaybackMachine({ type: 'ADAPTER_AUTOPLAY_BLOCKED' });
    setIsPlaying(false);
    setAutoplayBlocked(true);
    showNotice('Autoplay was blocked by your browser. Click Resume playback to listen.');
  }, [showNotice, dispatchPlaybackMachine]);

  const flushOccurrenceSyncRef = useRef(null);
  const sendEvidenceStopRef = useRef(null);

  const captureMilestonesSafe = useCallback((result) => {
    const userId = currentUserIdRef.current;
    const token = authTokenRef.current;
    if (!userId || !token || !Array.isArray(result?.new_milestones) || result.new_milestones.length === 0) {
      return true;
    }
    const fresh = [];
    for (const milestone of result.new_milestones) {
      if (!milestone?.key || milestone?.sequence == null) continue;
      const id = `${userId}:${milestone.key}:${milestone.sequence}`;
      if (seenMilestones.current.has(id)) continue;
      seenMilestones.current.add(id);
      fresh.push({ ...milestone, id });
    }
    if (fresh.length) setMilestoneToasts((previous) => [...previous, ...fresh]);
    return true;
  }, []);

  const sendEvidenceStart = useCallback((occ, info = {}) => {
    const token = authTokenRef.current;
    const userId = currentUserIdRef.current;
    if (!token || !userId || !occ?.occurrenceId) return;
    if (!ownershipRef.current?.isAudioOwner?.()) return;
    if (info.adapterPlaying !== true || info.isPreview === true) return;
    if (occ.evidenceStarting) return;

    const track = activeTrackRef.current;
    const streamObj = streamRef.current;
    const sourceUsed = streamObj?.platform || occ.sourceUsed || track?.provider || '';
    if (!sourceUsed) return;

    const externalId = streamObj?.external_track_id || occ.externalId || track?.external_id || undefined;
    const canonicalUrl = streamObj?.canonical_url || track?.canonical_url || undefined;
    const masterTrackId = track?.master_track_id != null
      ? Number(track.master_track_id)
      : occ.masterTrackId;
    const posMs = Math.max(0, Math.round((Number(info.positionSeconds ?? positionSecondsRef.current) || 0) * 1000));
    const timezone = occ.evidenceTimezone || getBrowserTimezone();
    const capturedEpoch = accountEpochRef.current;
    const capturedOccId = occ.occurrenceId;
    const capturedSourceIntent = occ.evidenceSourceIntentToken || undefined;
    const capturedContextGrant = occ.evidenceContextGrant || track?.context_grant || undefined;

    occ.evidenceStarting = true;
    occ.evidenceLeaseStatus = 'starting';
    occ.pendingEvidenceDeltaMs = 0;
    occ.evidenceAdapter = info.adapter || occ.evidenceAdapter || '';
    occ.evidenceSourceUsed = sourceUsed;
    occ.evidenceExternalId = externalId ? String(externalId) : '';

    startPlaybackEvidence(
      {
        occurrence_id: capturedOccId,
        ...(masterTrackId != null && Number.isInteger(masterTrackId) ? { master_track_id: masterTrackId } : {}),
        source_used: sourceUsed,
        ...(externalId ? { external_id: String(externalId) } : {}),
        ...(canonicalUrl ? { canonical_url: String(canonicalUrl) } : {}),
        position_ms: posMs,
        adapter: info.adapter || undefined,
        adapter_playing: true,
        is_preview: false,
        timezone,
        replace_active: true,
        ...(capturedSourceIntent ? { source_intent_token: capturedSourceIntent } : {}),
        ...(capturedContextGrant ? { context_grant: capturedContextGrant } : {}),
      },
      token
    )
      .then((res) => {
        if (capturedEpoch !== accountEpochRef.current || currentUserIdRef.current !== userId) return;
        const liveOcc = occurrenceRef.current?.occurrenceId === capturedOccId ? occurrenceRef.current : null;
        if (liveOcc) {
          liveOcc.evidenceStarting = false;
          if (liveOcc.evidenceLeaseStatus === 'paused' || liveOcc.evidenceLeaseStatus === 'stopped') {
            if (res?.lease_token) {
              stopPlaybackEvidence(
                {
                  occurrence_id: capturedOccId,
                  lease_token: res.lease_token,
                  seq: Math.max((Number(liveOcc.evidenceSeq) || 0) + 1, (Number(res.seq) || 0) + 1),
                  action: liveOcc.evidenceLeaseStatus === 'paused' ? 'pause' : 'switch',
                  position_ms: Math.max(0, Math.round((Number(positionSecondsRef.current) || 0) * 1000)),
                  measured_delta_ms: 0,
                  adapter_playing: false,
                  is_preview: false,
                  timezone: liveOcc.evidenceTimezone || getBrowserTimezone(),
                },
                token
              ).catch(() => {});
            }
          } else if (res?.lease_token) {
            liveOcc.evidenceLeaseToken = res.lease_token;
            liveOcc.evidenceLeaseStatus = 'active';
            if (Number.isInteger(Number(res.seq)) && Number(res.seq) >= liveOcc.evidenceSeq) {
              liveOcc.evidenceSeq = Number(res.seq);
            }
          } else {
            liveOcc.evidenceLeaseStatus = 'idle';
          }
          if (capturedSourceIntent && liveOcc.evidenceSourceIntentToken === capturedSourceIntent) {
            liveOcc.evidenceSourceIntentToken = null;
          }
        }
        captureMilestonesSafe(res);
      })
      .catch(() => {
        if (capturedEpoch !== accountEpochRef.current) return;
        const liveOcc = occurrenceRef.current?.occurrenceId === capturedOccId ? occurrenceRef.current : null;
        if (liveOcc) {
          liveOcc.evidenceStarting = false;
          if (liveOcc.evidenceLeaseStatus === 'starting') {
            liveOcc.evidenceLeaseStatus = 'idle';
          }
        }
      });
  }, [captureMilestonesSafe]);

  const sendEvidenceCheckpoint = useCallback((occ, info = {}) => {
    const token = authTokenRef.current;
    const userId = currentUserIdRef.current;
    if (!token || !userId || !occ?.occurrenceId || !occ.evidenceLeaseToken) return;
    if (!ownershipRef.current?.isAudioOwner?.()) return;
    if (info.adapterPlaying !== true || info.isPreview === true) return;
    if (occ.evidenceCheckpointInFlight) return;

    const deltaMs = Math.max(0, Math.round(Number(occ.pendingEvidenceDeltaMs) || 0));
    if (deltaMs <= 0) return;

    const track = activeTrackRef.current;
    const streamObj = streamRef.current;
    const sourceUsed = streamObj?.platform || occ.evidenceSourceUsed || occ.sourceUsed || track?.provider || '';
    const externalId = streamObj?.external_track_id || occ.evidenceExternalId || occ.externalId || track?.external_id || undefined;
    const posMs = Math.max(0, Math.round((Number(info.positionSeconds ?? positionSecondsRef.current) || 0) * 1000));
    const nextSeq = (Number(occ.evidenceSeq) || 0) + 1;
    const capturedEpoch = accountEpochRef.current;
    const capturedOccId = occ.occurrenceId;
    const capturedLeaseToken = occ.evidenceLeaseToken;
    const capturedSourceIntent = occ.evidenceSourceIntentToken || undefined;
    const capturedContextGrant = occ.evidenceContextGrant || track?.context_grant || undefined;

    occ.evidenceSeq = nextSeq;
    occ.pendingEvidenceDeltaMs = 0;
    occ.evidenceCheckpointInFlight = true;

    checkpointPlaybackEvidence(
      {
        occurrence_id: capturedOccId,
        lease_token: capturedLeaseToken,
        seq: nextSeq,
        source_used: sourceUsed,
        ...(externalId ? { external_id: String(externalId) } : {}),
        position_ms: posMs,
        measured_delta_ms: deltaMs,
        adapter: info.adapter || occ.evidenceAdapter || undefined,
        adapter_playing: true,
        is_preview: false,
        timezone: occ.evidenceTimezone || getBrowserTimezone(),
        ...(capturedSourceIntent ? { source_intent_token: capturedSourceIntent } : {}),
        ...(capturedContextGrant ? { context_grant: capturedContextGrant } : {}),
      },
      token
    )
      .then((res) => {
        if (capturedEpoch !== accountEpochRef.current || currentUserIdRef.current !== userId) return;
        const liveOcc = occurrenceRef.current?.occurrenceId === capturedOccId ? occurrenceRef.current : null;
        if (liveOcc) {
          liveOcc.evidenceCheckpointInFlight = false;
          if (res?.lease_token) liveOcc.evidenceLeaseToken = res.lease_token;
          if (capturedSourceIntent && liveOcc.evidenceSourceIntentToken === capturedSourceIntent) {
            liveOcc.evidenceSourceIntentToken = null;
          }
        }
        captureMilestonesSafe(res);
      })
      .catch((err) => {
        if (capturedEpoch !== accountEpochRef.current) return;
        const liveOcc = occurrenceRef.current?.occurrenceId === capturedOccId ? occurrenceRef.current : null;
        if (liveOcc) {
          liveOcc.evidenceCheckpointInFlight = false;
          if (err?.status === 409 || err?.status === 404) {
            liveOcc.evidenceLeaseToken = null;
            liveOcc.evidenceLeaseStatus = 'idle';
          } else {
            liveOcc.pendingEvidenceDeltaMs = Math.max(0, (Number(liveOcc.pendingEvidenceDeltaMs) || 0) + deltaMs);
          }
        }
      });
  }, [captureMilestonesSafe]);

  const sendEvidenceStop = useCallback((occ, action = 'pause', options = {}) => {
    const token = authTokenRef.current;
    const userId = currentUserIdRef.current;
    if (!token || !userId || !occ?.occurrenceId) return;
    if (!occ.evidenceLeaseToken) {
      if (occ.evidenceStarting) {
        occ.evidenceLeaseStatus = action === 'pause' ? 'paused' : 'stopped';
      }
      occ.pendingEvidenceDeltaMs = 0;
      return;
    }

    const leaseToken = occ.evidenceLeaseToken;
    const nextSeq = (Number(occ.evidenceSeq) || 0) + 1;
    const deltaMs = action === 'end'
      ? Math.max(0, Math.round(Number(options.measuredDeltaMs ?? occ.pendingEvidenceDeltaMs) || 0))
      : 0;
    const posMs = Math.max(0, Math.round((Number(options.positionSeconds ?? positionSecondsRef.current) || 0) * 1000));
    const capturedEpoch = accountEpochRef.current;
    const capturedOccId = occ.occurrenceId;

    occ.evidenceSeq = nextSeq;
    occ.evidenceLeaseToken = null;
    occ.evidenceLeaseStatus = action === 'pause' ? 'paused' : 'stopped';
    occ.evidenceStarting = false;
    occ.evidenceCheckpointInFlight = false;
    occ.pendingEvidenceDeltaMs = 0;

    stopPlaybackEvidence(
      {
        occurrence_id: capturedOccId,
        lease_token: leaseToken,
        seq: nextSeq,
        action,
        position_ms: posMs,
        measured_delta_ms: deltaMs,
        adapter_playing: false,
        is_preview: false,
        timezone: occ.evidenceTimezone || getBrowserTimezone(),
      },
      token,
      { keepalive: Boolean(options.keepalive) }
    )
      .then((res) => {
        if (options.keepalive) return;
        if (capturedEpoch !== accountEpochRef.current || currentUserIdRef.current !== userId) return;
        captureMilestonesSafe(res);
      })
      .catch(() => {
        // Non-fatal telemetry close
      });
  }, [captureMilestonesSafe]);

  sendEvidenceStopRef.current = sendEvidenceStop;

  const handleProviderPlaybackState = useCallback((playing, eventIdentity, eventSourceGen, eventFence) => {
    if (eventSourceGen != null && eventSourceGen !== playSessionRef.current.sessionId) return;
    if (eventIdentity !== playbackIdentityRef.current) return;
    const curOwnerEpoch = ownershipRef.current?.getCursor?.()?.ownerEpoch || 0;
    if (!eventFence || (Number(eventFence.ownerEpoch) || 0) !== curOwnerEpoch) return;
    // Non-owner PLAYING guard: never claim ownership or report playing from a follower tab
    if (playing === true && !ownershipRef.current?.isAudioOwner?.()) {
      wantsAutoplayRef.current = false;
      autoplayConfirmedRef.current = false;
      suppressPauseIdentityRef.current = null;
      playerRef.current?.stopPlaybackNow?.();
      setIsPlaying(false);
      return;
    }
    if (!playing && wantsAutoplayRef.current && !autoplayConfirmedRef.current) return;
    if (!playing && suppressPauseIdentityRef.current != null && eventIdentity === suppressPauseIdentityRef.current) {
      return;
    }
    if (playing) {
      autoplayConfirmedRef.current = true;
      setRestoredPaused(false);
      setAutoplayBlocked(false);
      dispatchPlaybackMachine({ type: 'ADAPTER_PLAYING' });
      setIsPlaying(true);
    } else {
      wantsAutoplayRef.current = false;
      dispatchPlaybackMachine({ type: 'ADAPTER_PAUSED' });
      if (occurrenceRef.current) occurrenceRef.current.lastPositionSeconds = null;
      sendEvidenceStopRef.current?.(occurrenceRef.current, 'pause', { measuredDeltaMs: 0 });
      flushOccurrenceSyncRef.current?.({ force: true });
    }
  }, [dispatchPlaybackMachine]);

  const handleAdapterStatusChange = useCallback((nextStatus, eventFence, meta = {}) => {
    const curFence = createAdapterFence({
      playbackIdentity: playbackIdentityRef.current,
      sourceGeneration: playSessionRef.current.sessionId,
      ownerEpoch: ownershipRef.current?.getCursor?.()?.ownerEpoch || 0,
    });
    if (!isFenceValid(curFence, eventFence, Boolean(ownershipRef.current?.isAudioOwner?.()))) return;
    switch (nextStatus) {
      case 'loading':
        dispatchPlaybackMachine({ type: 'ADAPTER_LOADING', reason: meta.reason });
        break;
      case 'ready':
        dispatchPlaybackMachine({ type: 'ADAPTER_READY' });
        break;
      case 'buffering':
        dispatchPlaybackMachine({ type: 'ADAPTER_BUFFERING', reason: meta.reason });
        break;
      case 'playing':
        if (ownershipRef.current?.isAudioOwner?.()) {
          dispatchPlaybackMachine({ type: 'ADAPTER_PLAYING' });
        }
        break;
      case 'paused':
        dispatchPlaybackMachine({ type: 'ADAPTER_PAUSED', reason: meta.reason });
        break;
      case 'autoplay_blocked':
        dispatchPlaybackMachine({ type: 'ADAPTER_AUTOPLAY_BLOCKED', reason: meta.reason });
        break;
      case 'recovering':
        dispatchPlaybackMachine({ type: 'START_RECOVERY' });
        break;
      case 'ended':
        dispatchPlaybackMachine({ type: 'ADAPTER_ENDED' });
        break;
      case 'error':
        dispatchPlaybackMachine({ type: 'ADAPTER_ERROR', reason: meta.reason });
        break;
      case 'stalled':
        dispatchPlaybackMachine({ type: 'TICK_STALL_CHECK', thresholdMs: 0 });
        break;
      default:
        break;
    }
  }, [dispatchPlaybackMachine]);

  const handleMuteState = useCallback(({ platform, muted: observedMuted, fence: eventFence } = {}) => {
    const curFence = createAdapterFence({
      playbackIdentity: playbackIdentityRef.current,
      sourceGeneration: playSessionRef.current.sessionId,
      ownerEpoch: ownershipRef.current?.getCursor?.()?.ownerEpoch || 0,
    });
    if (!isFenceValid(curFence, eventFence, Boolean(ownershipRef.current?.isAudioOwner?.()))) return;
    dispatchPlaybackMachine({ type: 'MUTE_OBSERVED', platform, muted: observedMuted });
  }, [dispatchPlaybackMachine]);

  const handleStallTick = useCallback((nowMs) => {
    dispatchPlaybackMachine({ type: 'TICK_STALL_CHECK', now: nowMs });
  }, [dispatchPlaybackMachine]);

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
  const [sourceDiscovery, setSourceDiscovery] = useState({
    status: 'idle',
    sources: [],
    providers: {},
    defaultPlatform: '',
    error: '',
  });
  const sourceDiscoveryCacheRef = useRef(createSourceDiscoveryCache());
  const sourceDiscoveryAbortRef = useRef(null);
  const sourceDiscoveryFenceRef = useRef({ viewer: '', key: '', seq: 0 });
  const [queueState, setQueueState] = useState({ queue: [], baseQueue: null, currentUid: null, queueIndex: -1 });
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
    sourceDiscoveryAbortRef.current?.abort();
    catalogSearchControllerRef.current?.abort();
    statsLocalAbortRef.current?.abort();
    statsReportedAbortRef.current?.abort();
    driftAbortRef.current?.abort();
    if (driftDebounceRef.current) window.clearTimeout(driftDebounceRef.current);
  }, []);

  // Modals
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncWelcome, setSyncWelcome] = useState(false);
  const [syncInitialMode, setSyncInitialMode] = useState('import');
  const [syncInitialPlatform, setSyncInitialPlatform] = useState('');
  const [connectionsRevision, setConnectionsRevision] = useState(0);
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
    playlistTrack ||
    creditsTarget
  );

  const { localAudioSrc, localNotice } = useLocalUploadSrc(
    activeTrack,
    stream,
    authToken,
    currentUserId,
    localRetryNonce
  );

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
        const nextEntityKey = nextEntry.entity ? `${nextEntry.entity.provider || ''}:${nextEntry.entity.kind || ''}:${nextEntry.entity.external_id || nextEntry.entity.id || nextEntry.entity.name || nextEntry.entity.title || ''}` : '';
        const topEntityKey = top?.entity ? `${top.entity.provider || ''}:${top.entity.kind || ''}:${top.entity.external_id || top.entity.id || top.entity.name || top.entity.title || ''}` : '';
        if (
          top &&
          top.view === nextEntry.view &&
          top.playlistId === nextEntry.playlistId &&
          top.artistName === nextEntry.artistName &&
          topEntityKey === nextEntityKey &&
          (top.profileSection || 'profile') === (nextEntry.profileSection || 'profile')
        ) {
          return prev;
        }
        const updated = [...sliced, { entity: null, ...nextEntry }];
        setNavIndex(updated.length - 1);
        return updated;
      });
    },
    [navIndex]
  );

  const handleOpenEntity = useCallback((entity) => {
    if (!entity) return;
    artistResolveAbortRef.current?.abort();
    artistResolveSeqRef.current += 1;
    setArtistResolution({ status: '', reason: '' });
    navigateTo({
      view: 'artist',
      playlistId: null,
      artistName: entity.name || entity.title || '',
      entity,
    });
  }, [navigateTo]);

  const handleSelectArtist = useCallback((rawName, hint = {}) => {
    const cleanName = String(rawName || '').trim();
    if (!cleanName) return;
    artistResolveAbortRef.current?.abort();
    const controller = new AbortController();
    artistResolveAbortRef.current = controller;
    const seq = ++artistResolveSeqRef.current;
    const capturedEpoch = accountEpochRef.current;
    const token = authTokenRef.current;

    setArtistResolution({ status: '', reason: '' });
    navigateTo({ view: 'artist', playlistId: null, artistName: cleanName, entity: null });

    const trackId = hint?.master_track_id ?? hint?.trackId ?? null;
    const provider = hint?.provider || '';
    const externalId = hint?.external_id ?? hint?.externalId ?? '';

    resolveCatalogArtist({ name: cleanName, trackId, provider, externalId }, token, controller.signal)
      .then((res) => {
        if (controller.signal.aborted || seq !== artistResolveSeqRef.current || capturedEpoch !== accountEpochRef.current) {
          return;
        }
        const status = String(res?.resolution_status || '');
        const reason = typeof res?.reason === 'string' ? res.reason : '';
        if (status === 'resolved' && res?.entity && (res.entity.external_id || res.entity.id) && res.entity.provider) {
          setArtistResolution({ status: 'resolved', reason: '' });
          setNavHistory((prev) => {
            const copy = [...prev];
            const idx = copy.length - 1;
            if (idx >= 0 && copy[idx]?.view === 'artist' && String(copy[idx]?.artistName || '').toLowerCase() === cleanName.toLowerCase()) {
              copy[idx] = { ...copy[idx], entity: res.entity, artistName: res.entity.name || cleanName };
            }
            return copy;
          });
        } else if (res?.fallback_entity && (res.fallback_entity.external_id || res.fallback_entity.id) && res.fallback_entity.provider) {
          setArtistResolution({ status: status || 'local_only', reason });
          setNavHistory((prev) => {
            const copy = [...prev];
            const idx = copy.length - 1;
            if (idx >= 0 && copy[idx]?.view === 'artist' && String(copy[idx]?.artistName || '').toLowerCase() === cleanName.toLowerCase()) {
              copy[idx] = { ...copy[idx], entity: res.fallback_entity };
            }
            return copy;
          });
        } else {
          setArtistResolution({
            status: status || 'local_only',
            reason: reason || 'Showing matching tracks from your local OmniStream library.',
          });
        }
      })
      .catch((err) => {
        if (err?.name === 'AbortError' || controller.signal.aborted || seq !== artistResolveSeqRef.current || capturedEpoch !== accountEpochRef.current) {
          return;
        }
        setArtistResolution({
          status: 'local_only',
          reason: 'Provider artist lookup is unavailable right now. Showing local catalog tracks.',
        });
      });
  }, [navigateTo]);

  const mergeStatsRows = useCallback((rows = [], includeReported = true) => {
    if (!Array.isArray(rows) || rows.length === 0) return;
    setStatsByKey((prev) => {
      const next = { ...prev };
      for (const row of rows) {
        if (!row) continue;
        const keys = [];
        if (row.master_track_id != null) keys.push(`local:${row.master_track_id}`);
        if (row.provider && row.external_id) keys.push(`live:${row.provider}:${row.external_id}`);
        if (row.key) keys.push(row.key);
        if (!keys.length) continue;

        let existingReported = null;
        let existingReportedStatus = null;
        for (const k of keys) {
          if (!existingReported && Array.isArray(prev[k]?.reported_counts) && prev[k].reported_counts.length > 0) {
            existingReported = prev[k].reported_counts;
          }
          if (!existingReportedStatus && Array.isArray(prev[k]?.reported_status) && prev[k].reported_status.length > 0) {
            existingReportedStatus = prev[k].reported_status;
          }
          if (existingReported && existingReportedStatus) break;
        }
        const incomingReported = Array.isArray(row.reported_counts) ? row.reported_counts : [];
        const incomingReportedStatus = Array.isArray(row.reported_status) ? row.reported_status : [];
        // Preserve previously fetched reported_counts and reported_status on local-only polls (include_reported: false)
        const mergedRow = {
          ...row,
          reported_counts: includeReported
            ? (incomingReported.length > 0 ? incomingReported : (existingReported || []))
            : (existingReported || incomingReported || []),
          reported_status: includeReported
            ? (incomingReportedStatus.length > 0 ? incomingReportedStatus : (existingReportedStatus || []))
            : (existingReportedStatus || incomingReportedStatus || []),
        };
        for (const k of keys) {
          next[k] = mergedRow;
        }
      }
      return next;
    });
  }, []);

  const buildDedupedStatsBatch = useCallback((items = []) => {
    const queries = [];
    const keys = [];
    const seen = new Set();
    for (const track of items) {
      if (!track) continue;
      const key = buildStatsKey(track);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      if (track.master_track_id != null) {
        queries.push({ master_track_id: Number(track.master_track_id) });
        keys.push(key);
      } else if (track.provider && track.external_id) {
        queries.push({ provider: String(track.provider), external_id: String(track.external_id) });
        keys.push(key);
      }
      if (queries.length >= 50) break;
    }
    return { queries, keys };
  }, []);

  const runStatsBatch = useCallback(async (items = [], { includeReported = true, fromPoller = false, pollerBatch = null } = {}) => {
    const lane = includeReported ? 'reported' : 'local';
    const releasePollerInFlight = () => {
      if (fromPoller && Array.isArray(pollerBatch) && pollerBatch.length > 0) {
        statsPollerRef.current?.markInFlight(lane, pollerBatch, false);
      }
    };
    const { queries, keys } = buildDedupedStatsBatch(items);
    if (!queries.length) {
      releasePollerInFlight();
      return;
    }

    const inFlightRef = includeReported ? statsReportedInFlightRef : statsLocalInFlightRef;
    const abortRef = includeReported ? statsReportedAbortRef : statsLocalAbortRef;
    if (inFlightRef.current) return;

    const targetQueries = [];
    const targetKeys = [];
    const now = Date.now();
    if (includeReported && !fromPoller) {
      for (let i = 0; i < queries.length; i += 1) {
        const lastFetched = statsReportedFetchedAtRef.current.get(keys[i]) || 0;
        if (now - lastFetched >= STATS_REPORTED_TTL_MS) {
          targetQueries.push(queries[i]);
          targetKeys.push(keys[i]);
        }
      }
      if (!targetQueries.length) {
        releasePollerInFlight();
        return;
      }
    } else {
      targetQueries.push(...queries);
      targetKeys.push(...keys);
    }

    const capturedEpoch = accountEpochRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    inFlightRef.current = true;
    const timeoutId = window.setTimeout(() => controller.abort(), STATS_REQUEST_TIMEOUT_MS);
    let pollerSettled = false;

    try {
      const data = await fetchListeningCounts(
        targetQueries,
        authTokenRef.current,
        controller.signal,
        { includeReported }
      );
      if (controller.signal.aborted || capturedEpoch !== accountEpochRef.current) return;
      const rows = data?.counts || [];
      if (includeReported) {
        const doneAt = Date.now();
        for (const k of targetKeys) statsReportedFetchedAtRef.current.set(k, doneAt);
        for (const row of rows) {
          if (row?.master_track_id != null) statsReportedFetchedAtRef.current.set(`local:${row.master_track_id}`, doneAt);
          if (row?.provider && row?.external_id) statsReportedFetchedAtRef.current.set(`live:${row.provider}:${row.external_id}`, doneAt);
          if (row?.key) statsReportedFetchedAtRef.current.set(row.key, doneAt);
        }
      }
      statsPollerRef.current?.recordSuccess(lane, data, { requestedKeys: targetKeys });
      pollerSettled = true;
      mergeStatsRows(rows, includeReported);
    } catch (err) {
      if (controller.signal.aborted || capturedEpoch !== accountEpochRef.current) return;
      statsPollerRef.current?.recordError(lane, err, { requestedKeys: targetKeys });
      pollerSettled = true;
      // Quiet recovery: ignore aborted/transient stats poll failures
    } finally {
      window.clearTimeout(timeoutId);
      if (!pollerSettled && (abortRef.current === controller || capturedEpoch === accountEpochRef.current)) {
        releasePollerInFlight();
      }
      if (abortRef.current === controller) {
        abortRef.current = null;
        inFlightRef.current = false;
      }
      // If a priority local refresh was queued while this local request was in flight, dispatch it right away!
      if (!includeReported && statsPollerRef.current?.hasPendingPriorityLocal?.() && document.visibilityState === 'visible') {
        statsPollerRef.current.tick();
      }
    }
  }, [buildDedupedStatsBatch, mergeStatsRows]);

  const fetchStatsForTracks = useCallback((items = [], options = {}) => {
    if (!Array.isArray(items) || items.length === 0 || document.visibilityState !== 'visible') return;
    if (statsPollerRef.current) {
      statsPollerRef.current.tick();
      return;
    }
    const includeReported = options?.includeReported !== false;
    runStatsBatch(items, { includeReported: false });
    if (includeReported) {
      runStatsBatch(items, { includeReported: true });
    }
  }, [runStatsBatch]);

  const getActiveStatsTracks = useCallback(() => {
    const combined = [];
    if (activeTrackRef.current) combined.push(activeTrackRef.current);
    for (const e of queueStateRef.current?.queue || []) {
      if (e?.track) combined.push(e.track);
      if (combined.length >= 50) break;
    }
    for (const t of statsViewTracksRef.current || []) {
      if (t) combined.push(t);
      if (combined.length >= 50) break;
    }
    return combined;
  }, []);

  const handleRegisterVisibleTracks = useCallback((items = []) => {
    if (!Array.isArray(items)) return;
    statsViewTracksRef.current = items.slice(0, 50);
    statsPollerRef.current?.registerScope('view', items.slice(0, 50), { trigger: false });
    fetchStatsForTracks(items, { includeReported: true });
  }, [fetchStatsForTracks]);

  const handleRegisterSuggestionTracks = useCallback((items = [], scopeId = 'default') => {
    if (!Array.isArray(items)) return;
    statsPollerRef.current?.registerScope(`suggestions:${scopeId}`, items.slice(0, 50), { trigger: true });
  }, []);

  // Initialize adaptive statsPoller with active/list cadences, per-target deadlines & 429 backoff
  useEffect(() => {
    const poller = createStatsPoller({
      onDispatch: (lane, batch) => {
        if (!batch || batch.length === 0) return;
        const tracksToFetch = batch.map((item) => item.descriptor).filter(Boolean);
        const includeReported = lane === 'reported';
        const inFlightRef = includeReported ? statsReportedInFlightRef : statsLocalInFlightRef;
        if (inFlightRef.current) return;
        poller.markInFlight(lane, batch, true);
        runStatsBatch(tracksToFetch, { includeReported, fromPoller: true, pollerBatch: batch });
      },
    });
    statsPollerRef.current = poller;
    poller.setVisible(document.visibilityState === 'visible', { triggerOnShow: false });
    return () => {
      poller.clear();
      statsPollerRef.current = null;
    };
  }, [runStatsBatch]);

  // Keep active track, resolved dynamic source & queue registered with statsPoller
  useEffect(() => {
    statsPollerRef.current?.setActiveTrack(activeTrack, { trigger: document.visibilityState === 'visible' });
  }, [activeTrack]);

  useEffect(() => {
    statsPollerRef.current?.setActiveDynamicTarget(stream, { trigger: document.visibilityState === 'visible' });
  }, [stream?.platform, stream?.external_track_id, activeTrack]);

  useEffect(() => {
    const qTracks = (queueState.queue || []).map((e) => e?.track).filter(Boolean);
    statsPollerRef.current?.registerScope('queue', qTracks, { trigger: false });
  }, [queueState.queue]);

  // Keep visible scope tracks updated when view/data changes
  useEffect(() => {
    if (['likes', 'charts'].includes(activeView) || (activeView === 'artist' && selectedEntity)) {
      return;
    }
    let viewTracks = [];
    if (activeView === 'library') {
      viewTracks = tracks.slice(0, 50);
    } else if (activeView === 'playlist' && playlistDetail?.tracks) {
      viewTracks = playlistDetail.tracks.slice(0, 50);
    } else if (activeView === 'search') {
      viewTracks = [...(searchState.local_results || []), ...(searchState.provider_results || [])].slice(0, 50);
    } else if (activeView === 'artist' && selectedArtist) {
      viewTracks = (selectedArtist.tracks || []).slice(0, 50);
    } else if (activeView === 'home') {
      viewTracks = tracks.slice(0, 20);
    }
    statsViewTracksRef.current = viewTracks;
    statsPollerRef.current?.registerScope('view', viewTracks, { trigger: false });
    const batch = getActiveStatsTracks();
    if (batch.length > 0 && document.visibilityState === 'visible') {
      fetchStatsForTracks(batch, { includeReported: true });
    }
  }, [activeView, tracks, playlistDetail, searchState.local_results, searchState.provider_results, selectedArtist, selectedEntity, getActiveStatsTracks, fetchStatsForTracks]);

  // Adaptive stats poll (local active 3s / lists 15s, reported active 25s / lists 60s); pause when hidden; due refresh on focus/visibility
  useEffect(() => {
    function triggerVisibleRefresh() {
      const isVisible = document.visibilityState === 'visible';
      if (statsPollerRef.current) {
        statsPollerRef.current.setVisible(isVisible, { triggerOnShow: true });
        return;
      }
      if (!isVisible) return;
      const batch = getActiveStatsTracks();
      if (!batch.length) return;
      runStatsBatch(batch, { includeReported: false });
      runStatsBatch(batch, { includeReported: true });
    }
    function handleWindowFocus() {
      if (document.visibilityState !== 'visible') return;
      statsPollerRef.current?.handleFocus();
    }
    const intervalId = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (statsPollerRef.current) {
        statsPollerRef.current.tick();
        return;
      }
      const batch = getActiveStatsTracks();
      if (!batch.length) return;
      runStatsBatch(batch, { includeReported: false });
    }, STATS_LOCAL_POLL_MS);
    document.addEventListener('visibilitychange', triggerVisibleRefresh);
    window.addEventListener('focus', handleWindowFocus);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', triggerVisibleRefresh);
      window.removeEventListener('focus', handleWindowFocus);
    };
  }, [getActiveStatsTracks, runStatsBatch]);

  const buildSessionPayload = useCallback(() => {
    const qs = normalizeQueueSnapshot(queueStateRef.current);
    return {
      v: 2,
      savedAt: Date.now(),
      audioActive: Boolean(ownershipRef.current?.isAudioOwner?.()),
      isPlaying: Boolean(isPlayingRef.current),
      queue: qs.queue,
      ...(qs.baseQueue && qs.baseQueue.length > 0 ? { baseQueue: qs.baseQueue } : {}),
      currentUid: qs.currentUid,
      activeTrack: activeTrackRef.current,
      requestedPlatform: preferredPlatformRef.current,
      lastResolved: lastResolvedRef.current,
      positionSeconds: positionSecondsRef.current,
      repeat: repeatModeRef.current,
      shuffle: shuffleRef.current,
      volume: effectiveVolumeRef.current,
      muted: mutedRef.current,
      lastNonZeroVolume: lastNonZeroVolumeRef.current,
      context: playbackContextRef.current,
      occurrenceId: occurrenceRef.current?.occurrenceId || null,
      measuredSeconds: occurrenceRef.current?.measuredSeconds || 0,
    };
  }, []);

  const persistCurrentSession = useCallback(({ force = false, payloadOverride = null, audioActive } = {}) => {
    const coordinator = ownershipRef.current;
    if (!coordinator || !coordinator.isOwner()) return false;
    coordinator.markDirty();
    const res = coordinator.writeIfOwner(payloadOverride || buildSessionPayload(), {
      force,
      ...(typeof audioActive === 'boolean' ? { audioActive } : {}),
    });
    if (res?.ok) {
      lastSessionWriteAtRef.current = Date.now();
      return true;
    }
    return false;
  }, [buildSessionPayload]);

  const applyRemoteSnapshot = useCallback((snapshot) => {
    if (!snapshot) return;
    setRepeatMode(snapshot.repeat || 'off');
    repeatModeRef.current = snapshot.repeat || 'off';
    setShuffle(Boolean(snapshot.shuffle));
    shuffleRef.current = Boolean(snapshot.shuffle);
    const vol = typeof snapshot.volume === 'number' ? snapshot.volume : 1;
    const isMuted = Boolean(snapshot.muted || vol === 0);
    const lnz = typeof snapshot.lastNonZeroVolume === 'number' ? snapshot.lastNonZeroVolume : (vol >= 0.02 ? vol : 0.8);
    setMuted(isMuted);
    mutedRef.current = isMuted;
    setLastNonZeroVolume(lnz);
    lastNonZeroVolumeRef.current = lnz;
    if (!isMuted) {
      setPreferredVolume(vol);
      preferredVolumeRef.current = vol;
    }
    effectiveVolumeRef.current = isMuted ? 0 : vol;

    // Reconcile true empty queues and currentUid: null cleanly (never ignore empty queues!)
    const incomingQueue = Array.isArray(snapshot.queue) ? snapshot.queue : [];
    const restored = restoreQueueEntries(incomingQueue, snapshot.currentUid ?? null);
    const nextQueueState = {
      queue: restored.queue,
      baseQueue: Array.isArray(snapshot.baseQueue) && snapshot.baseQueue.length > 0
        ? snapshot.baseQueue
        : (snapshot.shuffle && restored.queue.length > 0 ? restored.queue : null),
      currentUid: restored.queueIndex >= 0 ? restored.queue[restored.queueIndex]?.uid || null : null,
      queueIndex: restored.queueIndex,
    };
    baseQueueRef.current = nextQueueState.baseQueue;
    queueStateRef.current = nextQueueState;
    setQueueState(nextQueueState);

    if (incomingQueue.length === 0 && !snapshot.activeTrack) {
      activeTrackRef.current = null;
      setActiveTrack(null);
      setStream(null);
      setIsPlaying(false);
    }
  }, []);

  const announceQueueStatus = useCallback((msg) => {
    setQueueAnnouncement('');
    window.requestAnimationFrame(() => setQueueAnnouncement(msg));
  }, []);

  const openCreditsForTrack = useCallback((track) => {
    const identity = getTrackInformationIdentity(track);
    if (!identity) {
      showNotice('Song credits are not available for this item.');
      return;
    }
    setCreditsSeedTrack(track);
    setCreditsTarget(identity);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('credits', identity.paramValue);
      window.history.pushState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    }
  }, [showNotice]);

  const closeCreditsDialog = useCallback(() => {
    setCreditsTarget(null);
    setCreditsSeedTrack(null);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      if (url.searchParams.has('credits')) {
        url.searchParams.delete('credits');
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      }
    }
  }, []);

  // Sync ?credits= deep-link on browser back/forward
  useEffect(() => {
    function handlePopState() {
      const next = readCreditsParamFromUrl();
      setCreditsTarget(next);
      if (!next) setCreditsSeedTrack(null);
    }
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const loadRecommendations = useCallback(async () => {
    recommendationsAbortRef.current?.abort();
    const controller = new AbortController();
    recommendationsAbortRef.current = controller;
    recommendationsInFlightRef.current = true;
    const seq = ++recommendationsSeqRef.current;
    const capturedEpoch = accountEpochRef.current;
    const viewerScope = currentUserIdRef.current ? String(currentUserIdRef.current) : 'guest';
    const homeRingKey = buildRecentBatchScopeKey(viewerScope, 'home', 'for-you');
    setRecommendationsLoading(true);
    setRecommendationsError('');
    setRecommendationsRefreshNotice(null);
    recommendationsRotationRef.current = 0;
    recommendationsPageRef.current = 0;
    try {
      const data = await fetchRecommendations(12, authTokenRef.current, controller.signal);
      if (controller.signal.aborted || seq !== recommendationsSeqRef.current || capturedEpoch !== accountEpochRef.current) {
        return;
      }
      setRecommendations(data || null);
      const tracksToHydrate = [
        ...((data?.shelves || []).flatMap((s) => (s.items || []).map((i) => i.track))),
        ...((data?.autoQueue || []).map((i) => i.track)),
      ].filter(Boolean);
      if (tracksToHydrate.length > 0) {
        homeRecentRingRef.current?.record(homeRingKey, tracksToHydrate);
      }
      if (authTokenRef.current && tracksToHydrate.length > 0) {
        likesStore.hydrateFromTracks(tracksToHydrate.slice(0, 50), authTokenRef.current);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted || seq !== recommendationsSeqRef.current || capturedEpoch !== accountEpochRef.current) {
        return;
      }
      setRecommendationsError(err?.message || 'Recommendations are unavailable right now.');
    } finally {
      if (seq === recommendationsSeqRef.current && capturedEpoch === accountEpochRef.current) {
        recommendationsInFlightRef.current = false;
        setRecommendationsLoading(false);
      }
    }
  }, []);

  const handleRefreshRecommendations = useCallback(async () => {
    if (recommendationsInFlightRef.current) return;
    recommendationsAbortRef.current?.abort();
    const controller = new AbortController();
    recommendationsAbortRef.current = controller;
    recommendationsInFlightRef.current = true;
    const seq = ++recommendationsSeqRef.current;
    const capturedEpoch = accountEpochRef.current;
    const viewerScope = currentUserIdRef.current ? String(currentUserIdRef.current) : 'guest';
    const homeRingKey = buildRecentBatchScopeKey(viewerScope, 'home', 'for-you');
    const prevRecs = recommendationsRef.current;
    const prevShelfTracks = (prevRecs?.shelves || [])
      .flatMap((shelf) => (Array.isArray(shelf?.items) ? shelf.items : []))
      .map((entry) => entry?.track || entry)
      .filter(Boolean);
    const nextRotation = recommendationsRotationRef.current + 1;
    const requestPage = Math.min(Math.max(Math.round(recommendationsPageRef.current), 0), 50);
    const exclude = mergePrioritizedExcludes({
      seedTracks: activeTrackRef.current ? [activeTrackRef.current] : [],
      queueTracks: (queueStateRef.current?.queue || []).map((entry) => entry.track).filter(Boolean),
      viewTracks: prevShelfTracks,
      recentTracks: homeRecentRingRef.current?.getTracks(homeRingKey) || [],
      max: 100,
    });

    setRecommendationsLoading(true);
    setRecommendationsError('');
    setRecommendationsRefreshNotice(null);
    try {
      const data = await refreshRecommendations(
        { limit: 12, rotation: nextRotation, page: requestPage, exclude },
        authTokenRef.current,
        controller.signal
      );
      if (controller.signal.aborted || seq !== recommendationsSeqRef.current || capturedEpoch !== accountEpochRef.current) {
        return;
      }

      const refreshMeta = data?.refresh && typeof data.refresh === 'object' ? data.refresh : null;
      const retryAfter = Number.isFinite(Number(refreshMeta?.retry_after_seconds)) && Number(refreshMeta.retry_after_seconds) > 0
        ? Math.ceil(Number(refreshMeta.retry_after_seconds))
        : null;

      // Truthful error response: preserve previous visible shelves and NEVER disguise as exhausted
      if (refreshMeta?.status === 'error') {
        const baseMsg = refreshMeta.reason || 'Recommendations could not be refreshed right now.';
        const message = retryAfter ? `${baseMsg} Retry in ${retryAfter}s.` : baseMsg;
        setRecommendationsError(message);
        setRecommendationsRefreshNotice({
          tone: 'error',
          message,
          retryAfterSeconds: retryAfter,
          canRetry: true,
        });
        return;
      }

      recommendationsRotationRef.current = nextRotation;
      if (refreshMeta?.next_page != null && Number.isFinite(Number(refreshMeta.next_page))) {
        recommendationsPageRef.current = Math.min(Math.max(Math.round(Number(refreshMeta.next_page)), 0), 50);
      } else {
        recommendationsPageRef.current = (requestPage + 1) % 51;
      }

      const nextShelfTracks = (data?.shelves || [])
        .flatMap((shelf) => (Array.isArray(shelf?.items) ? shelf.items : []))
        .map((entry) => entry?.track || entry)
        .filter(Boolean);
      const diff = diffAliasUniqueSuggestions(nextShelfTracks, prevShelfTracks);

      if (refreshMeta?.status === 'exhausted' && prevShelfTracks.length > 0 && !diff.hasNewItems) {
        setRecommendationsRefreshNotice({
          tone: 'exhausted',
          message: refreshMeta.reason || 'No more fresh recommendations are available right now.',
          retryAfterSeconds: null,
          canRetry: false,
        });
        return;
      }

      if (prevShelfTracks.length > 0 && !diff.hasNewItems) {
        setRecommendationsRefreshNotice({
          tone: 'exhausted',
          message: refreshMeta?.reason || 'All matching picks are already shown.',
          retryAfterSeconds: null,
          canRetry: false,
        });
        return;
      }

      setRecommendations(data || null);
      const tracksToHydrate = [
        ...nextShelfTracks,
        ...((data?.autoQueue || []).map((i) => i.track)),
      ].filter(Boolean);
      if (tracksToHydrate.length > 0) {
        homeRecentRingRef.current?.record(homeRingKey, tracksToHydrate);
      }
      if (authTokenRef.current && tracksToHydrate.length > 0) {
        likesStore.hydrateFromTracks(tracksToHydrate.slice(0, 50), authTokenRef.current);
      }

      const newCount = diff.newCount || Number(refreshMeta?.new_count) || 0;
      const parts = [`Updated with ${newCount} fresh pick${newCount === 1 ? '' : 's'}.`];
      if (refreshMeta?.fallback_used && refreshMeta?.fallback_label) {
        parts.push(refreshMeta.fallback_label);
      } else if (refreshMeta?.partial) {
        parts.push('Some providers were unavailable.');
      }
      setRecommendationsRefreshNotice({
        tone: 'updated',
        message: parts.join(' '),
        retryAfterSeconds: null,
        canRetry: false,
      });
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted || seq !== recommendationsSeqRef.current || capturedEpoch !== accountEpochRef.current) {
        return;
      }
      const retryAfterRaw =
        err?.payload?.refresh?.retry_after_seconds ??
        err?.payload?.retry_after_seconds ??
        null;
      const retryAfter = Number.isFinite(Number(retryAfterRaw)) && Number(retryAfterRaw) > 0
        ? Math.ceil(Number(retryAfterRaw))
        : null;
      const baseMsg = err?.message || 'Recommendations could not be refreshed right now.';
      const message = retryAfter ? `${baseMsg} Retry in ${retryAfter}s.` : baseMsg;
      setRecommendationsError(message);
      setRecommendationsRefreshNotice({
        tone: 'error',
        message,
        retryAfterSeconds: retryAfter,
        canRetry: true,
      });
    } finally {
      if (seq === recommendationsSeqRef.current && capturedEpoch === accountEpochRef.current) {
        recommendationsInFlightRef.current = false;
        setRecommendationsLoading(false);
      }
    }
  }, []);

  const sendPlaybackFeedback = useCallback((outcome, trackOverride = null, streamOverride = null, options = {}) => {
    const token = authTokenRef.current;
    const occ = occurrenceRef.current;
    if (!token || !occ) return;
    const track = trackOverride || activeTrackRef.current;
    const streamObj = streamOverride || streamRef.current;
    const dur = options.durationSeconds ?? durationSecondsRef.current;
    if (outcome === 'completed' && !isCompletionFeedback(occ, dur)) return;
    if (outcome === 'skipped' && !shouldSendSkipFeedback(occ, dur)) return;
    const payload = buildFeedbackPayload(occ, outcome, track, streamObj);
    if (!payload) return;

    const capturedEpoch = accountEpochRef.current;
    const capturedOccId = occ.occurrenceId;
    occ.feedbackSubmitting = true;
    recordPlaybackFeedback(payload, token, { keepalive: options.keepalive })
      .then(() => {
        if (capturedEpoch !== accountEpochRef.current) return;
        if (occurrenceRef.current?.occurrenceId === capturedOccId) {
          occurrenceRef.current.feedbackSent = true;
          occurrenceRef.current.feedbackSubmitting = false;
        }
      })
      .catch((err) => {
        if (capturedEpoch !== accountEpochRef.current) return;
        if (occurrenceRef.current?.occurrenceId === capturedOccId) {
          // 200/409 mean server already recorded an outcome for this occurrence
          if (err?.status === 409) {
            occurrenceRef.current.feedbackSent = true;
          }
          occurrenceRef.current.feedbackSubmitting = false;
        }
      });
  }, []);

  const handleVolumeChange = useCallback((nextValue) => {
    const clamped = Math.min(Math.max(Number(nextValue) || 0, 0), 1);
    setPreferredVolume(clamped);
    preferredVolumeRef.current = clamped;
    const shouldMute = clamped === 0;
    setMuted(shouldMute);
    mutedRef.current = shouldMute;
    dispatchPlaybackMachine({ type: 'SET_INTENTIONAL_MUTE', muted: shouldMute });
    if (clamped >= 0.02) {
      setLastNonZeroVolume(clamped);
      lastNonZeroVolumeRef.current = clamped;
    }
    effectiveVolumeRef.current = shouldMute ? 0 : clamped;
  }, [dispatchPlaybackMachine]);

  const handleToggleMute = useCallback(() => {
    if (mutedRef.current || effectiveVolumeRef.current === 0) {
      const restored = Math.min(Math.max(lastNonZeroVolumeRef.current || 0.8, 0.02), 1);
      setMuted(false);
      mutedRef.current = false;
      dispatchPlaybackMachine({ type: 'SET_INTENTIONAL_MUTE', muted: false });
      setPreferredVolume(restored);
      preferredVolumeRef.current = restored;
      effectiveVolumeRef.current = restored;
    } else {
      if (effectiveVolumeRef.current >= 0.02) {
        setLastNonZeroVolume(effectiveVolumeRef.current);
        lastNonZeroVolumeRef.current = effectiveVolumeRef.current;
      }
      setMuted(true);
      mutedRef.current = true;
      dispatchPlaybackMachine({ type: 'SET_INTENTIONAL_MUTE', muted: true });
      effectiveVolumeRef.current = 0;
    }
  }, [dispatchPlaybackMachine]);

  const handleUnmutePlayback = useCallback(() => {
    const restored = Math.min(Math.max(preferredVolumeRef.current || lastNonZeroVolumeRef.current || 0.8, 0.02), 1);
    mutedRef.current = false;
    preferredVolumeRef.current = restored;
    effectiveVolumeRef.current = restored;
    setMuted(false);
    setPreferredVolume(restored);
    dispatchPlaybackMachine({ type: 'SET_INTENTIONAL_MUTE', muted: false });
    playerRef.current?.syncVolume?.();
  }, [dispatchPlaybackMachine]);

  const abortAllInFlight = useCallback(() => {
    playSessionRef.current.fallbackAbortController?.abort();
    playSessionRef.current.streamAbortController?.abort();
    playSessionRef.current.fallbackAbortController = null;
    playSessionRef.current.streamAbortController = null;
    playSessionRef.current.inFlight = false;
    playSessionRef.current.sessionId += 1;
    sourceDiscoveryAbortRef.current?.abort();
    sourceDiscoveryAbortRef.current = null;
    catalogSearchControllerRef.current?.abort();
    catalogSearchControllerRef.current = null;
    searchGenRef.current += 1;
    statsLocalAbortRef.current?.abort();
    statsReportedAbortRef.current?.abort();
    statsLocalAbortRef.current = null;
    statsReportedAbortRef.current = null;
    statsLocalInFlightRef.current = false;
    statsReportedInFlightRef.current = false;
    driftAbortRef.current?.abort();
    driftAbortRef.current = null;
    driftInFlightRef.current = false;
    artistResolveAbortRef.current?.abort();
    artistResolveAbortRef.current = null;
    artistResolveSeqRef.current += 1;
    recommendationsAbortRef.current?.abort();
    recommendationsAbortRef.current = null;
    recommendationsSeqRef.current += 1;
    if (driftDebounceRef.current) {
      window.clearTimeout(driftDebounceRef.current);
      driftDebounceRef.current = 0;
    }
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
    if (driftInFlightRef.current) return;
    const now = Date.now();
    if (!force && driftLastSuccessAtRef.current > 0 && now - driftLastSuccessAtRef.current < DRIFT_STALE_MS) {
      return;
    }

    const capturedEpoch = accountEpochRef.current;
    driftAbortRef.current?.abort();
    const controller = new AbortController();
    driftAbortRef.current = controller;
    driftInFlightRef.current = true;

    try {
      const data = await fetchPlaylistDrift(token, controller.signal);
      if (controller.signal.aborted || capturedEpoch !== accountEpochRef.current) return;
      driftLastSuccessAtRef.current = Date.now();
      setDriftState({
        links: Array.isArray(data?.links) ? data.links : [],
        partial: Boolean(data?.partial),
        checked: true,
      });
    } catch {
      if (controller.signal.aborted || capturedEpoch !== accountEpochRef.current) return;
      // Do NOT record driftLastSuccessAtRef on failure so retries stay eligible
      setDriftState((prev) => ({ ...prev, checked: true }));
    } finally {
      if (driftAbortRef.current === controller) {
        driftAbortRef.current = null;
        driftInFlightRef.current = false;
      }
    }
  }, []);

  const scheduleHomeDriftCheck = useCallback((force = false) => {
    if (!authTokenRef.current || !currentUserIdRef.current) return;
    if (document.visibilityState !== 'visible') return;
    if (driftDebounceRef.current) window.clearTimeout(driftDebounceRef.current);
    driftDebounceRef.current = window.setTimeout(() => {
      driftDebounceRef.current = 0;
      if (!authTokenRef.current || !currentUserIdRef.current) return;
      if (document.visibilityState !== 'visible') return;
      runDriftCheck(force);
    }, DRIFT_DEBOUNCE_MS);
  }, [runDriftCheck]);

  useEffect(() => {
    likesStore.setAccount(authToken, currentUserId);
    loadLibrary();
    loadPlaylists();
    loadRecommendations();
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
    }
  }, [authToken, currentUserId, loadLibrary, loadPlaylists]);

  // Home-gated automatic drift checks: on Home mount/return, visibility regain, or reconnect when stale
  useEffect(() => {
    if (!authToken || !currentUserId || activeView !== 'home') {
      if (driftDebounceRef.current) {
        window.clearTimeout(driftDebounceRef.current);
        driftDebounceRef.current = 0;
      }
      return undefined;
    }
    scheduleHomeDriftCheck(false);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') scheduleHomeDriftCheck(false);
    };
    const onOnline = () => {
      if (document.visibilityState === 'visible') scheduleHomeDriftCheck(false);
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
      if (driftDebounceRef.current) {
        window.clearTimeout(driftDebounceRef.current);
        driftDebounceRef.current = 0;
      }
    };
  }, [authToken, currentUserId, activeView, scheduleHomeDriftCheck]);

  // Auto-open drift modal ONLY on Home when visible, unsuppressed drift exists, and NO other modal/theater is open
  const unsuppressedDriftLinks = useMemo(
    () => (driftState.links || []).filter((link) => link.status === 'drift' && !link.suppressed),
    [driftState.links]
  );

  useEffect(() => {
    if (!authToken || !currentUserId || activeView !== 'home' || !driftState.checked) return;
    if (document.visibilityState !== 'visible') return;
    if (unsuppressedDriftLinks.length === 0) return;
    if (anyOtherModalOpen || stageExpanded) return;
    const autoKey = `${currentUserId}:${accountEpochRef.current}:${unsuppressedDriftLinks.map((l) => `${l.link_id}:${l.revision || ''}`).join(',')}`;
    if (driftAutoOpenedKeyRef.current === autoKey) return;
    driftAutoOpenedKeyRef.current = autoKey;
    setDriftOpen(true);
  }, [authToken, currentUserId, activeView, driftState.checked, unsuppressedDriftLinks, anyOtherModalOpen, stageExpanded]);

  const flushOccurrenceSync = useCallback(({
    force = false,
    keepalive = false,
    snapshotOverride = null,
    occOverride = null,
    trackOverride = null,
    streamOverride = null,
  } = {}) => {
    const token = authTokenRef.current;
    const userId = currentUserIdRef.current;
    const occ = occOverride || occurrenceRef.current;
    if (!token || !userId) return;
    const occId = snapshotOverride?.occurrence_id || occ?.occurrenceId;
    if (!occId) return;
    if (occ?.accountScope && occ.accountScope !== String(userId)) return;

    const track = trackOverride || activeTrackRef.current;
    const streamObj = streamOverride || streamRef.current;
    let payload = snapshotOverride;

    if (!payload) {
      if (!occ || !shouldSyncOccurrenceDuration(occ, { force, minDeltaSeconds: HISTORY_CHECKPOINT_DELTA_SECONDS })) {
        return;
      }
      const alreadyAccepted = Boolean(occ.acceptedIdentity);
      payload = buildOccurrenceUpdatePayload(occ, track, streamObj, { updateOnly: alreadyAccepted });
    }
    if (!payload?.occurrence_id || !payload?.source_used) return;

    const sentDuration = Math.max(1, Math.round(Number(payload.duration_listened_seconds) || 0));
    if (occ && occ.ackedDurationSeconds >= sentDuration && occ.acceptedIdentity && !force) {
      return;
    }

    const syncState = historySyncRef.current;
    if (keepalive) {
      // Persist compact retry entry so next authenticated load for same account recovers if keepalive is dropped
      enqueuePendingHistory(userId, payload);
      recordListeningHistory(payload, token, { keepalive: true })
        .then((res) => {
          const acked = Math.max(sentDuration, Math.round(Number(res?.duration_listened_seconds) || 0));
          const latestPending = readPendingHistoryQueue(userId).find((item) => item.occurrence_id === occId);
          if (!latestPending || acked >= latestPending.duration_listened_seconds) {
            removePendingHistory(userId, occId);
          }
        })
        .catch((err) => {
          if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
            removePendingHistory(userId, occId);
          }
        });
      return;
    }

    if (syncState.inFlightByOccId.get(occId)) {
      const existing = syncState.pendingByOccId.get(occId);
      const nextDuration = Math.max(existing?.duration_listened_seconds || 0, sentDuration);
      syncState.pendingByOccId.set(occId, {
        ...(existing || payload),
        ...payload,
        master_track_id: (existing?.master_track_id ?? payload.master_track_id),
        source_used: existing?.source_used || payload.source_used,
        external_id: existing?.external_id || payload.external_id,
        duration_listened_seconds: nextDuration,
        update_only: Boolean(occ?.acceptedIdentity || existing?.update_only || payload.update_only),
      });
      return;
    }

    const capturedEpoch = accountEpochRef.current;
    const capturedUserId = userId;
    const capturedTrack = track;
    syncState.inFlightByOccId.set(occId, true);
    if (occ && occurrenceRef.current?.occurrenceId === occId) {
      occ.submitting = true;
    }

    recordListeningHistory(payload, token)
      .then((res) => {
        if (capturedEpoch !== accountEpochRef.current || currentUserIdRef.current !== capturedUserId) return;
        captureMilestonesSafe(res);
        const acked = Math.max(sentDuration, Math.round(Number(res?.duration_listened_seconds) || 0));
        const liveOcc = occurrenceRef.current?.occurrenceId === occId ? occurrenceRef.current : null;
        if (liveOcc) {
          liveOcc.ackedDurationSeconds = Math.max(Number(liveOcc.ackedDurationSeconds) || 0, acked);
          liveOcc.lastSyncedAt = Date.now();
          liveOcc.submitted = true;
          liveOcc.submitting = false;
          if (!liveOcc.acceptedIdentity) {
            liveOcc.acceptedIdentity = {
              masterTrackId: payload.master_track_id != null && Number.isInteger(Number(payload.master_track_id))
                ? Number(payload.master_track_id)
                : null,
              sourceUsed: String(payload.source_used || ''),
              externalId: payload.external_id ? String(payload.external_id) : '',
            };
          }
        }
        const storedPending = readPendingHistoryQueue(capturedUserId).find((item) => item.occurrence_id === occId);
        if (!storedPending || acked >= storedPending.duration_listened_seconds) {
          removePendingHistory(capturedUserId, occId);
        }
        // Queue priority local-only refresh after valid listen ACK (never invalidates upstream reported_counts!)
        if (capturedTrack) {
          if (statsPollerRef.current) {
            statsPollerRef.current.queuePriorityLocalRefresh([capturedTrack]);
          } else {
            runStatsBatch([capturedTrack], { includeReported: false });
          }
        }

        syncState.inFlightByOccId.delete(occId);
        const stashed = syncState.pendingByOccId.get(occId);
        syncState.pendingByOccId.delete(occId);
        const liveRounded = liveOcc ? Math.round(Number(liveOcc.measuredSeconds) || 0) : 0;
        if (liveOcc && liveRounded > liveOcc.ackedDurationSeconds) {
          const followUp = buildOccurrenceUpdatePayload(liveOcc, activeTrackRef.current, streamRef.current, {
            updateOnly: true,
          });
          if (followUp) {
            flushOccurrenceSyncRef.current?.({ snapshotOverride: followUp, occOverride: liveOcc });
          }
        } else if (stashed && stashed.duration_listened_seconds > acked) {
          flushOccurrenceSyncRef.current?.({
            snapshotOverride: { ...stashed, update_only: true },
            occOverride: liveOcc,
          });
        }
      })
      .catch((err) => {
        syncState.inFlightByOccId.delete(occId);
        if (capturedEpoch !== accountEpochRef.current || currentUserIdRef.current !== capturedUserId) return;
        const liveOcc = occurrenceRef.current?.occurrenceId === occId ? occurrenceRef.current : null;
        if (liveOcc) liveOcc.submitting = false;

        if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
          syncState.pendingByOccId.delete(occId);
          removePendingHistory(capturedUserId, occId);
          return;
        }
        const stashed = syncState.pendingByOccId.get(occId);
        syncState.pendingByOccId.delete(occId);
        const retryPayload = stashed && stashed.duration_listened_seconds > sentDuration ? stashed : payload;
        enqueuePendingHistory(capturedUserId, retryPayload);
      });
  }, [runStatsBatch]);

  flushOccurrenceSyncRef.current = flushOccurrenceSync;

  const drainPendingHistoryQueue = useCallback(async () => {
    const token = authTokenRef.current;
    const userId = currentUserIdRef.current;
    if (!token || !userId) return;
    const syncState = historySyncRef.current;
    if (syncState.retryInFlight) return;
    const entries = readPendingHistoryQueue(userId);
    if (entries.length === 0) return;

    const capturedEpoch = accountEpochRef.current;
    syncState.retryInFlight = true;
    try {
      for (const entry of entries) {
        if (capturedEpoch !== accountEpochRef.current || currentUserIdRef.current !== userId || !authTokenRef.current) {
          break;
        }
        if (syncState.inFlightByOccId.get(entry.occurrence_id)) continue;
        try {
          const res = await recordListeningHistory(buildPendingHistoryRequestBody(entry), authTokenRef.current);
          if (capturedEpoch !== accountEpochRef.current) break;
          captureMilestonesSafe(res);
          const acked = Math.max(entry.duration_listened_seconds, Math.round(Number(res?.duration_listened_seconds) || 0));
          if (acked >= entry.duration_listened_seconds) {
            removePendingHistory(userId, entry.occurrence_id);
          }
          if (occurrenceRef.current?.occurrenceId === entry.occurrence_id) {
            occurrenceRef.current.ackedDurationSeconds = Math.max(
              Number(occurrenceRef.current.ackedDurationSeconds) || 0,
              acked
            );
            occurrenceRef.current.submitted = true;
            if (!occurrenceRef.current.acceptedIdentity) {
              occurrenceRef.current.acceptedIdentity = {
                masterTrackId: entry.master_track_id ?? null,
                sourceUsed: entry.source_used,
                externalId: entry.external_id || '',
              };
            }
          }
        } catch (err) {
          if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
            removePendingHistory(userId, entry.occurrence_id);
          }
          // Stop on transient network/5xx/429 so we retry on next focus/online
          if (!err?.status || err.status >= 500 || err.status === 429) break;
        }
      }
    } finally {
      syncState.retryInFlight = false;
    }
  }, []);

  const flushOutgoingOccurrence = useCallback(() => {
    const occ = occurrenceRef.current;
    const token = authTokenRef.current;
    const userId = currentUserIdRef.current;
    if (!occ || !token || !userId) return;
    if (!shouldSyncOccurrenceDuration(occ, { force: true })) return;
    const snapshot = buildOccurrenceUpdatePayload(occ, activeTrackRef.current, streamRef.current, {
      updateOnly: Boolean(occ.acceptedIdentity),
    });
    if (snapshot) {
      flushOccurrenceSync({ snapshotOverride: snapshot, occOverride: { ...occ } });
    }
  }, [flushOccurrenceSync]);

  // Drain pending per-account history retry queue on authenticated load, focus, visibility, and reconnect
  useEffect(() => {
    if (!authToken || !currentUserId) return undefined;
    drainPendingHistoryQueue();
    const onRetryTrigger = () => {
      if (document.visibilityState === 'visible') drainPendingHistoryQueue();
    };
    window.addEventListener('focus', onRetryTrigger);
    window.addEventListener('online', onRetryTrigger);
    document.addEventListener('visibilitychange', onRetryTrigger);
    return () => {
      window.removeEventListener('focus', onRetryTrigger);
      window.removeEventListener('online', onRetryTrigger);
      document.removeEventListener('visibilitychange', onRetryTrigger);
    };
  }, [authToken, currentUserId, drainPendingHistoryQueue]);

  // Stable lifecycle listeners: flush dirty owner on hidden/blur; reconcile newer remote on focus/visible/pageshow; yield on pagehide
  useEffect(() => {
    function handleFlush() {
      if (hydratedAccountRef.current !== (currentUserIdRef.current ?? 'guest')) return;
      flushOccurrenceSync({ force: true });
      persistCurrentSession({ force: false });
    }
    function handleReconcile() {
      if (hydratedAccountRef.current !== (currentUserIdRef.current ?? 'guest')) return;
      ownershipRef.current?.reconcileFromStorage();
    }
    function handleVisibility() {
      if (document.visibilityState === 'hidden') handleFlush();
      else if (document.visibilityState === 'visible') handleReconcile();
    }
    function handlePageHide() {
      if (hydratedAccountRef.current !== (currentUserIdRef.current ?? 'guest')) return;
      sendEvidenceStopRef.current?.(occurrenceRef.current, 'switch', { measuredDeltaMs: 0, keepalive: true });
      flushOccurrenceSync({ force: true, keepalive: true });
      // Persist audioActive: false / isPlaying: false, stop playback synchronously, then yield & release lock
      isPlayingRef.current = false;
      persistCurrentSession({
        force: true,
        audioActive: false,
        payloadOverride: {
          ...buildSessionPayload(),
          audioActive: false,
          isPlaying: false,
        },
      });
      playerRef.current?.stopPlaybackNow?.();
      ownershipRef.current?.yieldOwnership();
    }
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('blur', handleFlush);
    window.addEventListener('focus', handleReconcile);
    window.addEventListener('pageshow', handleReconcile);
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('blur', handleFlush);
      window.removeEventListener('focus', handleReconcile);
      window.removeEventListener('pageshow', handleReconcile);
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [persistCurrentSession, flushOccurrenceSync, buildSessionPayload]);

  // Save session whenever durable playback preferences or queue change (owner only)
  useEffect(() => {
    const scope = currentUserId ?? 'guest';
    if (hydratedAccountRef.current !== scope) return;
    persistCurrentSession({ force: false });
  }, [currentUserId, queueState, activeTrack, preferredPlatform, repeatMode, shuffle, preferredVolume, muted, lastNonZeroVolume, persistCurrentSession]);

  const handlePlaybackProgress = useCallback((info = {}) => {
    const {
      positionSeconds: nextPos,
      durationSeconds: nextDur,
      sourceGeneration: eventGen,
      isPreview = false,
      seekAck = false,
      ended = false,
    } = info;
    if (!streamRef.current || eventGen !== playSessionRef.current.sessionId) return;

    const currentFence = createAdapterFence({
      playbackIdentity: playbackIdentityRef.current,
      sourceGeneration: playSessionRef.current.sessionId,
      ownerEpoch: ownershipRef.current?.getCursor?.()?.ownerEpoch || 0,
    });
    const isOwner = Boolean(ownershipRef.current?.isAudioOwner?.());
    const sampleCheck = shouldAcceptProgressSample(playbackMachineRef.current, info, {
      currentFence,
      isAudioOwner: isOwner,
    });
    if (!sampleCheck.accepted) {
      if (sampleCheck.kind !== 'rejected_fence' && occurrenceRef.current) {
        occurrenceRef.current.lastPositionSeconds = null;
      }
      return;
    }

    dispatchPlaybackMachine({
      type: 'PROGRESS_SAMPLE',
      sample: info,
      currentFence,
      isAudioOwner: isOwner,
    });

    if (sampleCheck.updateDisplayClock) {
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
    }

    // Acknowledged seek updates display clock ONLY, never listen evidence!
    if (seekAck || ended || !sampleCheck.advanceEvidence) {
      if (seekAck && occurrenceRef.current) occurrenceRef.current.lastPositionSeconds = null;
      return;
    }

    const occ = occurrenceRef.current;
    if (occ) {
      const adapterPlaying = info.adapterPlaying === true;
      const res = advanceOccurrenceProgress(occ, {
        positionSeconds: nextPos,
        durationSeconds: nextDur,
        isPlaying: typeof info.adapterPlaying === 'boolean' ? info.adapterPlaying : false,
        isPreview,
      });
      occurrenceRef.current = res.state;

      if (
        authTokenRef.current
        && ownershipRef.current?.isAudioOwner?.()
        && adapterPlaying
        && !isPreview
        && !res.state.isPreview
      ) {
        if (res.delta > 0) {
          res.state.pendingEvidenceDeltaMs = (Number(res.state.pendingEvidenceDeltaMs) || 0) + Math.round(res.delta * 1000);
        }
        const currentStreamPlatform = streamRef.current?.platform || '';
        const providerChanged = Boolean(
          res.state.evidenceSourceUsed &&
          currentStreamPlatform &&
          res.state.evidenceSourceUsed !== currentStreamPlatform
        );
        if (
          !res.state.evidenceLeaseToken ||
          res.state.evidenceLeaseStatus === 'paused' ||
          res.state.evidenceLeaseStatus === 'idle' ||
          providerChanged
        ) {
          sendEvidenceStart(res.state, info);
        } else if (
          res.state.evidenceLeaseStatus === 'active' &&
          res.state.pendingEvidenceDeltaMs >= EVIDENCE_CHECKPOINT_DELTA_MS &&
          !res.state.evidenceCheckpointInFlight
        ) {
          sendEvidenceCheckpoint(res.state, info);
        }
      }

      if (
        authTokenRef.current
        && !res.state.isPreview
        && shouldSyncOccurrenceDuration(res.state, { force: false, minDeltaSeconds: HISTORY_CHECKPOINT_DELTA_SECONDS })
      ) {
        flushOccurrenceSync({ force: false });
      }
    }

    if (Date.now() - lastSessionWriteAtRef.current >= 5000 && ownershipRef.current?.isOwner()) {
      persistCurrentSession({ force: false });
    }
  }, [persistCurrentSession, flushOccurrenceSync, sendEvidenceStart, sendEvidenceCheckpoint, dispatchPlaybackMachine]);

  const handleSeekApplied = useCallback((eventGen) => {
    if (eventGen != null && eventGen !== playSessionRef.current.sessionId) return;
    pendingRestoreSeekRef.current = null;
    setPendingSeekSeconds(null);
  }, []);

  const handleSeekCapabilityChange = useCallback((cap) => {
    if (!cap || typeof cap !== 'object') return;
    setSeekCapability(cap);
  }, []);

  const handleSeek = useCallback((targetSeconds) => {
    if (!ownershipRef.current?.isAudioOwner?.()) return false;
    const currentFence = createAdapterFence({
      playbackIdentity: playbackIdentityRef.current,
      sourceGeneration: playSessionRef.current.sessionId,
      ownerEpoch: ownershipRef.current?.getCursor?.()?.ownerEpoch || 0,
    });
    const cap = seekCapability;
    if (!cap?.canSeek || cap.isPreview) return false;
    if (cap.fence && !isFenceValid(currentFence, cap.fence, true)) return false;
    const dur = Number(durationSecondsRef.current) || Number(cap.durationSeconds) || 0;
    if (!Number.isFinite(dur) || dur <= 0) return false;
    const target = Number(targetSeconds);
    if (!Number.isFinite(target)) return false;
    const clamped = Math.min(Math.max(target, 0), dur);
    // Delegate directly to fenced adapter; confirmed position moves ONLY on adapter seekAck sample!
    return Boolean(playerRef.current?.seekTo?.(clamped, currentFence));
  }, [seekCapability]);

  const closeMobileMenu = useCallback(() => {
    setMobileMenuOpen(false);
    mobileMoreBtnRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!mobileMenuOpen) return undefined;
    const overlayId = 'mobile-more-sheet';
    const unregister = registerOverlay(overlayId);
    const releaseScrollLock = acquireBodyScrollLock(document);
    const rafId = window.requestAnimationFrame(() => {
      mobileSheetRef.current?.querySelector('button:not([disabled])')?.focus();
    });
    function handleKey(event) {
      if (!isTopOverlay(overlayId)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMobileMenu();
      } else if (event.key === 'Tab') {
        const sheet = mobileSheetRef.current;
        if (!sheet) return;
        const buttons = [...sheet.querySelectorAll('button:not([disabled])')];
        const active = document.activeElement;
        const boundary = event.shiftKey ? buttons[0] : buttons.at(-1);
        if (active === boundary || !sheet.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? buttons.at(-1) : buttons[0])?.focus();
        }
      }
    }
    document.addEventListener('keydown', handleKey, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      document.removeEventListener('keydown', handleKey, true);
      releaseScrollLock();
      unregister();
    };
  }, [mobileMenuOpen, closeMobileMenu]);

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
        if (tabletDrawerOpen) handleCloseDrawer();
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
    // Flush any unsynced qualified cumulative duration for the outgoing account before clearing occurrenceRef
    if (prevAccountIdRef.current && authTokenRef.current) {
      flushOutgoingOccurrence();
    }
    // Save outgoing account's playback session only if this tab owns it
    if (hydratedAccountRef.current !== null && hydratedAccountRef.current === (prevAccountIdRef.current ?? 'guest')) {
      persistCurrentSession({ force: true });
    }
    abortAllInFlight();
    accountEpochRef.current += 1;
    seenMilestones.current.clear();
    setMilestoneToasts([]);
    setHistoryOpen(false);
    setSyncOpen(false);
    setSyncInitialPlatform('');
    setUploadOpen(false);
    setBlendOpen(false);
    setMatchReviewOpen(false);
    setArtistResolution({ status: '', reason: '' });
    setAutoplayBlocked(false);
    handledEndKeysRef.current.clear();
    historySyncRef.current.inFlightByOccId.clear();
    historySyncRef.current.pendingByOccId.clear();
    historySyncRef.current.retryInFlight = false;
    playlistDetailSeqRef.current += 1;
    playlistMutationEpochRef.current += 1;
    driftLastSuccessAtRef.current = 0;
    driftAutoOpenedKeyRef.current = '';
    statsReportedFetchedAtRef.current.clear();
    statsViewTracksRef.current = [];
    statsPollerRef.current?.clear();
    queueSuggestionsRef.current = [];
    backgroundQueueSuggestionsRef.current = [];
    dispatchPlaybackMachine({ type: 'RESET_FOR_TRACK', requestedPlaying: false, platform: '', fence: {} });
    hydratedAccountRef.current = null;
    prevAccountIdRef.current = nextUserId;

    setTracks([]);
    setPlaylists([]);
    setRecommendations(null);
    setRecommendationsError('');
    setRecommendationsRefreshNotice(null);
    setRecommendationsLoading(false);
    recommendationsInFlightRef.current = false;
    recommendationsRotationRef.current = 0;
    recommendationsPageRef.current = 0;
    homeRecentRingRef.current?.clearViewer(prevAccountIdRef.current ?? 'guest');
    setDismissedAutoQueueKeys(new Set());
    setPlaylistDetail(null);
    setPlaylistDetailError('');
    setPlaylistActionError('');
    setRemovingTrackIds(new Set());
    setLastConfirmedTrackRemoval(null);
    setCreatePlaylistOpen(false);
    setLibraryScope('saved');
    setTrackSources([]);
    sourceDiscoveryCacheRef.current.clear();
    sourceDiscoveryAbortRef.current?.abort();
    sourceDiscoveryAbortRef.current = null;
    sourceDiscoveryFenceRef.current = { viewer: '', key: '', seq: 0 };
    setSourceDiscovery({
      status: 'idle',
      sources: [],
      providers: {},
      defaultPlatform: '',
      error: '',
    });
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
      channel_results: [],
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
    const emptyQueue = { queue: [], baseQueue: null, currentUid: null, queueIndex: -1 };
    queueStateRef.current = emptyQueue;
    setQueueState(emptyQueue);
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
        ...(occurrenceRef.current?.occurrenceId ? { occurrence_id: occurrenceRef.current.occurrenceId } : {}),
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
        if (occurrenceRef.current) {
          occurrenceRef.current = {
            ...occurrenceRef.current,
            sourceFallback: true,
            lastPositionSeconds: null,
            ...(resolved.source_intent_token ? { evidenceSourceIntentToken: resolved.source_intent_token } : {}),
          };
        }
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
        fromPlatform = '',
      } = options;

      // Cancel any in-flight stream or fallback requests from the previous selection.
      playSessionRef.current.fallbackAbortController?.abort();
      playSessionRef.current.streamAbortController?.abort();
      const streamController = new AbortController();
      const sessionId = playSessionRef.current.sessionId + 1;
      const platformToUse =
        platformOverride !== undefined ? platformOverride : preferredPlatformRef.current;
      const isStrictManual = Boolean(platformToUse);
      const previousLivePlatform = fromPlatform || (
        getTrackKey(track) === getTrackKey(activeTrackRef.current) ? streamRef.current?.platform || '' : ''
      ) || track.provider || '';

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
      dispatchPlaybackMachine({
        type: 'RESET_FOR_TRACK',
        requestedPlaying: autoplay,
        preservePosition,
        platform: platformToUse || track.provider || '',
        fence: createAdapterFence({
          playbackIdentity: `${track._kind === 'live' ? track.external_id : track.master_track_id || track.title || ''}|${platformToUse || ''}|`,
          sourceGeneration: sessionId,
          ownerEpoch: ownershipRef.current?.getCursor?.()?.ownerEpoch || 0,
        }),
      });

      // Separate occurrenceId (same across pause/fallback/switch/hydrate) from sourceGeneration (new on every attempt)
      if (!keepOccurrence && !restoreSessionData && occurrenceRef.current) {
        sendEvidenceStopRef.current?.(occurrenceRef.current, 'switch', { measuredDeltaMs: 0 });
        // Flush outgoing occurrence snapshot BEFORE resetting occurrenceRef
        flushOutgoingOccurrence();
      }
      if (restoreSessionData) {
        occurrenceRef.current = createOccurrenceState({
          occurrenceId: restoreSessionData.occurrenceId || generateOccurrenceId(),
          measuredSeconds: restoreSessionData.measuredSeconds || 0,
          userId: currentUserIdRef.current,
          accountScope: currentUserIdRef.current ?? '',
          track,
        });
      } else if (!keepOccurrence || !occurrenceRef.current) {
        occurrenceRef.current = createOccurrenceState({
          occurrenceId: generateOccurrenceId(),
          measuredSeconds: 0,
          userId: currentUserIdRef.current,
          accountScope: currentUserIdRef.current ?? '',
          track,
        });
      } else {
        // Preserve occurrenceId, ackedDurationSeconds, and immutable acceptedIdentity when switching source on same track
        occurrenceRef.current = {
          ...occurrenceRef.current,
          lastPositionSeconds: null,
          sourceUsed: occurrenceRef.current.acceptedIdentity
            ? occurrenceRef.current.sourceUsed
            : (platformToUse || occurrenceRef.current.sourceUsed),
        };
      }
      // Fence and clear the old adapter before mounting a stream for this generation.
      streamRef.current = null;
      setStream(null);
      setAutoplayBlocked(false);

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

        // Strict manual selection: when switching platforms on a live track, prefer server-signed resolveStrictPlayback
        const switchingLivePlatform = Boolean(isStrictManual && previousLivePlatform && platformToUse !== previousLivePlatform);
        const matchedSource = isStrictManual
          ? availableLiveSources.find(
              (s) => s.platform === platformToUse && s.is_available && s.embed_url
            )
          : null;

        if (switchingLivePlatform) {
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
              ...(occurrenceRef.current?.occurrenceId ? { occurrence_id: occurrenceRef.current.occurrenceId } : {}),
              ...(previousLivePlatform ? { from_platform: previousLivePlatform } : {}),
            };
            const resolved = await resolveStrictPlayback(payload, currentToken, streamController.signal);
            if (streamController.signal.aborted || playSessionRef.current.sessionId !== sessionId) return;
            const isLocal = resolved?.platform === 'Local_Upload';
            if (!resolved || (!isLocal && (!resolved.embed_url || resolved.embed_valid === false))) {
              throw new Error(`Requested source (${platformToUse}) is unavailable for this track.`);
            }
            if (resolved.source_intent_token && occurrenceRef.current) {
              occurrenceRef.current = {
                ...occurrenceRef.current,
                evidenceSourceIntentToken: resolved.source_intent_token,
              };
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
            if (matchedSource) {
              // Fall back to known valid embedded source without signed intent token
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

        if (isStrictManual && matchedSource) {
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
          {
            strict: isStrictManual,
            token: currentToken,
            ...(occurrenceRef.current?.occurrenceId ? { occurrenceId: occurrenceRef.current.occurrenceId } : {}),
            ...(fromPlatform ? { fromPlatform } : {}),
          }
        );
        if (streamController.signal.aborted || playSessionRef.current.sessionId !== sessionId) return;

        if (resolved?.source_intent_token && occurrenceRef.current) {
          occurrenceRef.current = {
            ...occurrenceRef.current,
            evidenceSourceIntentToken: resolved.source_intent_token,
          };
        }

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
    [triggerPlaybackFallback, fetchStatsForTracks, flushOutgoingOccurrence]
  );

  // Keep occurrence sourceUsed in sync with resolved stream (never mutating immutable acceptedIdentity)
  const syncOccurrenceSource = useCallback((resolved) => {
    if (!occurrenceRef.current || !resolved?.platform) return;
    if (occurrenceRef.current.acceptedIdentity) return;
    if (!occurrenceRef.current.sourceUsed || occurrenceRef.current.sourceUsed !== resolved.platform) {
      occurrenceRef.current = {
        ...occurrenceRef.current,
        sourceUsed: resolved.platform,
        externalId: resolved.external_track_id || occurrenceRef.current.externalId,
      };
    }
  }, []);

  useEffect(() => {
    if (stream) syncOccurrenceSource(stream);
  }, [stream, syncOccurrenceSource]);

  // Independent source discovery fenced by viewer + normalized track identity (decoupled from playSessionRef.current.sessionId)
  const activeTrackDiscoveryKey = useMemo(
    () => buildSourceDiscoveryKey(activeTrack),
    [activeTrack]
  );

  useEffect(() => {
    const track = activeTrackRef.current;
    const viewerKey = currentUserId != null && String(currentUserId).trim() !== ''
      ? String(currentUserId).trim()
      : 'guest';

    if (!track || !activeTrackDiscoveryKey) {
      sourceDiscoveryAbortRef.current?.abort();
      sourceDiscoveryAbortRef.current = null;
      sourceDiscoveryFenceRef.current = { viewer: viewerKey, key: '', seq: sourceDiscoveryFenceRef.current.seq + 1 };
      setSourceDiscovery({ status: 'idle', sources: [], providers: {}, defaultPlatform: '', error: '' });
      return undefined;
    }

    const cached = sourceDiscoveryCacheRef.current.get(viewerKey, activeTrackDiscoveryKey);
    if (cached) {
      sourceDiscoveryAbortRef.current?.abort();
      sourceDiscoveryAbortRef.current = null;
      const nextSources = Array.isArray(cached.sources) ? cached.sources : [];
      setSourceDiscovery({
        status: 'ready',
        sources: nextSources,
        providers: cached.providers && typeof cached.providers === 'object' ? cached.providers : {},
        defaultPlatform: cached.default_platform || '',
        error: '',
      });
      if (nextSources.length > 0) setTrackSources(nextSources);
      return undefined;
    }

    const payload = buildSourceDiscoveryPayload(track);
    if (!payload) {
      setSourceDiscovery({ status: 'idle', sources: [], providers: {}, defaultPlatform: '', error: '' });
      return undefined;
    }

    sourceDiscoveryAbortRef.current?.abort();
    const controller = new AbortController();
    sourceDiscoveryAbortRef.current = controller;
    const seq = sourceDiscoveryFenceRef.current.seq + 1;
    const capturedEpoch = accountEpochRef.current;
    sourceDiscoveryFenceRef.current = { viewer: viewerKey, key: activeTrackDiscoveryKey, seq };

    setSourceDiscovery((prev) => ({
      status: 'loading',
      sources: [],
      providers: {},
      defaultPlatform: prev.defaultPlatform && sourceDiscoveryFenceRef.current.key === activeTrackDiscoveryKey ? prev.defaultPlatform : '',
      error: '',
    }));

    discoverPlaybackSources(payload, authToken, controller.signal)
      .then((data) => {
        if (
          controller.signal.aborted ||
          capturedEpoch !== accountEpochRef.current ||
          sourceDiscoveryFenceRef.current.seq !== seq ||
          sourceDiscoveryFenceRef.current.viewer !== viewerKey ||
          sourceDiscoveryFenceRef.current.key !== activeTrackDiscoveryKey
        ) {
          return;
        }
        sourceDiscoveryCacheRef.current.set(viewerKey, activeTrackDiscoveryKey, data);
        const discoveredSources = Array.isArray(data?.sources) ? data.sources : [];
        setSourceDiscovery({
          status: 'ready',
          sources: discoveredSources,
          providers: data?.providers && typeof data.providers === 'object' ? data.providers : {},
          defaultPlatform: data?.default_platform || '',
          error: '',
        });
        if (discoveredSources.length > 0) {
          setTrackSources(discoveredSources);
        }
      })
      .catch((err) => {
        if (
          err?.name === 'AbortError' ||
          controller.signal.aborted ||
          capturedEpoch !== accountEpochRef.current ||
          sourceDiscoveryFenceRef.current.seq !== seq ||
          sourceDiscoveryFenceRef.current.viewer !== viewerKey ||
          sourceDiscoveryFenceRef.current.key !== activeTrackDiscoveryKey
        ) {
          return;
        }
        // Never cache error responses
        setSourceDiscovery({
          status: 'error',
          sources: [],
          providers: {},
          defaultPlatform: '',
          error: err?.message || 'Could not check available sources.',
        });
      });

    return () => {
      controller.abort();
    };
  }, [activeTrackDiscoveryKey, currentUserId, authToken]);

  // Derived auto-queue strictly separate from manual queue; filters dismissed keys and manual queue items
  const visibleAutoQueue = useMemo(() => {
    const raw = Array.isArray(recommendations?.autoQueue) ? recommendations.autoQueue : [];
    const manualKeys = new Set(queueState.queue.map((e) => getTrackKey(e.track)));
    const activeKey = activeTrack ? getTrackKey(activeTrack) : '';
    return raw.filter((item) => {
      const t = item?.track;
      if (!t) return false;
      const key = getTrackKey(t);
      if (!key) return false;
      if (dismissedAutoQueueKeys.has(key)) return false;
      if (manualKeys.has(key) || (activeKey && key === activeKey)) return false;
      return true;
    });
  }, [recommendations?.autoQueue, queueState.queue, activeTrack, dismissedAutoQueueKeys]);
  const visibleAutoQueueRef = useRef(visibleAutoQueue);
  visibleAutoQueueRef.current = visibleAutoQueue;

  const commitQueueMutationLocally = useCallback((nextQueueState, { persistNow = true } = {}) => {
    const normalized = normalizeQueueSnapshot(nextQueueState);
    const prev = queueStateRef.current;
    baseQueueRef.current = normalized.baseQueue;
    queueStateRef.current = normalized;
    setQueueState(normalized);
    queueRevisionRef.current += 1;
    setQueueRevision(queueRevisionRef.current);
    if (persistNow && ownershipRef.current?.isOwner()) {
      const ok = persistCurrentSession({
        force: true,
        payloadOverride: {
          ...buildSessionPayload(),
          queue: normalized.queue,
          ...(normalized.baseQueue && normalized.baseQueue.length > 0 ? { baseQueue: normalized.baseQueue } : {}),
          currentUid: normalized.currentUid,
        },
      });
      if (!ok) {
        // Roll back to canonical before-state when persistence fails
        baseQueueRef.current = prev.baseQueue;
        queueStateRef.current = prev;
        setQueueState(prev);
        const msg = 'Could not save queue change. Restored previous queue order.';
        showNotice(msg);
        announceQueueStatus(msg);
        return { ok: false, reason: msg };
      }
      return {
        ok: true,
        snapshot: {
          ...buildSessionPayload(),
          queue: normalized.queue,
          ...(normalized.baseQueue && normalized.baseQueue.length > 0 ? { baseQueue: normalized.baseQueue } : {}),
          currentUid: normalized.currentUid,
          ...ownershipRef.current.getCursor(),
        },
      };
    }
    return { ok: true, snapshot: null };
  }, [buildSessionPayload, persistCurrentSession, showNotice, announceQueueStatus]);

  const applyQueueMutationDescriptor = useCallback((state, mutation) => {
    if (!mutation || typeof mutation !== 'object') return null;
    const existing = state.queue.map((entry) => entry.track);
    if (mutation.suggestion && mutation.track
      && filterUniqueSuggestions([mutation.track], existing).length === 0) return null;
    switch (mutation.type) {
      case 'enqueue_next':
        return mutation.track ? applyEnqueueNext(state, mutation.track) : null;
      case 'enqueue_last':
        return mutation.track ? applyEnqueueLast(state, mutation.track) : null;
      case 'remove':
        return mutation.uid ? applyRemoveQueueEntry(state, mutation.uid) : null;
      case 'clear_upcoming':
        return applyClearUpcoming(state);
      case 'replace_upcoming': {
        const tracks = filterUniqueSuggestions(mutation.tracks, existing);
        return tracks.length ? applyReplaceUpcoming(state, tracks) : null;
      }
      case 'swap_upcoming': {
        const next = applySwapUpcomingEntry(state, mutation.uid, mutation.track);
        return next.swapped ? next : null;
      }
      case 'reorder': {
        const res = applyReorderQueue(state, mutation.fromIndex, mutation.toIndex);
        return res.moved ? res : null;
      }
      default:
        return null;
    }
  }, []);

  const executeQueueEdit = useCallback(async (mutation, nextState, description = 'Queue updated.') => {
    const coordinator = ownershipRef.current;
    const prev = queueStateRef.current;
    if (!nextState) return false;

    // 1. This tab owns playback/write session: commit atomically & persist
    if (coordinator?.isOwner()) {
      const res = commitQueueMutationLocally(nextState, { persistNow: true });
      return res.ok;
    }

    // 2. Another tab actively owns audio: request mutation over BroadcastChannel with ACK timeout
    if (coordinator?.hasActiveRemoteAudioOwner()) {
      const normalized = normalizeQueueSnapshot(nextState);
      baseQueueRef.current = normalized.baseQueue;
      queueStateRef.current = normalized;
      setQueueState(normalized);
      const ack = await coordinator.requestQueueMutation(mutation);
      if (ack?.ok) {
        if (ack.snapshot) applyRemoteSnapshot(ack.snapshot);
        return true;
      }
      // Roll back to canonical before-state (or newer snapshot if returned)
      if (ack?.snapshot) {
        applyRemoteSnapshot(ack.snapshot);
      } else {
        baseQueueRef.current = prev.baseQueue;
        queueStateRef.current = prev;
        setQueueState(prev);
      }
      const errMsg = ack?.reason || `${description} could not be synced to the active player tab. Reverted.`;
      showNotice(errMsg);
      announceQueueStatus(errMsg);
      return false;
    }

    // 3. Idle (no active audio owner): obtain mutation-only ownership without claiming audio lock
    if (coordinator) {
      const claimRes = coordinator.claimMutationOwnership();
      if (!claimRes?.ok) {
        const ack = await coordinator.requestQueueMutation(mutation);
        if (ack?.ok) {
          if (ack.snapshot) applyRemoteSnapshot(ack.snapshot);
          return true;
        }
        if (ack?.snapshot) {
          applyRemoteSnapshot(ack.snapshot);
        } else {
          baseQueueRef.current = prev.baseQueue;
          queueStateRef.current = prev;
          setQueueState(prev);
        }
        const errMsg = ack?.reason || `${description} was blocked because another tab owns playback.`;
        showNotice(errMsg);
        announceQueueStatus(errMsg);
        return false;
      }
      const res = commitQueueMutationLocally(nextState, { persistNow: true });
      return res.ok;
    }

    baseQueueRef.current = nextState.baseQueue || null;
    queueStateRef.current = nextState;
    setQueueState(nextState);
    return true;
  }, [commitQueueMutationLocally, applyRemoteSnapshot, showNotice, announceQueueStatus]);

  const acquirePlaybackOwnership = useCallback(async () => {
    const reqSeq = ++takeoverReqSeqRef.current;
    const coordinator = ownershipRef.current;
    if (!coordinator) return true;
    const res = await coordinator.claimPlaybackOwnership();
    if (reqSeq !== takeoverReqSeqRef.current) return false;
    return Boolean(res?.ok);
  }, []);

  // Initialize cross-tab playback ownership coordinator once
  useEffect(() => {
    const coordinator = createPlaybackOwnershipCoordinator({
      onBeforeYield: () => {
        // FIRST synchronously stop/pause controller & increment sourceGeneration, THEN flush dirty owner state
        wantsAutoplayRef.current = false;
        autoplayConfirmedRef.current = false;
        suppressPauseIdentityRef.current = null;
        isPlayingRef.current = false;
        playSessionRef.current.sessionId += 1;
        setSourceGeneration(playSessionRef.current.sessionId);
        playerRef.current?.stopPlaybackNow?.();
        persistCurrentSession({
          force: true,
          audioActive: false,
          payloadOverride: {
            ...buildSessionPayload(),
            audioActive: false,
            isPlaying: false,
          },
        });
      },
      onYieldOwnership: ({ snapshot }) => {
        wantsAutoplayRef.current = false;
        autoplayConfirmedRef.current = false;
        suppressPauseIdentityRef.current = null;
        playSessionRef.current.sessionId += 1;
        setSourceGeneration(playSessionRef.current.sessionId);
        playerRef.current?.stopPlaybackNow?.();
        setIsPlaying(false);
        setRestoredPaused(true);
        if (snapshot) {
          applyRemoteSnapshot(snapshot);
        }
      },
      onRemoteUpdate: (snapshot) => {
        if (!snapshot || coordinator.isOwner()) return;
        applyRemoteSnapshot(snapshot);
      },
      onQueueMutationRequest: (mutation) => {
        const nextState = applyQueueMutationDescriptor(queueStateRef.current, mutation);
        if (!nextState) {
          return { ok: false, reason: 'Queue change was invalid or out of date.' };
        }
        const committed = commitQueueMutationLocally(nextState, { persistNow: true });
        return committed;
      },
    });
    ownershipRef.current = coordinator;
    return () => {
      coordinator.destroy();
      ownershipRef.current = null;
    };
  }, [applyRemoteSnapshot, applyQueueMutationDescriptor, commitQueueMutationLocally, persistCurrentSession, buildSessionPayload]);

  // Hydrate account-scoped playback session (always PAUSED follower until user claims ownership)
  useEffect(() => {
    const scope = currentUserId ?? 'guest';
    if (hydratedAccountRef.current === scope) return;
    hydratedAccountRef.current = scope;
    prevAccountIdRef.current = currentUserId;

    const session = ownershipRef.current
      ? ownershipRef.current.setAccount(currentUserId)
      : loadPlaybackSession(currentUserId);
    if (!session) return;

    setRepeatMode(session.repeat || 'off');
    repeatModeRef.current = session.repeat || 'off';
    setShuffle(Boolean(session.shuffle));
    shuffleRef.current = Boolean(session.shuffle);
    const vol = typeof session.volume === 'number' ? session.volume : 1;
    const isMuted = Boolean(session.muted || vol === 0);
    const lnz = typeof session.lastNonZeroVolume === 'number' ? session.lastNonZeroVolume : (vol >= 0.02 ? vol : 0.8);
    setMuted(isMuted);
    mutedRef.current = isMuted;
    dispatchPlaybackMachine({ type: 'SET_INTENTIONAL_MUTE', muted: isMuted });
    setLastNonZeroVolume(lnz);
    lastNonZeroVolumeRef.current = lnz;
    const prefVol = isMuted ? lnz : vol;
    setPreferredVolume(prefVol);
    preferredVolumeRef.current = prefVol;
    effectiveVolumeRef.current = isMuted ? 0 : prefVol;
    setPreferredPlatform(session.requestedPlatform || '');
    preferredPlatformRef.current = session.requestedPlatform || '';
    playbackContextRef.current = session.context || null;

    const restored = restoreQueueEntries(session.queue || [], session.currentUid ?? null);
    const restoredBase = Array.isArray(session.baseQueue) && session.baseQueue.length > 0
      ? session.baseQueue
      : (session.shuffle && restored.queue.length > 0 ? restored.queue : null);
    const hydratedQueueState = {
      queue: restored.queue,
      baseQueue: restoredBase,
      currentUid: restored.queueIndex >= 0 ? restored.queue[restored.queueIndex]?.uid || null : null,
      queueIndex: restored.queueIndex,
    };
    baseQueueRef.current = restoredBase;
    queueStateRef.current = hydratedQueueState;
    setQueueState(hydratedQueueState);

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
  }, [currentUserId, resolveAndPlay, dispatchPlaybackMachine]);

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

  const handleRetryPlayback = useCallback(async () => {
    if (!activeTrack) return;
    const ok = await acquirePlaybackOwnership();
    if (!ok) return;
    setAdapterRetryGeneration((g) => g + 1);
    if (streamRef.current?.platform === 'Local_Upload') {
      setLocalRetryNonce((n) => n + 1);
    }
    resolveAndPlay(activeTrack, preferredPlatform, true, { keepOccurrence: true });
  }, [activeTrack, preferredPlatform, resolveAndPlay, acquirePlaybackOwnership]);

  async function handlePlayTrackDirect(track, platformOverride) {
    if (!track) return;
    const prevTrack = activeTrackRef.current;
    if (prevTrack && getTrackKey(prevTrack) !== getTrackKey(track)) {
      flushOutgoingOccurrence();
      sendPlaybackFeedback('skipped', prevTrack, streamRef.current);
    }
    const ok = await acquirePlaybackOwnership();
    if (!ok) return;
    if (platformOverride !== undefined) {
      setPreferredPlatform(platformOverride);
      preferredPlatformRef.current = platformOverride;
    }
    setPlayHistory([]);
    const next = applyPlayTrackImmediate(track);
    commitQueueMutationLocally(next, { persistNow: true });
    resolveAndPlay(track, platformOverride, true, { keepOccurrence: false });
  }

  async function handlePlayAll(trackList, context = null) {
    const ok = await acquirePlaybackOwnership();
    if (!ok) return;
    const next = applyReplaceQueue(trackList, 0);
    if (context) playbackContextRef.current = context;
    setPlayHistory([]);
    if (shuffle && next.queue.length > 1) {
      const shuffled = applyToggleShuffle(next, true);
      commitQueueMutationLocally(shuffled, { persistNow: true });
      if (shuffled.queue[0]?.track) {
        resolveAndPlay(shuffled.queue[0].track, undefined, true, { keepOccurrence: false });
      }
      return;
    }
    commitQueueMutationLocally(next, { persistNow: true });
    if (next.activeTrack) {
      resolveAndPlay(next.activeTrack, undefined, true, { keepOccurrence: false });
    }
  }

  async function handlePlayAllShuffled(trackList, context = null) {
    const ok = await acquirePlaybackOwnership();
    if (!ok) return;
    const next = applyReplaceQueue(trackList, 0);
    if (context) playbackContextRef.current = context;
    setShuffle(true);
    shuffleRef.current = true;
    setPlayHistory([]);
    const shuffled = applyToggleShuffle({ ...next, currentUid: null, queueIndex: -1 }, true);
    const firstUid = shuffled.queue[0]?.uid || null;
    commitQueueMutationLocally(
      { ...shuffled, currentUid: firstUid, queueIndex: shuffled.queue.length ? 0 : -1 },
      { persistNow: true }
    );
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
    const result = await addTracksToPlaylistBatch(playlistId, trackIds, authToken);
    if (!captureMilestones(result)) return;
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
    const targetTrackId = Number(track.master_track_id);

    playlistMutationEpochRef.current += 1;
    setPlaylistActionError('');
    setRemovingTrackIds((prev) => {
      const next = new Set(prev);
      next.add(removeKey);
      return next;
    });

    try {
      const res = await removeTrackFromPlaylist(playlistId, track.master_track_id, authToken);
      playlistMutationEpochRef.current += 1;
      const serverCount = typeof res?.track_count === 'number' ? res.track_count : null;
      const serverDuration =
        typeof res?.total_duration_seconds === 'number' ? res.total_duration_seconds : null;

      setLastConfirmedTrackRemoval({
        playlistId: Number(playlistId),
        trackId: targetTrackId,
        seq: ++confirmedRemovalSeqRef.current,
      });

      setPlaylistDetail((prev) => {
        if (!prev || Number(prev.playlist_id) !== Number(playlistId)) return prev;
        const prevTracks = prev.tracks || [];
        const hasTrack = prevTracks.some((item) => Number(item.master_track_id) === targetTrackId);
        const nextTracks = hasTrack
          ? prevTracks.filter((item) => Number(item.master_track_id) !== targetTrackId)
          : prevTracks;
        return {
          ...prev,
          tracks: nextTracks,
          track_count:
            serverCount != null
              ? serverCount
              : (hasTrack ? Math.max((Number(prev.track_count) || prevTracks.length) - 1, 0) : prev.track_count),
          total_duration_seconds:
            serverDuration != null
              ? serverDuration
              : (hasTrack
                  ? Math.max((Number(prev.total_duration_seconds) || 0) - durationDelta, 0)
                  : prev.total_duration_seconds),
        };
      });
      setPlaylists((prev) =>
        prev.map((pl) => {
          if (Number(pl.playlist_id) !== Number(playlistId)) return pl;
          return {
            ...pl,
            track_count:
              serverCount != null
                ? serverCount
                : Math.max((Number(pl.track_count) || 0) - 1, 0),
            total_duration_seconds:
              serverDuration != null
                ? serverDuration
                : Math.max((Number(pl.total_duration_seconds) || 0) - durationDelta, 0),
          };
        })
      );
    } catch (err) {
      playlistMutationEpochRef.current += 1;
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

  function handlePlayNext(track, { suggestion = false } = {}) {
    if (!track) return;
    const mutation = { type: 'enqueue_next', track, suggestion };
    const next = applyQueueMutationDescriptor(queueStateRef.current, mutation);
    if (!next) return;
    executeQueueEdit(mutation, next, 'Play next');
    if (rightPanelMode === 'closed') {
      setRightPanelMode('queue');
    }
  }

  function handleAddToQueue(track, { suggestion = false } = {}) {
    if (!track) return;
    const mutation = { type: 'enqueue_last', track, suggestion };
    const next = applyQueueMutationDescriptor(queueStateRef.current, mutation);
    if (!next) return;
    executeQueueEdit(mutation, next, 'Add to queue');
    if (rightPanelMode === 'closed') {
      setRightPanelMode('queue');
    }
  }

  function handleReorderQueue(fromIndex, toIndex) {
    const next = applyReorderQueue(queueStateRef.current, fromIndex, toIndex);
    if (!next.moved) return;
    // NEVER restart or reload currently playing audio on reorder!
    executeQueueEdit({ type: 'reorder', fromIndex, toIndex }, next, 'Queue reorder');
  }

  const handleQueueSuggestionsChange = useCallback((items) => {
    queueSuggestionsRef.current = Array.isArray(items) ? items : [];
  }, []);

  useEffect(() => {
    backgroundQueueSuggestionsRef.current = [];
    const queueTailTrack = queueState.queue.length > 0 ? queueState.queue[queueState.queue.length - 1]?.track : null;
    const seedTrack = activeTrack || queueTailTrack;
    if (!seedTrack || !autoContinue || (rightPanelMode === 'queue' && !stageExpanded)) return undefined;
    const controller = new AbortController();
    const capturedEpoch = accountEpochRef.current;
    const capturedRevision = queueRevisionRef.current;
    const capturedSeedKey = getSuggestionTrackKey(seedTrack) || getTrackKey(seedTrack) || '';
    const request = {
      surface: 'queue',
      seed: buildSuggestionSeed(seedTrack),
      exclude: mergePrioritizedExcludes({
        seedTracks: [seedTrack],
        queueTracks: queueState.queue.map((item) => item.track).filter(Boolean),
        max: 100,
      }),
      limit: 8,
    };
    const timeout = window.setTimeout(async () => {
      try {
        const response = await fetchContextualSuggestions(request, authToken, controller.signal);
        const liveTail = queueStateRef.current.queue.length > 0
          ? queueStateRef.current.queue[queueStateRef.current.queue.length - 1]?.track
          : null;
        const liveSeedKey = getSuggestionTrackKey(activeTrackRef.current || liveTail)
          || getTrackKey(activeTrackRef.current || liveTail) || '';
        if (controller.signal.aborted || capturedEpoch !== accountEpochRef.current
          || capturedRevision !== queueRevisionRef.current
          || capturedSeedKey !== liveSeedKey) return;
        backgroundQueueSuggestionsRef.current = (response?.items || []).map(normalizeSuggestionItem).filter(Boolean);
      } catch {
        // A cached account recommendation remains eligible when this contextual request fails.
      }
    }, 200);
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, [activeTrack, autoContinue, authToken, queueState.queue, rightPanelMode, stageExpanded]);

  const handleReplaceUpcoming = useCallback(async (suggestedItems = []) => {
    const tracksToUse = (Array.isArray(suggestedItems) ? suggestedItems : [])
      .map((item) => {
        const t = item?.track || item;
        if (!t) return null;
        return item?.context_grant && !t.context_grant
          ? { ...t, context_grant: item.context_grant }
          : t;
      })
      .filter(Boolean);
    const mutation = { type: 'replace_upcoming', tracks: tracksToUse };
    const next = applyQueueMutationDescriptor(queueStateRef.current, mutation);
    if (next && await executeQueueEdit(mutation, next, 'Replace upcoming tracks')) {
      announceQueueStatus('Replaced upcoming tracks with suggestions.');
    }
  }, [applyQueueMutationDescriptor, executeQueueEdit, announceQueueStatus]);

  const handleSwapUpcoming = useCallback(async (targetUid, replacementTrack) => {
    if (!targetUid || !replacementTrack) return;
    const mutation = { type: 'swap_upcoming', uid: targetUid, track: replacementTrack, suggestion: true };
    const next = applyQueueMutationDescriptor(queueStateRef.current, mutation);
    if (!next) {
      showNotice('Only upcoming queue entries can be swapped.');
      return;
    }
    if (await executeQueueEdit(mutation, next, 'Swap upcoming track')) {
      announceQueueStatus(`Swapped upcoming track with ${replacementTrack.title}.`);
    }
  }, [applyQueueMutationDescriptor, executeQueueEdit, announceQueueStatus, showNotice]);

  async function handlePlayQueueIndex(idx) {
    const entry = queueStateRef.current.queue[idx];
    if (!entry) return;
    if (activeTrackRef.current && getTrackKey(entry.track) !== getTrackKey(activeTrackRef.current)) {
      flushOutgoingOccurrence();
      sendPlaybackFeedback('skipped', activeTrackRef.current, streamRef.current);
    }
    const ok = await acquirePlaybackOwnership();
    if (!ok) return;
    if (activeTrackRef.current && entry.track !== activeTrackRef.current) {
      setPlayHistory((prev) => [...prev, activeTrackRef.current].slice(-50));
    }
    const nextState = {
      ...normalizeQueueSnapshot(queueStateRef.current),
      queueIndex: idx,
      currentUid: entry.uid,
    };
    commitQueueMutationLocally(nextState, { persistNow: true });
    resolveAndPlay(entry.track, undefined, true);
  }

  async function handleStepQueue(delta, autoplay = true, isAutoAdvance = false) {
    if (autoplay && !isAutoAdvance) {
      const ok = await acquirePlaybackOwnership();
      if (!ok) return;
    }

    // Natural track end: flush final measured duration & emit completed feedback BEFORE advancing or replaying
    if (isAutoAdvance && activeTrackRef.current) {
      sendEvidenceStopRef.current?.(occurrenceRef.current, 'end', {
        measuredDeltaMs: occurrenceRef.current?.pendingEvidenceDeltaMs || 0,
      });
      flushOutgoingOccurrence();
      sendPlaybackFeedback('completed', activeTrackRef.current, streamRef.current);
    }

    if (isAutoAdvance && repeatModeRef.current === 'one' && activeTrackRef.current) {
      // Mint a FRESH occurrence_id UUID for the Repeat One replay (after flushing outgoing snapshot above)
      occurrenceRef.current = createOccurrenceState({
        occurrenceId: generateOccurrenceId(),
        measuredSeconds: 0,
        userId: currentUserIdRef.current,
        accountScope: currentUserIdRef.current ?? '',
        track: activeTrackRef.current,
        stream: streamRef.current,
      });
      positionSecondsRef.current = 0;
      setPositionSeconds(0);
      setReplayToken((t) => t + 1);
      setIsPlaying(true);
      return;
    }

    // Intentional manual Next on a different track flushes duration & emits skipped feedback if eligible
    if (!isAutoAdvance && delta > 0 && activeTrackRef.current) {
      sendEvidenceStopRef.current?.(occurrenceRef.current, 'switch', { measuredDeltaMs: 0 });
      flushOutgoingOccurrence();
      sendPlaybackFeedback('skipped', activeTrackRef.current, streamRef.current);
    }

    const capturedQueueRevForEnd = queueRevisionRef.current;
    const finishedUid = isAutoAdvance && repeatModeRef.current === 'off'
      ? queueStateRef.current.currentUid
      : null;
    const target = applyStepQueue(queueStateRef.current, delta, {
      repeat: repeatModeRef.current,
      shuffle: shuffleRef.current,
      isAutoAdvance,
      preserveHistory: true,
    });
    if (!target) {
      if (isAutoAdvance) {
        // Opt-in auto-continue: fire AT MOST ONCE per confirmed ended generation,
        // rechecking queueRevision, audio ownership, repeat === 'off', autoContinue === true,
        // and non-empty deduplicated queue suggestions.
        const endFenceKey = `${occurrenceRef.current?.occurrenceId || ''}:${playSessionRef.current.sessionId}`;
        const canAutoContinue =
          endAutoContinueFenceRef.current.key !== endFenceKey &&
          queueRevisionRef.current === capturedQueueRevForEnd &&
          Boolean(ownershipRef.current?.isAudioOwner?.()) &&
          repeatModeRef.current === 'off' &&
          autoContinueRef.current === true;

        if (canAutoContinue) {
          const existingForDedupe = [
            ...(activeTrackRef.current ? [activeTrackRef.current] : []),
            ...queueStateRef.current.queue.map((e) => e.track).filter(Boolean),
          ];
          const contextual = rightPanelMode === 'queue' && !stageExpanded
            ? queueSuggestionsRef.current : backgroundQueueSuggestionsRef.current;
          const suggestions = [...contextual, ...visibleAutoQueueRef.current];
          const dedupedCandidates = filterUniqueSuggestions(
            [...suggestions.filter((entry) => entry.is_discovery), ...suggestions.filter((entry) => !entry.is_discovery)],
            existingForDedupe,
            dismissedAutoQueueKeys
          );
          const nextEntry = dedupedCandidates[0] || null;
          const nextRawTrack = nextEntry?.track;
          const nextSuggestion = nextRawTrack
            ? (nextEntry.context_grant && !nextRawTrack.context_grant
                ? { ...nextRawTrack, context_grant: nextEntry.context_grant }
                : nextRawTrack)
            : null;
          if (nextSuggestion) {
            endAutoContinueFenceRef.current = { key: endFenceKey, queueRevision: capturedQueueRevForEnd };
            const sugKey = getTrackKey(nextSuggestion);
            setDismissedAutoQueueKeys((prev) => {
              const next = new Set(prev);
              next.add(sugKey);
              return next;
            });
            const appended = applyEnqueueLast(queueStateRef.current, nextSuggestion);
            const lastIdx = appended.queue.length - 1;
            const nextState = {
              ...appended,
              queueIndex: lastIdx,
              currentUid: appended.queue[lastIdx]?.uid || null,
            };
            if (commitQueueMutationLocally(
              finishedUid ? applyRemoveQueueEntry(nextState, finishedUid) : nextState,
              { persistNow: true }
            ).ok) {
              if (activeTrackRef.current) {
                setPlayHistory((prev) => [...prev, activeTrackRef.current].slice(-50));
              }
              resolveAndPlay(nextSuggestion, undefined, true, { keepOccurrence: false });
              return;
            }
          }
        }
        wantsAutoplayRef.current = false;
        autoplayConfirmedRef.current = false;
        dispatchPlaybackMachine({ type: 'SET_REQUESTED_PLAYING', requestedPlaying: false });
        setIsPlaying(false);
      }
      return;
    }
    if (delta > 0 && activeTrackRef.current) {
      setPlayHistory((prev) => [...prev, activeTrackRef.current].slice(-50));
    }
    const nextState = {
      queue: target.queue,
      baseQueue: target.baseQueue,
      currentUid: target.currentUid,
      queueIndex: target.queueIndex,
    };
    const committed = commitQueueMutationLocally(nextState, { persistNow: true });
    if (!committed.ok) return;
    resolveAndPlay(target.track, undefined, autoplay, { keepOccurrence: false });
  }

  function handleCycleRepeat() {
    setRepeatMode((prev) => {
      const next = prev === 'off' ? 'all' : prev === 'all' ? 'one' : 'off';
      repeatModeRef.current = next;
      return next;
    });
  }

  function handleToggleShuffle() {
    const next = !shuffleRef.current;
    shuffleRef.current = next;
    setShuffle(next);
    const updatedQueue = applyToggleShuffle(queueStateRef.current, next);
    commitQueueMutationLocally(updatedQueue, { persistNow: true });
  }

  async function togglePlayback() {
    if (!activeTrack) return;
    const state = playbackMachineRef.current.observedState;
    if (isPlayingRef.current && !['paused', 'stalled', 'error', 'autoplay_blocked'].includes(state)) {
      wantsAutoplayRef.current = false;
      suppressPauseIdentityRef.current = null;
      dispatchPlaybackMachine({ type: 'SET_REQUESTED_PLAYING', requestedPlaying: false });
      sendEvidenceStopRef.current?.(occurrenceRef.current, 'pause', { measuredDeltaMs: 0 });
      flushOccurrenceSync({ force: true });
      setIsPlaying(false);
      return;
    }
    const ok = await acquirePlaybackOwnership();
    if (!ok) return;
    setAutoplayBlocked(false);
    setRestoredPaused(false);
    dispatchPlaybackMachine({ type: 'SET_REQUESTED_PLAYING', requestedPlaying: true });
    if (isPlayingRef.current) playerRef.current?.recoverPlayback?.();
    setIsPlaying(true);
  }

  async function handleResumeAutoplay() {
    if (!activeTrack) return;
    const ok = await acquirePlaybackOwnership();
    if (!ok) return;
    setAutoplayBlocked(false);
    setRestoredPaused(false);
    wantsAutoplayRef.current = true;
    autoplayConfirmedRef.current = false;
    dispatchPlaybackMachine({ type: 'SET_REQUESTED_PLAYING', requestedPlaying: true });
    if (isPlayingRef.current) playerRef.current?.recoverPlayback?.();
    setIsPlaying(true);
  }

  function handleRemoveQueueEntry(uid) {
    const next = applyRemoveQueueEntry(queueStateRef.current, uid);
    executeQueueEdit({ type: 'remove', uid }, next, 'Remove from queue');
  }

  function handleClearQueue() {
    const next = applyClearUpcoming(queueStateRef.current);
    executeQueueEdit({ type: 'clear_upcoming' }, next, 'Clear queue');
  }

  function handleChangePlatform(nextPlatform) {
    const previousPlatform = streamRef.current?.platform || '';
    setPreferredPlatform(nextPlatform);
    preferredPlatformRef.current = nextPlatform;
    if (activeTrack) {
      // Preserve occurrenceId and position when switching source on the same track
      resolveAndPlay(activeTrack, nextPlatform, isPlaying, {
        keepOccurrence: true,
        preservePosition: true,
        fromPlatform: previousPlatform,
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
          const shuffledQueue = applyReplaceQueue(nextTracks, activeIndex);
          commitQueueMutationLocally(shuffledQueue, { persistNow: true });
        }
      }
    } catch (err) {
      setPlaylistDetailError(err.message);
    } finally {
      setPlaylistDetailLoading(false);
    }
  }

  function handleToggleSidebar() {
    if (!isDesktopViewport) {
      setTabletDrawerOpen((v) => !v);
    } else {
      setSidebarCollapsed((prev) => {
        const next = !prev;
        saveSidebarCollapsed(next);
        return next;
      });
    }
  }

  const handleCloseDrawer = useCallback(() => {
    setTabletDrawerOpen(false);
    if (wasDrawerOpenedByTriggerRef.current) {
      wasDrawerOpenedByTriggerRef.current = false;
      window.requestAnimationFrame(() => {
        libraryTriggerRef.current?.focus?.();
      });
    }
  }, []);

  function handleToggleRightPanel(targetMode) {
    setRightPanelMode((prev) => {
      if (prev === targetMode) return 'closed';
      return targetMode;
    });
  }

  function openSyncModal(mode = 'import', exportPlaylistId = '', platform = '') {
    setSyncInitialMode(mode);
    setSyncInitialPlatform(platform);
    setSyncWelcome(false);
    setSyncExportPlaylistId(exportPlaylistId ? String(exportPlaylistId) : '');
    setSyncOpen(true);
  }

  function onOpenProfileSection(profileSection) {
    navigateTo({ view: 'profile', profileSection, playlistId: null, artistName: '' });
  }

  function captureMilestones(result) {
    if (accountEpoch !== accountEpochRef.current || currentUserId !== currentUserIdRef.current || authToken !== authTokenRef.current) return false;
    if (!currentUserId || !Array.isArray(result?.new_milestones)) return true;
    const fresh = [];
    for (const milestone of result.new_milestones) {
      const id = `${currentUserId}:${milestone.key}:${milestone.sequence}`;
      if (seenMilestones.current.has(id)) continue;
      seenMilestones.current.add(id);
      fresh.push({ ...milestone, id });
    }
    if (fresh.length) setMilestoneToasts((previous) => [...previous, ...fresh]);
    return true;
  }

  function dismissMilestone() {
    setMilestoneToasts((previous) => previous.filter((item) => item.id !== milestoneToast?.id));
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
      navigateTo({ view: 'search', playlistId: null, artistName: '', entity: null });
      setSearchState({
        query: trimmed,
        local_results: [],
        provider_results: [],
        groups: [],
        artist_results: [],
        album_results: [],
        channel_results: [],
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
        includeEntities: !append,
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
            channel_results: data.channel_results || [],
            next_page_token: data.next_page_token || null,
            provider_status: data.provider_status || {},
            loading: false,
            error: '',
          };
        }
        const seenLocal = new Set(prev.local_results.map((t) => Number(t.master_track_id)));
        const seenLive = new Set(prev.provider_results.map((t) => `${t.provider}:${t.external_id}`));
        return {
          ...prev,
          local_results: [...prev.local_results, ...local.filter((t) => !seenLocal.has(Number(t.master_track_id)))],
          provider_results: [...prev.provider_results, ...live.filter((t) => !seenLive.has(`${t.provider}:${t.external_id}`))],
          groups: mergeSearchGroups(prev.groups, groups),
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
            channel_results: [],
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

    navigateTo({ view: 'search', playlistId: null, artistName: '', entity: null });
    setSearchLoadingMore(false);
    setSearchState({
      query: queryLabel,
      local_results: [],
      provider_results: [],
      groups: [],
      artist_results: [],
      album_results: [],
      channel_results: [],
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
        channel_results: [],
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
          channel_results: [],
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
      const result = await saveCatalogTrack(track, authToken);
      if (!captureMilestones(result)) return;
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
      if (!captureMilestones(saved)) return;
      masterTrackId = saved.master_track_id;
    }
    const result = await addTrackToPlaylist(playlistId, masterTrackId, authToken);
    if (!captureMilestones(result)) return;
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
      : queueState.queue.length > 0 && queueState.queueIndex > 0;
  const canGoNext =
    queueState.queue.length > 0 &&
    (repeatMode === 'all' || queueState.queueIndex < 0 || queueState.queueIndex < queueState.queue.length - 1);
  const activeTrackStatsKey = activeTrack ? buildStatsKey(activeTrack) : '';
  const activeTrackStats = activeTrackStatsKey ? statsByKey[activeTrackStatsKey] || null : null;
  const activeTrackStatsMeta = activeTrackStatsKey ? statsPollerRef.current?.getTargetMeta?.(activeTrackStatsKey) || null : null;
  const activeDynamicCandidate =
    stream?.platform && stream?.external_track_id && stream.platform !== 'Local_Upload'
      ? `live:${stream.platform}:${stream.external_track_id}`
      : '';
  const activeSourceStatsKey = activeDynamicCandidate && activeDynamicCandidate !== activeTrackStatsKey
    ? activeDynamicCandidate
    : '';
  const activeSourceStats = activeSourceStatsKey ? statsByKey[activeSourceStatsKey] || null : null;
  const activeSourceStatsMeta = activeSourceStatsKey ? statsPollerRef.current?.getTargetMeta?.(activeSourceStatsKey) || null : null;
  const queueTracks = useMemo(
    () => (queueState.queue || []).map((e) => e?.track).filter(Boolean),
    [queueState.queue]
  );
  const currentOwnerEpoch = ownershipRef.current?.getCursor?.()?.ownerEpoch || 0;
  const isOwnerForSeek = Boolean(ownershipRef.current?.isAudioOwner?.());
  const effectiveCanSeek = Boolean(
    isOwnerForSeek &&
    activeTrack &&
    stream &&
    !streamError &&
    !fallbackExhausted &&
    seekCapability.canSeek &&
    !seekCapability.isPreview &&
    (Number(durationSeconds) > 0 || Number(seekCapability.durationSeconds) > 0)
  );
  const effectiveSeekReason = !isOwnerForSeek
    ? 'Audio is playing in another tab.'
    : (seekCapability.reason || '');
  const isStageVisible = rightPanelMode === 'now-playing' || stageExpanded;
  const hasBlockingOverlay = Boolean(anyOtherModalOpen || driftOpen || tabletDrawerOpen || mobileMenuOpen);
  const currentAccountScope = currentUserId ? String(currentUserId) : 'guest';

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
        onOpenCredits={openCreditsForTrack}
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
        onOpenProfile={() => onOpenProfileSection('profile')}
        onOpenAccountData={() => onOpenProfileSection('data')}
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
          isDesktop={isDesktopViewport}
          isTablet={isTabletViewport}
          isMobile={isMobileViewport}
          onToggleCollapse={handleToggleSidebar}
          onCloseDrawer={handleCloseDrawer}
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
              accountScope={currentAccountScope}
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
              onOpenCredits={openCreditsForTrack}
              onOpenCharts={() => navigateTo({ view: 'charts', playlistId: null, artistName: '' })}
              recommendations={recommendations}
              recommendationsLoading={recommendationsLoading}
              recommendationsError={recommendationsError}
              recommendationsRefreshNotice={recommendationsRefreshNotice}
              onRefreshRecommendations={handleRefreshRecommendations}
              onSelectPlaylist={loadPlaylistDetail}
              onSelectArtist={(name, hint) => handleSelectArtist(name, hint)}
              onNavigateLibrary={() => navigateTo({ view: 'library', playlistId: null, artistName: '' })}
              onOpenAuth={() => setAuthOpen(true)}
              onOpenUpload={() => setUploadOpen(true)}
              onOpenSync={() => openSyncModal('import')}
              onOpenLibraryDrawer={() => {
                wasDrawerOpenedByTriggerRef.current = true;
                setTabletDrawerOpen(true);
              }}
              libraryDrawerOpen={tabletDrawerOpen}
              libraryTriggerRef={libraryTriggerRef}
              onBlendWithUser={(userId) => {
                setBlendTargetUserId(String(userId));
                setBlendOpen(true);
              }}
              onRetryAll={() => {
                loadLibrary();
                loadPlaylists();
              }}
              onLikeError={showNotice}
              statsByKey={statsByKey}
              queueTracks={queueTracks}
              queueRevision={queueRevision}
              onRegisterVisibleTracks={handleRegisterSuggestionTracks}
              onRequestAddToPlaylist={requestAddToPlaylist}
            />
          )}

          {activeView === 'charts' && (
            <ChartsView
              authToken={authToken}
              activeTrackKey={activeTrack ? getTrackKey(activeTrack) : ''}
              statsByKey={statsByKey}
              onTracksLoaded={handleRegisterVisibleTracks}
              onPlayTrack={(t) => {
                playbackContextRef.current = { type: 'single' };
                handlePlayTrackDirect(t);
              }}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onOpenCredits={openCreditsForTrack}
              onRequireAuth={() => setAuthOpen(true)}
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
              onOpenCredits={openCreditsForTrack}
              onRequestAddToPlaylist={requestAddToPlaylist}
              onSelectArtist={(name, hint) => handleSelectArtist(name, hint)}
              onRequireAuth={() => setAuthOpen(true)}
              onLikeError={showNotice}
              statsByKey={statsByKey}
              onTracksLoaded={handleRegisterVisibleTracks}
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
              onOpenCredits={openCreditsForTrack}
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
              onSelectArtist={(name, hint) => handleSelectArtist(name, hint)}
              authToken={authToken}
              accountScope={currentAccountScope}
              onRequireAuth={() => setAuthOpen(true)}
              onLikeError={showNotice}
              statsByKey={statsByKey}
              queueTracks={queueTracks}
              queueRevision={queueRevision}
              onRegisterVisibleTracks={handleRegisterSuggestionTracks}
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
              onPlayAllShuffled={(list) => handlePlayAllShuffled(list, { type: 'playlist', id: String(selectedPlaylistId || '') })}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onOpenCredits={openCreditsForTrack}
              onSmartShuffle={handleSmartShuffle}
              onRefresh={() => fetchDetailForId(selectedPlaylistId)}
              onExport={(playlistId) => openSyncModal('export', playlistId)}
              onRemoveTrack={handleRemoveTrackFromPlaylist}
              removingTrackIds={removingTrackIds}
              lastConfirmedTrackRemoval={lastConfirmedTrackRemoval}
              actionError={playlistActionError}
              onDismissActionError={() => setPlaylistActionError('')}
              onSelectArtist={(name, hint) => handleSelectArtist(name, hint)}
              onBackToLibrary={() => navigateTo({ view: 'library', playlistId: null, artistName: '' })}
              authToken={authToken}
              accountScope={currentAccountScope}
              onRequireAuth={() => setAuthOpen(true)}
              onLikeError={showNotice}
              statsByKey={statsByKey}
              queueTracks={queueTracks}
              queueRevision={queueRevision}
              onRegisterVisibleTracks={handleRegisterSuggestionTracks}
              onAddTrackToPlaylist={handleAddTrackToPlaylist}
            />
          )}

          {activeView === 'artist' && (
            <ArtistView
              artist={selectedArtist}
              entity={selectedEntity}
              resolutionStatus={artistResolution.status}
              resolutionReason={artistResolution.reason}
              activeTrack={activeTrack}
              onPlayTrack={(t) => {
                playbackContextRef.current = { type: 'artist', id: selectedEntity?.external_id || selectedArtistName || '' };
                handlePlayTrackDirect(t);
              }}
              onPlayAll={(list) => handlePlayAll(list, { type: 'artist', id: selectedEntity?.external_id || selectedArtistName || '' })}
              onPlayNext={handlePlayNext}
              onAddToQueue={handleAddToQueue}
              onSaveToLibrary={handleSaveToLibrary}
              onOpenCredits={openCreditsForTrack}
              onOpenEntity={handleOpenEntity}
              onTracksLoaded={handleRegisterVisibleTracks}
              onBack={() =>
                canNavBack
                  ? setNavIndex((i) => Math.max(i - 1, 0))
                  : navigateTo({ view: 'home', playlistId: null, artistName: '', entity: null })
              }
              authToken={authToken}
              accountScope={currentAccountScope}
              onRequireAuth={() => setAuthOpen(true)}
              onLikeError={showNotice}
              statsByKey={statsByKey}
              queueTracks={queueTracks}
              queueRevision={queueRevision}
              onRegisterVisibleTracks={handleRegisterSuggestionTracks}
            />
          )}

          {activeView === 'search' && (
            <SearchResultsView
              searchState={searchState}
              onSubmitSearch={(q) => handleFullSearch(q)}
              onOpenEntity={handleOpenEntity}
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
              onOpenCredits={openCreditsForTrack}
              onRequestAddToPlaylist={requestAddToPlaylist}
              onSaveToLibrary={handleSaveToLibrary}
              onFocusSearch={focusSearch}
              token={authToken}
              userId={currentUserId}
              accountScope={currentAccountScope}
              onRequireAuth={() => setAuthOpen(true)}
              onLikeError={showNotice}
              statsByKey={statsByKey}
              queueTracks={queueTracks}
              queueRevision={queueRevision}
              onRegisterVisibleTracks={handleRegisterSuggestionTracks}
            />
          )}

          {activeView === 'atlas' && (
            auth?.user ? (
              <ListeningAtlasView token={authToken} accountId={currentUserId} onPlayTrack={handlePlayTrackDirect}
                onOpenEntity={handleOpenEntity} onSearchFallback={handleFullSearch} />
            ) : (
              <div className="state-block">
                <h2>Sign in to view your Listening Atlas</h2>
                <button type="button" className="btn btn-primary mt-3" onClick={() => setAuthOpen(true)}>Sign in</button>
              </div>
            )
          )}

          {activeView === 'profile' && auth?.user && (
            <ProfilePage
              key={currentUserId}
              token={authToken}
              accountId={currentUserId}
              section={currentNav.profileSection || 'profile'}
              onSectionChange={onOpenProfileSection}
              onPlayTrack={handlePlayTrackDirect}
              onOpenEntity={handleOpenEntity}
              onSearchFallback={handleFullSearch}
              onOpenProviderSync={() => openSyncModal('import', '', 'Spotify')}
              connectionsRevision={connectionsRevision}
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
          stageAnchorRef={stageAnchorRef}
          measuredStageHeight={measuredStageHeight}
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
          preferredPlatform={preferredPlatform}
          sources={trackSources}
          sourceDiscovery={sourceDiscovery}
          onChangePlatform={handleChangePlatform}
          onUseAutoSource={() => handleChangePlatform('')}
          onRetryPlayback={handleRetryPlayback}
          onOpenCredits={openCreditsForTrack}
          onMilestonesUnlocked={captureMilestonesSafe}
          queue={queueState.queue}
          queueIndex={queueState.queueIndex}
          queueRevision={queueRevision}
          onPlayTrack={handlePlayTrackDirect}
          onPlayNext={handlePlayNext}
          onAddToQueue={handleAddToQueue}
          onReplaceUpcoming={handleReplaceUpcoming}
          onSwapUpcoming={handleSwapUpcoming}
          onPlayQueueIndex={handlePlayQueueIndex}
          onRemoveQueueEntry={handleRemoveQueueEntry}
          onReorderQueue={handleReorderQueue}
          onClearQueue={handleClearQueue}
          autoContinue={autoContinue}
          onToggleAutoContinue={() => setAutoContinue((v) => !v)}
          onQueueSuggestionsChange={handleQueueSuggestionsChange}
          queueAnnouncement={queueAnnouncement}
          isPlaying={isPlaying}
          autoplayBlocked={autoplayBlocked}
          onResumeAutoplay={handleResumeAutoplay}
          observedState={playbackMachine.observedState}
          observedReason={playbackMachine.lastReason}
          unexpectedMute={playbackMachine.unexpectedMute}
          onToggleMute={handleToggleMute}
          positionSeconds={positionSeconds}
          durationSeconds={durationSeconds}
          activeTrackStats={activeTrackStats}
          activeTrackStatsMeta={activeTrackStatsMeta}
          activeSourceStats={activeSourceStats}
          activeSourceStatsMeta={activeSourceStatsMeta}
          statsByKey={statsByKey}
          onRegisterVisibleTracks={handleRegisterSuggestionTracks}
          authToken={authToken}
          accountScope={currentAccountScope}
          onRequireAuth={() => setAuthOpen(true)}
          onLikeError={showNotice}
        />
      </div>

      {/* Single root-mounted persistent player host: NEVER moves across parents or unmounts during layout/tab/drawer/overlay transitions */}
      <PersistentPlayerHost
        ref={playerRef}
        anchorRef={stageAnchorRef}
        isStageVisible={isStageVisible}
        expanded={stageExpanded}
        isNarrowOverlayPanel={!isDesktopViewport}
        hasBlockingOverlay={hasBlockingOverlay}
        onMeasuredStageHeight={setMeasuredStageHeight}
        track={activeTrack}
        stream={stream}
        loading={streamLoading}
        fallbackLoading={fallbackLoading}
        error={streamError}
        fallbackExhausted={fallbackExhausted}
        localAudioSrc={localAudioSrc}
        localNotice={localNotice}
        preferredPlatform={preferredPlatform}
        onUseAutoSource={() => handleChangePlatform('')}
        onRetryPlayback={handleRetryPlayback}
        onEmbedFailure={handleEmbedFailure}
        isPlaying={isPlaying}
        autoplayBlocked={autoplayBlocked}
        onResumeAutoplay={handleResumeAutoplay}
        observedState={playbackMachine.observedState}
        observedReason={playbackMachine.lastReason}
        unexpectedMute={playbackMachine.unexpectedMute}
        volume={effectiveVolume}
        muted={muted}
        initialSeekSeconds={pendingSeekSeconds}
        onSeekApplied={handleSeekApplied}
        replayToken={replayToken}
        playbackIdentity={playbackIdentity}
        sourceGeneration={sourceGeneration}
        ownerEpoch={currentOwnerEpoch}
        retryGeneration={adapterRetryGeneration}
        onTrackEnded={(eventIdentity, eventSourceGen, eventFence) => {
          if (eventSourceGen != null && eventSourceGen !== playSessionRef.current.sessionId) return;
          if (eventIdentity !== playbackIdentityRef.current) return;
          if (!ownershipRef.current?.isAudioOwner?.()) return;
          if (!eventFence || eventFence.ownerEpoch !== ownershipRef.current.getCursor().ownerEpoch) return;
          const fenceKey = `${occurrenceRef.current?.occurrenceId || ''}:${eventSourceGen}`;
          if (handledEndKeysRef.current.has(fenceKey)) return;
          handledEndKeysRef.current.add(fenceKey);
          if (handledEndKeysRef.current.size > 100) {
            const first = handledEndKeysRef.current.values().next().value;
            handledEndKeysRef.current.delete(first);
          }
          handleStepQueue(1, true, true);
        }}
        onPlaybackStateChange={handleProviderPlaybackState}
        onAutoplayBlocked={handleAutoplayBlocked}
        onProgress={handlePlaybackProgress}
        onStatusChange={handleAdapterStatusChange}
        onMuteState={handleMuteState}
        onStallTick={handleStallTick}
        onUnmute={handleUnmutePlayback}
        onSeekCapabilityChange={handleSeekCapabilityChange}
      />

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
        sourceDiscovery={sourceDiscovery}
        onChangePlatform={handleChangePlatform}
        onRetryPlayback={handleRetryPlayback}
        rightPanelMode={rightPanelMode}
        stageExpanded={stageExpanded}
        onToggleRightPanel={handleToggleRightPanel}
        onToggleExpand={() => setStageExpanded((v) => !v)}
        isPlaying={isPlaying && !['paused', 'stalled', 'error', 'autoplay_blocked'].includes(playbackMachine.observedState)}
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
        volume={effectiveVolume}
        muted={muted}
        onVolumeChange={handleVolumeChange}
        onToggleMute={handleToggleMute}
        positionSeconds={positionSeconds}
        durationSeconds={durationSeconds}
        canSeek={effectiveCanSeek}
        seekReason={effectiveSeekReason}
        onSeek={handleSeek}
        restoredPaused={restoredPaused}
        observedState={playbackMachine.observedState}
        observedReason={playbackMachine.lastReason}
        unexpectedMute={playbackMachine.unexpectedMute}
        authToken={authToken}
        onRequireAuth={() => setAuthOpen(true)}
        onLikeError={showNotice}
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
          aria-current={activeView === 'charts' ? 'page' : undefined}
          onClick={() => navigateTo({ view: 'charts', playlistId: null, artistName: '' })}
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />
          </svg>
          <span>Charts</span>
        </button>
        <button
          ref={mobileMoreBtnRef}
          type="button"
          className="mobile-nav-btn"
          aria-haspopup="menu"
          aria-expanded={mobileMenuOpen}
          aria-controls="mobile-more-sheet"
          aria-current={mobileMenuOpen || activeView === 'profile' || activeView === 'atlas' || activeView === 'admin' ? 'page' : undefined}
          onClick={() => setMobileMenuOpen((prev) => !prev)}
        >
          <MoreIcon width={18} height={18} />
          <span>More</span>
        </button>
      </nav>

      {mobileMenuOpen && (
        <div
          className="mobile-sheet-backdrop"
          onClick={closeMobileMenu}
        >
          <div
            id="mobile-more-sheet"
            ref={mobileSheetRef}
            role="dialog"
            aria-modal="true"
            aria-label="More navigation and account actions"
            className="mobile-sheet"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="mobile-sheet-head">
              <span className="mobile-sheet-title">
                {auth?.user ? auth.user.username : 'Actions'}
              </span>
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label="Close menu"
                onClick={closeMobileMenu}
              >
                <CloseIcon width={16} height={16} />
              </button>
            </div>
            <div className="mobile-sheet-list">
              <button
                type="button"
                className="mobile-sheet-item"
                onClick={() => {
                  closeMobileMenu();
                  setBlendTargetUserId('');
                  setBlendOpen(true);
                }}
              >
                <BlendIcon width={18} height={18} />
                <span>Blend</span>
              </button>
              <button
                type="button"
                className="mobile-sheet-item"
                onClick={() => {
                  closeMobileMenu();
                  setUploadOpen(true);
                }}
              >
                <UploadIcon width={18} height={18} />
                <span>Upload</span>
              </button>
              <button
                type="button"
                className="mobile-sheet-item"
                onClick={() => {
                  closeMobileMenu();
                  openSyncModal('import');
                }}
              >
                <SyncIcon width={18} height={18} />
                <span>Sync</span>
              </button>
              <div className="header-menu-separator" role="separator" />
              {auth?.user ? (
                <>
                  <button
                    type="button"
                    className="mobile-sheet-item"
                    onClick={() => {
                      closeMobileMenu();
                      onOpenProfileSection('profile');
                    }}
                  >
                    <span className="mobile-nav-profile-mark" aria-hidden="true">{auth.user.username.slice(0, 1) || 'O'}</span>
                    <span>Profile &amp; Atlas</span>
                  </button>
                  <button
                    type="button"
                    className="mobile-sheet-item"
                    onClick={() => {
                      closeMobileMenu();
                      setHistoryOpen(true);
                    }}
                  >
                    <HistoryIcon width={18} height={18} />
                    <span>History</span>
                  </button>
                  <button
                    type="button"
                    className="mobile-sheet-item"
                    onClick={() => {
                      closeMobileMenu();
                      setMatchReviewOpen(true);
                    }}
                  >
                    <ReviewIcon width={18} height={18} />
                    <span>Review</span>
                  </button>
                  <button
                    type="button"
                    className="mobile-sheet-item"
                    onClick={() => {
                      closeMobileMenu();
                      onOpenProfileSection('data');
                    }}
                  >
                    <DataIcon width={18} height={18} />
                    <span>Data</span>
                  </button>
                  {auth.user.role === 'Admin' && (
                    <button
                      type="button"
                      className="mobile-sheet-item"
                      onClick={() => {
                        closeMobileMenu();
                        navigateTo({ view: 'admin', playlistId: null, artistName: '' });
                      }}
                    >
                      <ReviewIcon width={18} height={18} />
                      <span>Admin</span>
                    </button>
                  )}
                  <div className="header-menu-separator" role="separator" />
                  <button
                    type="button"
                    className="mobile-sheet-item is-danger"
                    onClick={() => {
                      closeMobileMenu();
                      handleSignOut();
                    }}
                  >
                    <span>Sign out</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="mobile-sheet-item"
                  onClick={() => {
                    closeMobileMenu();
                    setAuthOpen(true);
                  }}
                >
                  <span>Sign in</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="milestone-toast-region">
        <div className="visually-hidden" role="status">
          {milestoneToast ? `Milestone unlocked: ${milestoneToast.display_name}` : ''}
        </div>
        {milestoneToast && (
          <motion.aside className="milestone-toast"
            initial={reduceMotion ? false : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.16 }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.stopPropagation();
                dismissMilestone();
              }
            }}>
            <p>Milestone unlocked <strong>{milestoneToast.display_name}</strong></p>
            <div className="listening-actions">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => {
                dismissMilestone();
                onOpenProfileSection('milestones');
              }}>View milestones</button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={dismissMilestone}>Dismiss</button>
            </div>
          </motion.aside>
        )}
      </div>

      <ImportExportModal
        key={`sync:${accountEpoch}`}
        open={syncOpen}
        welcome={syncWelcome}
        onClose={() => {
          setSyncOpen(false);
          setSyncWelcome(false);
          if (syncInitialPlatform === 'Spotify') setConnectionsRevision((value) => value + 1);
          setSyncInitialPlatform('');
        }}
        playlists={playlists}
        currentUserId={currentUserId}
        authToken={authToken}
        initialMode={syncInitialMode}
        initialPlatform={syncInitialPlatform}
        initialExportPlaylistId={syncExportPlaylistId}
        checkImportDurations={activeView === 'home' && !syncWelcome && syncInitialMode === 'import'}
        onDurationsRepaired={() => {
          loadLibrary();
          loadPlaylists();
        }}
        onSynced={(result) => {
          if (!captureMilestones(result)) return;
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
        key={`blend:${accountEpoch}`}
        open={blendOpen}
        onClose={() => setBlendOpen(false)}
        currentUserId={currentUserId}
        users={users}
        authToken={authToken}
        initialTargetUserId={blendTargetUserId}
        onCreated={(result) => { if (captureMilestones(result)) loadPlaylists(); }}
        onRequestSignIn={() => requestSignIn(() => setBlendOpen(false))}
      />

      <UploadModal
        key={`upload:${accountEpoch}`}
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        authToken={authToken}
        onUploaded={(result) => { if (captureMilestones(result)) loadLibrary(); }}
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
        key={`history:${accountEpoch}`}
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        token={authToken}
        onPlayTrack={handlePlayTrackDirect}
        onOpenProfileSection={(section) => {
          setHistoryOpen(false);
          onOpenProfileSection(section);
        }}
      />

      <MatchReviewModal
        key={`reviews:${accountEpoch}`}
        open={matchReviewOpen}
        onClose={() => setMatchReviewOpen(false)}
        token={authToken}
        onResolved={(result) => { if (captureMilestones(result)) loadLibrary(); }}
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

      <SongCreditsDialog
        open={Boolean(creditsTarget)}
        target={creditsTarget}
        seedTrack={creditsSeedTrack}
        authToken={authToken}
        onMilestonesUnlocked={captureMilestonesSafe}
        onClose={closeCreditsDialog}
      />
    </div>
  );
}
