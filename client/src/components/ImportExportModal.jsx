import { useEffect, useState } from 'react';
import {
  exportProviderPlaylist,
  fetchMyConnections,
  fetchProviderPlaylists,
  fetchProviderStatus,
  importProviderPlaylistPage,
  previewProviderPlaylist,
  startProviderOAuth,
} from '../api';

export default function ImportExportModal({
  open,
  onClose,
  playlists,
  authToken,
  onSynced,
}) {
  const [mode, setMode] = useState('import');
  const [platform, setPlatform] = useState('Spotify');
  const [providerStatus, setProviderStatus] = useState({});
  const [connections, setConnections] = useState([]);

  const [providerPlaylists, setProviderPlaylists] = useState([]);
  const [selectedProviderPlaylist, setSelectedProviderPlaylist] = useState('');
  const [preview, setPreview] = useState(null);
  const [importCursor, setImportCursor] = useState('');
  const [importedItems, setImportedItems] = useState([]);

  const [exportPlaylistId, setExportPlaylistId] = useState(playlists[0]?.playlist_id || '');
  const [exportApproved, setExportApproved] = useState(false);

  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open) return;
    fetchProviderStatus()
      .then((d) => setProviderStatus(d.providers || {}))
      .catch(() => {});
    if (authToken) {
      fetchMyConnections(authToken)
        .then((d) => setConnections(d.connections || []))
        .catch(() => {});
    }
  }, [open, authToken]);

  if (!open) return null;

  const isConfigured = providerStatus[platform]?.configured;
  const isConnected = connections.some((c) => c.platform_name === platform);

  async function handleConnectProvider() {
    setError('');
    try {
      const data = await startProviderOAuth(platform, mode, authToken);
      if (data.authorization_url) {
        window.open(data.authorization_url, '_blank', 'noopener,noreferrer');
      }
    } catch (err) {
      setError(err.message || 'Unable to start OAuth flow');
    }
  }

  async function handleLoadPlaylists() {
    setLoading(true);
    setError('');
    setPreview(null);
    try {
      const data = await fetchProviderPlaylists(platform, authToken);
      const list = data.playlists || [];
      setProviderPlaylists(list);
      if (list.length > 0) setSelectedProviderPlaylist(list[0].id);
    } catch (err) {
      setError(err.message || 'Failed to load provider playlists');
    } finally {
      setLoading(false);
    }
  }

  async function handlePreview() {
    if (!selectedProviderPlaylist) return;
    setLoading(true);
    setError('');
    try {
      const data = await previewProviderPlaylist(
        platform,
        selectedProviderPlaylist,
        authToken,
        importCursor
      );
      setPreview(data);
    } catch (err) {
      setError(err.message || 'Preview failed');
    } finally {
      setLoading(false);
    }
  }

  async function handleImportPage() {
    if (!selectedProviderPlaylist) return;
    setLoading(true);
    setError('');
    try {
      const chosen = providerPlaylists.find((p) => p.id === selectedProviderPlaylist);
      const res = await importProviderPlaylistPage(
        platform,
        selectedProviderPlaylist,
        chosen?.title,
        authToken,
        importCursor
      );
      setResult(res);
      setImportedItems((prev) => [...prev, ...(res.items || [])]);
      setImportCursor(res.next_cursor || res.resume_cursor || '');
      onSynced?.();
    } catch (err) {
      if (err.payload?.resume_cursor) {
        setImportCursor(err.payload.resume_cursor);
        setResult(err.payload);
      }
      setError(err.message || 'Import failed');
    } finally {
      setLoading(false);
    }
  }

  async function handleExport(e) {
    e.preventDefault();
    if (!exportPlaylistId) return;
    setLoading(true);
    setError('');
    setResult(null);
    try {
      const res = await exportProviderPlaylist(
        platform,
        exportPlaylistId,
        exportApproved,
        authToken
      );
      setResult(res);
      onSynced?.();
    } catch (err) {
      setError(err.message || 'Export failed');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="sync-modal-title"
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/70 p-4"
    >
      <div className="w-full max-w-xl rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <h2 id="sync-modal-title" className="text-base font-semibold text-slate-100">
            Provider OAuth & Library Sync
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-xs text-slate-400 hover:text-slate-200"
          >
            Close
          </button>
        </div>

        <div className="mt-4 flex gap-2">
          <button
            type="button"
            onClick={() => {
              setMode('import');
              setResult(null);
              setError('');
            }}
            className={`flex-1 rounded-md py-1.5 text-xs font-semibold ${
              mode === 'import' ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-300'
            }`}
          >
            Resumable Import
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('export');
              setResult(null);
              setError('');
            }}
            className={`flex-1 rounded-md py-1.5 text-xs font-semibold ${
              mode === 'export' ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-300'
            }`}
          >
            Approved Export
          </button>
        </div>

        <div className="mt-4 space-y-3">
          <div className="flex items-end gap-2">
            <div className="flex-1">
              <label htmlFor="sync-platform" className="block text-xs font-medium text-slate-300">
                Provider
              </label>
              <select
                id="sync-platform"
                value={platform}
                onChange={(e) => {
                  setPlatform(e.target.value);
                  setProviderPlaylists([]);
                  setPreview(null);
                  setImportCursor('');
                }}
                className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
              >
                <option value="Spotify">Spotify</option>
                <option value="YouTube">YouTube</option>
                <option value="SoundCloud">SoundCloud</option>
              </select>
            </div>
            <button
              type="button"
              onClick={handleConnectProvider}
              disabled={!authToken || !isConfigured}
              className="rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-40"
            >
              {isConnected ? 'Reconnect Provider' : 'Connect Provider'}
            </button>
          </div>

          {!authToken && (
            <p className="text-xs text-amber-300">
              Sign in with a valid session token to connect providers and run server-side sync.
            </p>
          )}
          {!isConfigured && (
            <p className="text-xs text-slate-400">
              {platform} OAuth credentials are not configured on the server (`503 NOT_CONFIGURED`).
            </p>
          )}

          {mode === 'import' ? (
            <div className="space-y-3">
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={handleLoadPlaylists}
                  disabled={loading || !authToken}
                  className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  Load {platform} Playlists
                </button>
                {providerPlaylists.length > 0 && (
                  <select
                    aria-label="Provider playlist"
                    value={selectedProviderPlaylist}
                    onChange={(e) => {
                      setSelectedProviderPlaylist(e.target.value);
                      setImportCursor('');
                      setPreview(null);
                    }}
                    className="flex-1 rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                  >
                    {providerPlaylists.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.title} ({p.track_count} tracks)
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {selectedProviderPlaylist && (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={handlePreview}
                    disabled={loading}
                    className="rounded-md bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                  >
                    Preview Page
                  </button>
                  <button
                    type="button"
                    onClick={handleImportPage}
                    disabled={loading}
                    className="rounded-md bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    {importCursor ? 'Resume / Next Page' : 'Import Page'}
                  </button>
                </div>
              )}

              {preview && (
                <div className="rounded-md border border-slate-700 bg-slate-950 p-3 text-xs">
                  <div className="font-semibold text-slate-200">
                    Preview: {preview.matched_count} matched · {preview.unmatched_count} new
                  </div>
                  <ul className="mt-2 max-h-28 space-y-1 overflow-y-auto text-slate-400">
                    {(preview.items || []).map((it) => (
                      <li key={it.external_id} className="flex justify-between">
                        <span className="truncate">{it.title}</span>
                        <span className={it.matched ? 'text-emerald-400' : 'text-amber-300'}>
                          {it.matched ? 'Matched' : 'New'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          ) : (
            <form onSubmit={handleExport} className="space-y-3">
              <div>
                <label htmlFor="sync-playlist" className="block text-xs font-medium text-slate-300">
                  OmniStream Playlist to Export
                </label>
                <select
                  id="sync-playlist"
                  value={exportPlaylistId}
                  onChange={(e) => setExportPlaylistId(e.target.value)}
                  className="mt-1 w-full rounded-md border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
                >
                  {playlists.map((pl) => (
                    <option key={pl.playlist_id} value={pl.playlist_id}>
                      {pl.title} ({pl.track_count} tracks)
                    </option>
                  ))}
                </select>
              </div>

              <label className="flex items-center gap-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={exportApproved}
                  onChange={(e) => setExportApproved(e.target.checked)}
                />
                I approve creating/updating a private playlist on my connected {platform} account.
              </label>

              <button
                type="submit"
                disabled={loading || !exportApproved || !authToken}
                className="rounded-md bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {loading ? 'Exporting...' : 'Export Approved Playlist'}
              </button>
            </form>
          )}

          {error && (
            <div className="rounded-md border border-rose-800 bg-rose-950/40 p-3 text-xs text-rose-300">
              {error}
            </div>
          )}

          {result && (
            <div className="rounded-md border border-slate-700 bg-slate-950 p-3 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-200">Status: {result.status}</span>
                <span className="text-slate-400">Processed: {result.tracks_processed}</span>
              </div>
              {result.next_cursor && (
                <p className="mt-1 text-emerald-300">
                  More pages available (cursor: {result.next_cursor}). Click Resume / Next Page.
                </p>
              )}
              {result.unmatched_tracks?.length > 0 && (
                <p className="mt-1 text-amber-300">
                  Unmatched tracks skipped: {result.unmatched_tracks.map((t) => t.title).join(', ')}
                </p>
              )}
              {importedItems.length > 0 && mode === 'import' && (
                <div className="mt-2 max-h-24 overflow-y-auto text-slate-400">
                  {importedItems.map((it) => (
                    <div key={it.external_id}>
                      {it.title} — {it.outcome}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
