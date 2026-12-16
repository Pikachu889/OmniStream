import { useEffect, useRef, useState } from 'react';
import {
  exportProviderPlaylist,
  fetchMyConnections,
  fetchProviderPlaylists,
  fetchProviderStatus,
  fetchImportJobs,
  importProviderPlaylistPage,
  previewProviderPlaylist,
  resolveApiUrl,
  resumeImportJob,
  startProviderOAuth,
} from '../api';
import {
  apiErrorText,
  isProviderOAuthMessage,
  providerMessageOrigins,
} from '../lib/providerMessages';
import Dialog from './ui/Dialog';
import ProviderMark from './ui/ProviderMark';
import { CheckIcon, CloseIcon, RefreshIcon, SyncIcon } from './ui/Icons';
import { formatCount } from '../lib/format';

const PLATFORMS = ['Spotify', 'YouTube', 'SoundCloud'];

const OUTCOME_LABELS = {
  matched_existing: 'Already in library',
  matched_fuzzy: 'Matched',
  imported_new: 'Added',
  queued_for_review: 'Needs review',
  Success: 'Imported',
};

function outcomeLabel(outcome) {
  return OUTCOME_LABELS[outcome] || String(outcome || 'Updated').replace(/_/g, ' ');
}

function resultLabel(status) {
  const key = String(status || '').toLowerCase();
  if (key === 'success') return { text: 'Finished', tone: 'badge-ok' };
  if (key === 'partial_failure') return { text: 'Finished with some tracks skipped', tone: 'badge-demo' };
  if (key === 'rolled_back') return { text: 'No changes were made', tone: 'badge-demo' };
  return { text: status || 'Update', tone: 'badge-muted' };
}

export default function ImportExportModal({
  open,
  welcome = false,
  onClose,
  playlists,
  authToken,
  initialMode = 'import',
  initialExportPlaylistId = '',
  onSynced,
  onRequestSignIn,
}) {
  const [mode, setMode] = useState('import');
  const [platform, setPlatform] = useState('Spotify');
  const [providerStatus, setProviderStatus] = useState({});
  const [connections, setConnections] = useState([]);
  const [metaLoading, setMetaLoading] = useState(false);

  const [providerPlaylists, setProviderPlaylists] = useState([]);
  const [selectedProviderPlaylist, setSelectedProviderPlaylist] = useState('');
  const [preview, setPreview] = useState(null);
  const [importCursor, setImportCursor] = useState('');
  const [importedItems, setImportedItems] = useState([]);
  const [importedCount, setImportedCount] = useState(0);
  const [importJobKey, setImportJobKey] = useState('');
  const [importJobs, setImportJobs] = useState([]);

  const [exportPlaylistId, setExportPlaylistId] = useState(playlists[0]?.playlist_id || '');
  const [exportApproved, setExportApproved] = useState(false);

  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const oauthPopupRef = useRef(null);

  function providerErrorText(err, fallback) {
    return apiErrorText(err, fallback);
  }

  function newImportJobKey() {
    return window.crypto?.randomUUID?.() || `import-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  async function refreshImportJobs() {
    if (!authToken) return;
    try {
      const data = await fetchImportJobs(authToken);
      setImportJobs(data.jobs || []);
    } catch (err) {
      setError(providerErrorText(err, 'Import jobs could not be loaded.'));
    }
  }

  useEffect(() => {
    if (!open) {
      setPreview(null);
      setImportCursor('');
      setImportedItems([]);
      setImportedCount(0);
      setResult(null);
      setError('');
      setExportApproved(false);
      return undefined;
    }

    if (initialMode) {
      setMode(initialMode);
    }
    if (initialExportPlaylistId) {
      setExportPlaylistId(String(initialExportPlaylistId));
    }

    let cancelled = false;
    setMetaLoading(true);
    if (authToken) {
      fetchImportJobs(authToken)
        .then((data) => { if (!cancelled) setImportJobs(data.jobs || []); })
        .catch(() => {});
    }

    const statusPromise = fetchProviderStatus()
      .then((data) => {
        if (!cancelled) setProviderStatus(data.providers || {});
      })
      .catch(() => {});

    const connectionPromise = authToken
      ? fetchMyConnections(authToken)
          .then((data) => {
            if (!cancelled) setConnections(data.connections || []);
          })
          .catch(() => {})
      : Promise.resolve();

    Promise.allSettled([statusPromise, connectionPromise]).finally(() => {
      if (!cancelled) setMetaLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [open, authToken, initialMode, initialExportPlaylistId]);

  useEffect(() => {
    if (!open || !authToken) return undefined;
    const expectedOrigins = providerMessageOrigins(resolveApiUrl('/'), window.location.origin);
    const handleOAuthMessage = (event) => {
      if (!isProviderOAuthMessage(event, expectedOrigins)) return;
      if (oauthPopupRef.current && event.source && event.source !== oauthPopupRef.current) return;
      if (event.data.type === 'omnistream:provider-error') {
        setError(providerErrorText(event.data, `${event.data.platform} connection failed.`));
        return;
      }
      setError('');
      fetchMyConnections(authToken)
        .then((data) => setConnections(data.connections || []))
        .catch((err) => setError(providerErrorText(err, 'Connection completed, but its status could not be refreshed.')));
    };
    window.addEventListener('message', handleOAuthMessage);
    return () => window.removeEventListener('message', handleOAuthMessage);
  }, [open, authToken]);

  useEffect(() => {
    if (playlists.length === 0) {
      setExportPlaylistId('');
      return;
    }
    setExportPlaylistId((previous) => {
      const stillExists = playlists.some(
        (playlist) => String(playlist.playlist_id) === String(previous)
      );
      return stillExists ? previous : playlists[0].playlist_id;
    });
  }, [playlists]);

  const isConfigured = Boolean(providerStatus[platform]?.configured);
  const isConnected = connections.some((connection) => connection.platform_name === platform);
  const providerChecked = Boolean(providerStatus[platform]);

  async function handleConnectProvider() {
    setError('');
    setConnecting(true);
    try {
      const data = await startProviderOAuth(platform, mode, authToken);
      if (!data.authorization_url) {
        throw new Error('The provider did not return a sign-in link. Try again.');
      }
      const popup = window.open(data.authorization_url, '_blank');
      oauthPopupRef.current = popup;
      if (!popup) {
        setError('Your browser blocked the provider sign-in window. Allow pop-ups and try again.');
      }
    } catch (err) {
      setError(providerErrorText(err, 'The provider sign-in could not be started.'));
    } finally {
      setConnecting(false);
    }
  }

  async function handleRefreshConnection() {
    if (!authToken) return;
    setError('');
    try {
      const data = await fetchMyConnections(authToken);
      setConnections(data.connections || []);
    } catch (err) {
      setError(providerErrorText(err, 'Connections could not be refreshed.'));
    }
  }

  async function handleLoadPlaylists() {
    setLoading(true);
    setError('');
    setPreview(null);
    setResult(null);
    setImportedItems([]);
    setImportedCount(0);
    setImportCursor('');
    try {
      const data = await fetchProviderPlaylists(platform, authToken);
      const list = data.playlists || [];
      setProviderPlaylists(list);
      setSelectedProviderPlaylist(list[0]?.id || '');
      setImportJobKey(list.length ? newImportJobKey() : '');
    } catch (err) {
      setError(providerErrorText(err, 'Provider playlists could not be loaded.'));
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
      setError(providerErrorText(err, 'The preview could not be loaded.'));
    } finally {
      setLoading(false);
    }
  }

  async function handleImportPage() {
    if (!selectedProviderPlaylist) return;
    const remaining = Math.max(50 - importedCount, 0);
    if (!remaining) return;
    setLoading(true);
    setError('');
    try {
      const chosen = providerPlaylists.find(
        (playlist) => String(playlist.id) === String(selectedProviderPlaylist)
      );
      const res = await importProviderPlaylistPage(
        platform,
        selectedProviderPlaylist,
        chosen?.title,
        authToken,
        importCursor,
        remaining,
        importJobKey
      );
      setResult(res);
      setImportedCount((count) => count + (Number(res.tracks_processed) || 0));
      setImportedItems((previous) => [...previous, ...(res.items || [])]);
      setImportCursor(res.next_cursor || res.resume_cursor || '');
      await refreshImportJobs();
      onSynced?.();
    } catch (err) {
      if (err.payload?.resume_cursor) {
        setImportCursor(err.payload.resume_cursor);
        setResult(err.payload);
      }
      setError(providerErrorText(err, 'The import did not finish.'));
    } finally {
      setLoading(false);
    }
  }

  async function handleResumeJob(job) {
    setLoading(true);
    setError('');
    try {
      const res = await resumeImportJob(job.job_id, authToken);
      setResult(res);
      setImportedCount((count) => Math.min(50, count + (Number(res.tracks_processed) || 0)));
      setImportedItems((previous) => [...previous, ...(res.items || [])]);
      await refreshImportJobs();
      onSynced?.();
    } catch (err) {
      setError(providerErrorText(err, 'The import job could not be resumed.'));
      await refreshImportJobs();
    } finally {
      setLoading(false);
    }
  }

  async function handleExport(event) {
    event.preventDefault();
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
      setError(providerErrorText(err, 'The export did not finish.'));
    } finally {
      setLoading(false);
    }
  }

  function changeMode(nextMode) {
    setMode(nextMode);
    setPreview(null);
    setImportCursor('');
    setImportedItems([]);
    setImportedCount(0);
    setResult(null);
    setError('');
    setExportApproved(false);
  }

  function changePlatform(nextPlatform) {
    setPlatform(nextPlatform);
    setProviderPlaylists([]);
    setSelectedProviderPlaylist('');
    setImportJobKey('');
    setPreview(null);
    setImportCursor('');
    setImportedItems([]);
    setImportedCount(0);
    setResult(null);
    setError('');
  }

  const statusInfo = result ? resultLabel(result.status) : null;

  return (
    <Dialog open={open} onClose={onClose} labelledBy="sync-modal-title" wide>
      <div className="dialog-head">
        <div>
          <p className="dialog-kicker">{welcome ? 'Welcome to OmniStream' : 'Provider playlists'}</p>
          <h2 id="sync-modal-title" className="dialog-title">
            {welcome ? 'Build your unified library' : 'Import and export'}
          </h2>
        </div>
        <div className="flex items-center gap-2">
          {welcome && <button type="button" onClick={onClose} className="btn btn-ghost btn-sm">Skip for now</button>}
          <button type="button" onClick={onClose} className="icon-btn" aria-label="Close sync dialog">
            <CloseIcon width={15} height={15} />
          </button>
        </div>
      </div>

      <div className="dialog-grid">
        <aside className="dialog-aside">
          <span className="state-icon">
            <SyncIcon />
          </span>
          <h3 className="dialog-aside-title mt-3">{welcome ? 'Start with music you choose' : 'Move a playlist'}</h3>
          <p className="dialog-aside-text">
            {welcome
              ? 'Connect Spotify or YouTube, choose a source, review the first tracks, then import up to 50. You can skip this and return from Import any time.'
              : 'Import a playlist from a connected provider, or export an OmniStream playlist after reviewing it. Imports can resume if a provider limits requests.'}
          </p>
          {welcome && <p className="field-hint">Spotify offers saved tracks, recently played (with permission), and playlists. YouTube’s Data API does not expose watch history; choose one of your accessible playlists.</p>}
          <ul className="dialog-list">
            <li>
              <CheckIcon />
              Imports resume where they left off
            </li>
            <li>
              <CheckIcon />
              Unmatched tracks are reported, never invented
            </li>
            <li>
              <CheckIcon />
              Provider credentials stay with the provider
            </li>
          </ul>
        </aside>

        <div className="dialog-body">
          {!authToken && (
            <div className="alert alert-warn mb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>Sign in to connect a provider and sync playlists.</span>
                <button type="button" onClick={onRequestSignIn} className="btn btn-secondary btn-sm">
                  Sign in
                </button>
              </div>
            </div>
          )}

          <div className="segmented" role="group" aria-label="Sync direction">
            <button
              type="button"
              onClick={() => changeMode('import')}
              className="segment"
              aria-pressed={mode === 'import'}
            >
              Import
            </button>
            {!welcome && <button
              type="button"
              onClick={() => changeMode('export')}
              className="segment"
              aria-pressed={mode === 'export'}
            >
              Export
            </button>}
          </div>

          <div className="form-row mt-4">
            <label htmlFor="sync-platform" className="field-label">
              Provider
            </label>
            <select
              id="sync-platform"
              value={platform}
              onChange={(event) => changePlatform(event.target.value)}
              className="field"
            >
              {PLATFORMS.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>

          <div className="result-panel mt-3">
            <div className="result-panel-title">
              <ProviderMark platform={platform} />
              {metaLoading ? (
                <span className="text-muted">Checking provider…</span>
              ) : isConnected ? (
                <span className="badge badge-ok">Connected</span>
              ) : providerChecked && !isConfigured ? (
                <span className="badge badge-demo">Not configured</span>
              ) : (
                <span className="badge badge-muted">Not connected</span>
              )}
            </div>
            <p className="field-hint">
              {metaLoading
                ? 'Checking this provider’s availability.'
                : !providerChecked
                  ? 'Provider availability could not be checked.'
                  : !isConfigured
                    ? 'This provider is not configured on the server. Another provider may still work.'
                    : isConnected
                      ? `Your ${platform} account is connected for imports and approved exports.`
                      : `Connect your ${platform} account to browse and sync playlists.`}
            </p>
            <div className="flex flex-wrap gap-2 mt-2">
              <button
                type="button"
                onClick={handleConnectProvider}
                disabled={!authToken || !isConfigured || connecting || metaLoading}
                className="btn btn-secondary btn-sm"
              >
                {connecting && <span className="spinner" aria-hidden="true" />}
                {isConnected ? 'Reconnect' : 'Connect provider'}
              </button>
              {isConnected && (
                <button
                  type="button"
                  onClick={handleRefreshConnection}
                  className="btn btn-ghost btn-sm"
                >
                  <RefreshIcon width={13} height={13} />
                  Refresh status
                </button>
              )}
            </div>
          </div>

          {mode === 'import' ? (
            <div className="form-stack mt-4">
              <div className="flex flex-wrap items-end gap-2">
                <button
                  type="button"
                  onClick={handleLoadPlaylists}
                  disabled={loading || !authToken || (providerChecked && !isConfigured)}
                  className="btn btn-secondary"
                >
                  {loading && <span className="spinner" aria-hidden="true" />}
                  Load {platform} sources
                </button>
                {providerPlaylists.length > 0 && (
                  <div className="form-row min-w-0 flex-1">
                    <label htmlFor="provider-playlist" className="field-label">
                      Playlist to import
                    </label>
                    <select
                      id="provider-playlist"
                      value={selectedProviderPlaylist}
                      onChange={(event) => {
                        setSelectedProviderPlaylist(event.target.value);
                        setImportJobKey(newImportJobKey());
                        setImportCursor('');
                        setImportedItems([]);
                        setImportedCount(0);
                        setPreview(null);
                        setResult(null);
                      }}
                      className="field"
                    >
                      {providerPlaylists.map((playlist) => (
                        <option key={playlist.id} value={playlist.id}>
                          {playlist.title}
                          {typeof playlist.track_count === 'number'
                            ? ` (${formatCount(playlist.track_count)} tracks)`
                            : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {providerPlaylists.length === 0 && !loading && (
                <p className="field-hint">
                  Load this provider&apos;s available sources to choose what to bring over.
                </p>
              )}

              {selectedProviderPlaylist && (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={handlePreview}
                    disabled={loading}
                    className="btn btn-secondary"
                  >
                    Preview first page
                  </button>
                  <button
                    type="button"
                    onClick={handleImportPage}
                    disabled={loading || importedCount >= 50}
                    className="btn btn-primary"
                  >
                    {loading && <span className="spinner" aria-hidden="true" />}
                    {importedCount >= 50 ? '50-track limit reached' : importCursor ? 'Continue import' : 'Import page'}
                  </button>
                </div>
              )}

              {preview && (
                <div className="result-panel" role="status">
                  <p className="result-panel-title">
                    <span>Preview</span>
                    <span>
                      {formatCount(preview.matched_count)} matched ·{' '}
                      {formatCount(preview.unmatched_count)} new
                    </span>
                  </p>
                  <ul className="result-list">
                    {(preview.items || []).map((item) => (
                      <li key={item.external_id}>
                        <span>{item.title}</span>
                        <span className={item.matched ? 'text-ok' : 'text-demo'}>
                          {item.matched ? 'In library' : 'New'}
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="field-hint">
                    This is the first page. Importing saves the page and lets you
                    continue when you are ready.
                  </p>
                </div>
              )}
            </div>
          ) : (
            <form onSubmit={handleExport} className="form-stack mt-4">
              <div className="form-row">
                <label htmlFor="sync-playlist" className="field-label">
                  OmniStream playlist to export
                </label>
                <select
                  id="sync-playlist"
                  value={exportPlaylistId}
                  onChange={(event) => setExportPlaylistId(event.target.value)}
                  className="field"
                  disabled={playlists.length === 0}
                >
                  {playlists.length === 0 ? (
                    <option value="">No playlists available</option>
                  ) : (
                    playlists.map((playlist) => (
                      <option key={playlist.playlist_id} value={playlist.playlist_id}>
                        {playlist.title} ({formatCount(playlist.track_count)} tracks)
                      </option>
                    ))
                  )}
                </select>
                {playlists.length === 0 && (
                  <p className="field-hint">
                    Save a playlist or make a blend first, then return here to
                    export it.
                  </p>
                )}
              </div>

              <label className="check-row">
                <input
                  type="checkbox"
                  checked={exportApproved}
                  onChange={(event) => setExportApproved(event.target.checked)}
                />
                <span>
                  I approve creating or updating a private playlist on my
                  connected {platform} account.
                </span>
              </label>

              <div className="form-actions">
                <button
                  type="submit"
                  disabled={loading || !exportApproved || !authToken || !exportPlaylistId}
                  className="btn btn-primary"
                >
                  {loading && <span className="spinner" aria-hidden="true" />}
                  {loading ? 'Exporting…' : 'Export approved playlist'}
                </button>
              </div>
            </form>
          )}

          {mode === 'import' && authToken && importJobs.length > 0 && (
            <div className="result-panel mt-3">
              <div className="result-panel-title">
                <span>Recent import jobs</span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={refreshImportJobs}>Refresh</button>
              </div>
              <ul className="result-list">
                {importJobs.filter((job) => job.status !== 'Completed').map((job) => (
                  <li key={job.job_id} className="items-center gap-2">
                    <span className="min-w-0">
                      {job.platform} · {job.external_playlist_id}
                      <span className="field-hint block">
                        {job.status.replace(/_/g, ' ')} · {formatCount(job.tracks_processed)} processed · {formatCount(job.imported_count)} imported · {formatCount(job.matched_count)} matched · {formatCount(job.duplicate_count)} duplicates · {formatCount(job.skipped_count)} skipped · {formatCount(job.review_queued_count)} for review
                      </span>
                      {job.last_error && <span className="field-hint block text-demo">{job.last_error}</span>}
                    </span>
                    <button type="button" className="btn btn-secondary btn-sm" disabled={loading} onClick={() => handleResumeJob(job)}>
                      Resume
                    </button>
                  </li>
                ))}
              </ul>
              {!importJobs.some((job) => job.status !== 'Completed') && <p className="field-hint">No paused or unfinished imports.</p>}
            </div>
          )}

          {error && (
            <div role="alert" className="alert alert-error mt-3">
              {error}
            </div>
          )}

          {result && (
            <div className="result-panel mt-3" role="status">
              <div className="result-panel-title">
                <span>{statusInfo?.text}</span>
                <span className={`badge ${statusInfo?.tone || 'badge-muted'}`}>
                  {formatCount(result.tracks_processed)} tracks processed
                </span>
              </div>
              {mode === 'import' && result.imported_count !== undefined && (
                <p className="field-hint">
                  Imported {formatCount(result.imported_count)} · matched {formatCount(result.matched_count)} · duplicates {formatCount(result.duplicate_count)} · skipped {formatCount(result.skipped_count)} · queued for review {formatCount(result.review_queued_count)}
                </p>
              )}
              {result.error_message && (
                <p className="field-hint">{result.error_message}</p>
              )}
              {result.next_cursor && (
                <p className="field-hint">
                  More pages are ready. Continue when you want to bring in the
                  rest.
                </p>
              )}
              {result.unmatched_tracks?.length > 0 && (
                <div className="field-hint">
                  <p>Some tracks could not be matched and were left out:</p>
                  <ul className="result-list">
                    {result.unmatched_tracks.map((track, index) => (
                      <li key={`${track.title}-${index}`}>
                        <span>{track.title || 'Untitled track'}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {mode === 'import' && importedItems.length > 0 && (
                <ul className="result-list">
                  {importedItems.map((item, index) => (
                    <li key={`${item.external_id}-${index}`}>
                      <span>{item.title || 'Untitled track'}</span>
                      <span>{outcomeLabel(item.outcome)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <p className="field-hint mt-3">
            Provider playback and account access remain with the provider.
            OmniStream only stores the playlist data you choose to sync.
          </p>
        </div>
      </div>
    </Dialog>
  );
}
