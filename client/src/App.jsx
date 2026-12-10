import { useCallback, useEffect, useState } from 'react';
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

const AUTH_STORAGE_KEY = 'omnistream_auth';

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
  const [preferredPlatform, setPreferredPlatform] = useState('Spotify');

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
        setStreamError(err.message);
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

  return (
    <div className="min-h-screen bg-slate-950 pb-36 text-slate-100">
      <header className="sticky top-0 z-20 border-b border-slate-800 bg-slate-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-600 text-sm font-bold text-white">
              OS
            </span>
            <div>
              <h1 className="text-base font-bold tracking-tight text-slate-100">
                OmniStream
              </h1>
              <p className="text-[11px] text-slate-400">
                Cross-Platform Audio Aggregator
              </p>
            </div>
          </div>

          <SearchBar onSelectTrack={(t) => resolveAndPlay(t)} />

          <div className="flex flex-wrap items-center gap-2">
            {auth?.user ? (
              <div className="flex items-center gap-2">
                <span className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-emerald-300">
                  @{auth.user.username}
                </span>
                <button
                  type="button"
                  onClick={handleSignOut}
                  className="rounded-md bg-slate-800 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-700"
                >
                  Sign Out
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setAuthOpen(true)}
                className="rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Sign In
              </button>
            )}

            <button
              type="button"
              onClick={() => setBlendOpen(true)}
              className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20"
            >
              Create Blend
            </button>
            <button
              type="button"
              onClick={() => setUploadOpen(true)}
              className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              Upload Audio
            </button>
            <button
              type="button"
              onClick={() => setSyncOpen(true)}
              className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
            >
              Import / Export
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto grid max-w-6xl grid-cols-1 gap-6 px-4 py-6 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <TrackList
            tracks={tracks}
            loading={tracksLoading}
            error={tracksError}
            activeTrackId={activeTrack?.master_track_id}
            onPlayTrack={(t) => resolveAndPlay(t)}
          />
        </div>
        <div className="lg:col-span-1">
          <PlaylistView
            playlists={playlists}
            loading={playlistsLoading}
            error={playlistsError}
            currentUserId={currentUserId}
            authToken={authToken}
            onPlayTrack={(t) => resolveAndPlay(t)}
          />
        </div>
      </main>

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
      />

      <BlendDialog
        open={blendOpen}
        onClose={() => setBlendOpen(false)}
        currentUserId={currentUserId}
        users={users}
        authToken={authToken}
        onCreated={() => loadPlaylists()}
      />

      <UploadModal
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        authToken={authToken}
        onUploaded={() => loadLibrary()}
      />

      <AuthModal
        open={authOpen}
        onClose={() => setAuthOpen(false)}
        onAuthenticated={handleAuthenticated}
      />
    </div>
  );
}
