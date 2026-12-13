import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  fetchPlaylists,
  fetchTracks,
  fetchTrackStream,
  fetchUsers,
} from './api';
import SearchBar from './components/SearchBar';
import TrackList from './components/TrackList';
import PlaylistView from './components/PlaylistView';
import AudioPlayer from './components/AudioPlayer';
import ImportExportModal from './components/ImportExportModal';
import BlendDialog from './components/BlendDialog';
import UploadModal from './components/UploadModal';
import AuthModal from './components/AuthModal';
import ProviderMark from './components/ui/ProviderMark';
import { BlendIcon, SignalMark, SyncIcon, UploadIcon } from './components/ui/Icons';
import { formatCount, formatLongDuration } from './lib/format';

const AUTH_STORAGE_KEY = 'omnistream_auth';
const SOURCE_PLATFORMS = ['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload'];
const STARTER_TRACKS = [
  {
    title: 'Need 2',
    artists: 'Pinegrove',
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

  const [activeTrack, setActiveTrack] = useState(null);
  const [stream, setStream] = useState(null);
  const [streamLoading, setStreamLoading] = useState(false);
  const [streamError, setStreamError] = useState('');
  const [preferredPlatform, setPreferredPlatform] = useState('');

  const [syncOpen, setSyncOpen] = useState(false);
  const [blendOpen, setBlendOpen] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [authOpen, setAuthOpen] = useState(false);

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
    try {
      localStorage.removeItem(AUTH_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }

  const resolveAndPlay = useCallback(
    async (track, platformOverride) => {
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

  function handleChangePlatform(nextPlatform) {
    setPreferredPlatform(nextPlatform);
    if (activeTrack) {
      resolveAndPlay(activeTrack, nextPlatform);
    }
  }

  function jumpTo(sectionId, headingId) {
    const section = document.getElementById(sectionId);
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    section?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
    if (headingId) {
      const heading = document.getElementById(headingId);
      if (heading) {
        heading.setAttribute('tabindex', '-1');
        heading.focus({ preventScroll: true });
      }
    }
  }

  function focusSearch() {
    document.getElementById('omni-search')?.focus();
  }

  function requestSignIn(close) {
    close?.();
    setAuthOpen(true);
  }

  const username = auth?.user?.username || '';

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="shell-width">
          <div className="station-bar">
            <button
              type="button"
              className="brand"
              onClick={() => jumpTo('room-top', 'room-title')}
              aria-label="OmniStream, back to the top of the listening room"
            >
              <span className="brand-mark">
                <SignalMark size={19} />
              </span>
              <span className="min-w-0">
                <span className="brand-word">OmniStream</span>
                <span className="brand-note">Cross-platform listening</span>
              </span>
            </button>

            <div className="search-slot">
              <SearchBar onSelectTrack={(t) => resolveAndPlay(t)} />
            </div>

            <div className="account">
              {auth?.user ? (
                <>
                  <span className="avatar" aria-hidden="true">
                    {username.slice(0, 2) || 'OS'}
                  </span>
                  <span className="account-name" title={username}>
                    {username}
                  </span>
                  <button type="button" onClick={handleSignOut} className="btn btn-ghost btn-sm">
                    Sign out
                  </button>
                </>
              ) : (
                <button type="button" onClick={() => setAuthOpen(true)} className="btn btn-primary btn-sm">
                  Sign in
                </button>
              )}
            </div>
          </div>

          <div className="header-sub">
            <nav className="workspace-nav" aria-label="Workspace sections">
              <button type="button" className="nav-btn" onClick={() => jumpTo('library', 'library-title')}>
                Library
              </button>
              <button type="button" className="nav-btn" onClick={() => jumpTo('playlists', 'playlists-title')}>
                Playlists
              </button>
              <button type="button" className="nav-btn" onClick={() => jumpTo('signal-guide', 'signal-guide-title')}>
                Playback notes
              </button>
            </nav>
            <div className="header-actions">
              <button
                type="button"
                onClick={() => setBlendOpen(true)}
                className="btn btn-secondary btn-sm"
                aria-label="Create a blend playlist"
              >
                <BlendIcon width={14} height={14} />
                <span>Blend</span>
              </button>
              <button
                type="button"
                onClick={() => setUploadOpen(true)}
                className="btn btn-secondary btn-sm"
                aria-label="Upload audio"
              >
                <UploadIcon width={14} height={14} />
                <span>Upload</span>
              </button>
              <button
                type="button"
                onClick={() => setSyncOpen(true)}
                className="btn btn-secondary btn-sm"
                aria-label="Import or export playlists with a provider"
              >
                <SyncIcon width={14} height={14} />
                <span className="hidden sm:inline">Import / Export</span>
                <span className="sm:hidden">Sync</span>
              </button>
            </div>
          </div>
        </div>
      </header>

      <div id="app-scroll" className="app-scroll">
        <main className="shell-width">
          <section id="room-top" className="masthead" aria-labelledby="room-title">
            <div>
              <p className="masthead-kicker">Search and play across providers</p>
              <h1 id="room-title" className="masthead-title">
                Library
              </h1>
              <p className="masthead-lede">
                Search the catalog, compare available sources, and listen in the
                provider&apos;s own player. Your uploads stay in your library.
              </p>
              <div className="masthead-actions">
                <button type="button" onClick={focusSearch} className="btn btn-primary">
                  Find a track
                </button>
                <button type="button" onClick={() => setUploadOpen(true)} className="btn btn-secondary">
                  <UploadIcon width={15} height={15} />
                  Upload audio
                </button>
              </div>
            </div>

            <div className="index-panel">
              <div className="index-label">
                <span>Track index</span>
                <span className="tabular">
                  {tracksError ? 'Unavailable' : tracksLoading ? 'Loading' : 'Loaded'}
                </span>
              </div>
              <dl className="stat-grid">
                <div>
                  <dd className="stat-value">{tracksLoading ? '–' : formatCount(tracks.length)}</dd>
                  <dt className="stat-label">Tracks</dt>
                </div>
                <div>
                  <dd className="stat-value">{tracksLoading ? '–' : formatCount(summary.sources)}</dd>
                  <dt className="stat-label">Linked sources</dt>
                </div>
                <div>
                  <dd className="stat-value">{playlistsLoading ? '–' : formatCount(playlists.length)}</dd>
                  <dt className="stat-label">Playlists</dt>
                </div>
                <div>
                  <dd className="stat-value">
                    {tracksLoading ? '–' : formatLongDuration(summary.duration)}
                  </dd>
                  <dt className="stat-label">Library runtime</dt>
                </div>
              </dl>

            </div>
          </section>

          <section className="starter-room" aria-labelledby="starter-title">
            <div className="starter-heading">
              <div>
                <p className="panel-kicker">Live examples</p>
                <h2 id="starter-title">Play a provider track</h2>
              </div>
              <span className="starter-note">Spotify and YouTube</span>
            </div>
            <div className="starter-grid">
              {STARTER_TRACKS.map((item) => (
                <article className="starter-card" key={item.title}>
                  <div className="starter-card-top">
                    <h3 className="starter-title">{item.title}</h3>
                    <span className="starter-note">{item.sources.length} sources</span>
                  </div>
                  <p className="starter-artist">{item.artists}</p>
                  <div className="starter-sources" aria-label={`Play ${item.title} on a provider`}>
                    {item.sources.map((source) => (
                      <button
                        type="button"
                        className="starter-source"
                        key={`${item.title}-${source.platform}`}
                        onClick={() => resolveAndPlay({
                          ...item,
                          ...source,
                          _kind: 'live',
                          provider: source.platform,
                          playable: true,
                        })}
                      >
                        <ProviderMark platform={source.platform} showLabel={false} />
                        <span>Play on {source.platform}</span>
                      </button>
                    ))}
                  </div>
                </article>
              ))}
            </div>
          </section>

          <div className="workspace-grid">
            <TrackList
              tracks={tracks}
              loading={tracksLoading}
              error={tracksError}
              activeTrackId={activeTrack?.master_track_id}
              onPlayTrack={(t) => resolveAndPlay(t)}
              onRetry={loadLibrary}
              onUpload={() => setUploadOpen(true)}
              onImport={() => setSyncOpen(true)}
              onSearchFocus={focusSearch}
            />
            <div className="workspace-side">
              <PlaylistView
                playlists={playlists}
                loading={playlistsLoading}
                error={playlistsError}
                currentUserId={currentUserId}
                authToken={authToken}
                onPlayTrack={(t) => resolveAndPlay(t)}
                onRetry={loadPlaylists}
                onCreateBlend={() => setBlendOpen(true)}
                onImport={() => setSyncOpen(true)}
              />

              <aside
                id="signal-guide"
                className="panel guide-panel workspace-section"
                aria-labelledby="signal-guide-title"
              >
                <div className="panel-head">
                  <div>
                    <p className="panel-kicker">Playback behavior</p>
                    <h2 id="signal-guide-title" className="panel-title">
                      Playback notes
                    </h2>
                  </div>
                </div>
                <div className="guide-body">
                  <p>
                    When available, Spotify, YouTube, and SoundCloud play in
                    their provider player. Your uploads stream from your library.
                  </p>
                  <div className="provider-line">
                    {SOURCE_PLATFORMS.map((platform) => (
                      <ProviderMark key={platform} platform={platform} />
                    ))}
                  </div>
                  <p className="field-hint">
                    Some tracks cannot be embedded. When that happens, use the
                    link to open the track on its provider.
                  </p>
                </div>
              </aside>
            </div>
          </div>

          <footer className="room-footer">
            <span>
              <strong>OmniStream</strong> · one library for Spotify, YouTube,
              SoundCloud, and your uploads.
            </span>
            <span>
              Each platform controls its player. Your uploads play from your
              authenticated library.
            </span>
          </footer>
        </main>
      </div>

      <AudioPlayer
        track={activeTrack}
        stream={stream}
        loading={streamLoading}
        error={streamError}
        preferredPlatform={preferredPlatform}
        onChangePlatform={handleChangePlatform}
        authToken={authToken}
      />

      <ImportExportModal
        open={syncOpen}
        onClose={() => setSyncOpen(false)}
        currentUserId={currentUserId}
        playlists={playlists}
        authToken={authToken}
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

      <AuthModal
        open={authOpen}
        onClose={() => setAuthOpen(false)}
        onAuthenticated={handleAuthenticated}
      />
    </div>
  );
}
