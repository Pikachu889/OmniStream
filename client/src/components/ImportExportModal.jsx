import { useEffect, useRef, useState } from 'react';
import {
  applyImportDurationRepairs,
  exportProviderPlaylist,
  fetchMyConnections,
  fetchProviderPlaylists,
  fetchProviderStatus,
  fetchImportJobs,
  fetchImportDurationRepairs,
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
import { CheckIcon, CloseIcon, ExternalIcon, RefreshIcon, SyncIcon } from './ui/Icons';
import { formatCount } from '../lib/format';

const IMPORT_PLATFORMS = ['Spotify', 'YouTube', 'SoundCloud'];
const EXPORT_PLATFORMS = ['Spotify', 'YouTube'];
const AUTH_RECOVERY_CODES = new Set([
  'MISSING_SCOPE',
  'TOKEN_EXPIRED',
  'NOT_CONNECTED',
  'OAUTH_ERROR',
]);

const FAILED_CODE_LABELS = {
  RATE_LIMITED: 'Rate limited',
  MISSING_SCOPE: 'Missing permission',
  TOKEN_EXPIRED: 'Sign-in expired',
  NOT_FOUND: 'Not found on provider',
  FORBIDDEN: 'Permission denied',
  INVALID_URI: 'Unsupported track',
  DUPLICATE: 'Duplicate entry',
  UPSTREAM_ERROR: 'Provider error',
  NETWORK_ERROR: 'Network error',
  TIMEOUT: 'Request timed out',
};

function failedReasonLabel(code) {
  if (!code) return 'Could not be added';
  return FAILED_CODE_LABELS[code] || String(code).replace(/_/g, ' ').toLowerCase();
}

function isSafeExportUrl(url) {
  if (typeof url !== 'string') return false;
  return (
    url.startsWith('https://open.spotify.com/') ||
    url.startsWith('https://www.youtube.com/')
  );
}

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

function resultLabel(status, isExport = false) {
  const key = String(status || '').toLowerCase();
  if (key === 'success') return { text: isExport ? 'Export complete' : 'Finished', tone: 'badge-ok' };
  if (key === 'partial_failure') {
    return {
      text: isExport ? 'Partially exported' : 'Finished with some tracks skipped',
      tone: 'badge-demo',
    };
  }
  if (key === 'rolled_back') return { text: 'No changes were made', tone: 'badge-demo' };
  return { text: status || 'Update', tone: 'badge-muted' };
}

export default function ImportExportModal({
  open,
  welcome = false,
  onClose,
  playlists,
  currentUserId = null,
  authToken,
  initialMode = 'import',
  initialPlatform = '',
  initialExportPlaylistId = '',
  checkImportDurations = false,
  onDurationsRepaired,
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

  const ownedPlaylists = (playlists || []).filter(
    (playlist) =>
      playlist.user_permission === 'Owner' ||
      (currentUserId != null && Number(playlist.owner_id) === Number(currentUserId))
  );

  const [exportPlaylistId, setExportPlaylistId] = useState(ownedPlaylists[0]?.playlist_id || '');
  const [exportApproved, setExportApproved] = useState(false);

  const [loading, setLoading] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [authRecovery, setAuthRecovery] = useState(null);
  const oauthPopupRef = useRef(null);
  const repairRequestRef = useRef(null);
  const [repairBatch, setRepairBatch] = useState(null);
  const [repairCursor, setRepairCursor] = useState(0);
  const [repairBusy, setRepairBusy] = useState(false);
  const [repairNotice, setRepairNotice] = useState('');
  const [repairDismissed, setRepairDismissed] = useState(false);

  useEffect(() => {
    setRepairCursor(0);
    setRepairNotice('');
    setRepairDismissed(false);
    setRepairBusy(false);
  }, [open, authToken, checkImportDurations]);

  useEffect(() => {
    setRepairBatch(null);
    if (!open || !authToken || !checkImportDurations) return undefined;
    const controller = new AbortController();
    repairRequestRef.current = controller;
    fetchImportDurationRepairs(repairCursor, authToken, controller.signal)
      .then((batch) => {
        if (!controller.signal.aborted) setRepairBatch(batch);
      })
      .catch(() => {
        if (!controller.signal.aborted) setRepairNotice('Could not check imported track lengths.');
      });
    return () => controller.abort();
  }, [open, authToken, checkImportDurations, repairCursor]);

  async function confirmDurationRepair() {
    const ids = repairBatch?.tracks?.map((track) => track.master_track_id);
    const signal = repairRequestRef.current?.signal;
    if (!ids?.length || !signal || signal.aborted || repairBusy) return;
    setRepairBusy(true);
    setRepairNotice('');
    try {
      const response = await applyImportDurationRepairs(ids, authToken, signal);
      if (signal.aborted) return;
      setRepairNotice(`Updated ${response.updated} track lengths. ${response.skipped} left unchanged.`);
      if (response.updated) onDurationsRepaired?.();
      const nextCursor = repairBatch.next_after_id;
      setRepairBatch(null);
      if (nextCursor) setRepairCursor(nextCursor);
    } catch (error) {
      if (!signal.aborted) setRepairNotice(apiErrorText(error));
    } finally {
      if (!signal.aborted) setRepairBusy(false);
    }
  }

  function captureAuthRecovery(err) {
    if (err?.code && AUTH_RECOVERY_CODES.has(err.code)) {
      setAuthRecovery({
        code: err.code,
        platform,
        message: err.message || `${platform} needs to be reconnected.`,
        recovery: err.recovery || '',
      });
    } else {
      setAuthRecovery(null);
    }
  }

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
      setAuthRecovery(null);
      setExportApproved(false);
      return undefined;
    }

    if (initialMode) {
      setMode(initialMode);
      if (initialMode === 'export') {
        setPlatform((prev) => (prev === 'SoundCloud' ? 'Spotify' : prev));
      }
    }
    if (initialExportPlaylistId) {
      setExportPlaylistId(String(initialExportPlaylistId));
    }
    if (initialPlatform) setPlatform(initialPlatform);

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
  }, [open, authToken, initialMode, initialExportPlaylistId, initialPlatform]);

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
      setAuthRecovery(null);
      fetchMyConnections(authToken)
        .then((data) => setConnections(data.connections || []))
        .catch((err) => setError(providerErrorText(err, 'Connection completed, but its status could not be refreshed.')));
    };
    window.addEventListener('message', handleOAuthMessage);
    return () => window.removeEventListener('message', handleOAuthMessage);
  }, [open, authToken]);

  useEffect(() => {
    if (ownedPlaylists.length === 0) {
      setExportPlaylistId('');
      return;
    }
    setExportPlaylistId((previous) => {
      const stillExists = ownedPlaylists.some(
        (playlist) => String(playlist.playlist_id) === String(previous)
      );
      return stillExists ? previous : ownedPlaylists[0].playlist_id;
    });
  }, [playlists, currentUserId]);

  const availablePlatforms = mode === 'export' ? EXPORT_PLATFORMS : IMPORT_PLATFORMS;
  const isConfigured = Boolean(providerStatus[platform]?.configured);
  const isConnected = connections.some((connection) => connection.platform_name === platform);
  const providerChecked = Boolean(providerStatus[platform]);

  async function handleConnectProvider(targetAction = mode) {
    setError('');
    setConnecting(true);
    try {
      const data = await startProviderOAuth(platform, targetAction, authToken);
      if (!data.authorization_url) {
        throw new Error('The provider did not return a sign-in link. Try again.');
      }
      const popup = window.open(data.authorization_url, '_blank');
      oauthPopupRef.current = popup;
      if (!popup) {
        setError('Your browser blocked the provider sign-in window. Allow pop-ups and try again.');
      }
    } catch (err) {
      captureAuthRecovery(err);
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
    setAuthRecovery(null);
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
      captureAuthRecovery(err);
      setError(providerErrorText(err, 'Provider playlists could not be loaded.'));
    } finally {
      setLoading(false);
    }
  }

  async function handlePreview() {
    if (!selectedProviderPlaylist) return;
    setLoading(true);
    setError('');
    setAuthRecovery(null);
    try {
      const data = await previewProviderPlaylist(
        platform,
        selectedProviderPlaylist,
        authToken,
        importCursor
      );
      setPreview(data);
    } catch (err) {
      captureAuthRecovery(err);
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
    setAuthRecovery(null);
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
      onSynced?.(res);
    } catch (err) {
      captureAuthRecovery(err);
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
      onSynced?.(res);
    } catch (err) {
      setError(providerErrorText(err, 'The import job could not be resumed.'));
      await refreshImportJobs();
    } finally {
      setLoading(false);
    }
  }

  async function handleExport(event) {
    event.preventDefault();
    if (!exportPlaylistId || exportApproved !== true) return;
    if (!ownedPlaylists.some((playlist) => String(playlist.playlist_id) === String(exportPlaylistId))) {
      setError('You can only export playlists that you own.');
      return;
    }
    setLoading(true);
    setError('');
    setAuthRecovery(null);
    setResult(null);
    try {
      const res = await exportProviderPlaylist(
        platform,
        exportPlaylistId,
        true,
        authToken
      );
      setResult(res);
      onSynced?.(res);
    } catch (err) {
      captureAuthRecovery(err);
      setError(providerErrorText(err, 'The export did not finish.'));
    } finally {
      setLoading(false);
    }
  }

  function changeMode(nextMode) {
    setMode(nextMode);
    if (nextMode === 'export' && platform === 'SoundCloud') {
      setPlatform('Spotify');
      setProviderPlaylists([]);
      setSelectedProviderPlaylist('');
      setImportJobKey('');
    }
    setPreview(null);
    setImportCursor('');
    setImportedItems([]);
    setImportedCount(0);
    setResult(null);
    setError('');
    setAuthRecovery(null);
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
    setAuthRecovery(null);
  }

  const statusInfo = result ? resultLabel(result.status, mode === 'export') : null;
  const exportUrlValid =
    mode === 'export' &&
    result &&
    (result.status === 'Success' || result.status === 'Partial_Failure') &&
    isSafeExportUrl(result.external_playlist_url);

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

      {!repairDismissed && repairBatch?.tracks?.length > 0 && (
        <section className="dialog-aside mb-4" aria-labelledby="import-duration-repair-title">
          <h3 id="import-duration-repair-title" className="dialog-aside-title">Fix imported track lengths?</h3>
          <p className="dialog-aside-text">
            {repairBatch.tracks.length} tracks in your imported playlists show 0:01{repairBatch.next_after_id ? ' in this batch' : ''}.
            Check with their providers and update the lengths they report.
          </p>
          <div className="flex flex-wrap gap-2 mt-3">
            <button type="button" className="btn btn-secondary btn-sm" onClick={confirmDurationRepair} disabled={repairBusy}>
              {repairBusy ? 'Checking providers…' : 'Fix track lengths'}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRepairDismissed(true)} disabled={repairBusy}>
              Not now
            </button>
          </div>
        </section>
      )}
      {repairNotice && <p className="field-hint mb-3" role="status">{repairNotice}</p>}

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
              {availablePlatforms.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
            {mode === 'export' && (
              <p className="field-hint">
                Playlist export supports Spotify and YouTube. SoundCloud remains available in Import mode.
              </p>
            )}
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
          <div className="form-row mt-4">
            <label htmlFor="sync-playlist" className="field-label">
              OmniStream playlist to export
            </label>
            <select
              id="sync-playlist"
              value={exportPlaylistId}
              onChange={(event) => setExportPlaylistId(event.target.value)}
              className="field"
              disabled={ownedPlaylists.length === 0}
            >
              {ownedPlaylists.length === 0 ? (
                <option value="">No owned playlists available</option>
              ) : (
                ownedPlaylists.map((playlist) => (
                  <option key={playlist.playlist_id} value={playlist.playlist_id}>
                    {playlist.title} ({formatCount(playlist.track_count)} tracks)
                  </option>
                ))
              )}
            </select>
            {ownedPlaylists.length === 0 && (
              <p className="field-hint">
                You don&apos;t own any playlists yet. Create a playlist first, then return here to export it.
              </p>
            )}
          </div>

          <label className="check-row">
            <input
              type="checkbox"
              checked={exportApproved === true}
              onChange={(event) => setExportApproved(event.target.checked === true)}
            />
            <span>
              I approve creating or updating a private playlist on my
              connected {platform} account.
            </span>
          </label>

          {!isConnected && authToken && !metaLoading && isConfigured && (
            <p className="field-hint">
              Connect your {platform} account above before exporting.
            </p>
          )}

          <div className="form-actions">
            <button
              type="submit"
              disabled={
                loading ||
                exportApproved !== true ||
                !authToken ||
                !exportPlaylistId ||
                ownedPlaylists.length === 0 ||
                !isConnected ||
                !isConfigured
              }
              aria-busy={loading || undefined}
              className="btn btn-primary"
            >
              <span className="cta-stable-label">
                <span className={`cta-stable-slot ${loading ? 'is-hidden' : ''}`.trim()} aria-hidden={loading}>
                  Export approved playlist
                </span>
                <span className={`cta-stable-slot ${loading ? '' : 'is-hidden'}`.trim()} aria-hidden={!loading}>
                  {loading && <span className="spinner" aria-hidden="true" />}
                  <span>Exporting…</span>
                </span>
              </span>
            </button>
          </div>

          {mode === 'export' && loading && (
            <div className="export-progress-wrap" role="status" aria-live="polite">
              <progress
                className="export-progress-indeterminate"
                aria-label={`Exporting playlist to ${platform}`}
              />
              <p className="field-hint">
                Exporting playlist to {platform}… Waiting for {platform} to finish.
              </p>
            </div>
          )}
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

          {authRecovery && (
            <div role="alert" className="alert alert-warn mt-3">
              <div className="flex flex-col gap-2">
                <p>
                  <strong>{authRecovery.platform} authorization needed:</strong>{' '}
                  {authRecovery.message}
                  {authRecovery.recovery ? ` ${authRecovery.recovery}` : ''}
                </p>
                <div>
                  <button
                    type="button"
                    onClick={() => handleConnectProvider(mode === 'export' ? 'export' : 'import')}
                    disabled={!authToken || !isConfigured || connecting}
                    className="btn btn-secondary btn-sm"
                  >
                    {connecting && <span className="spinner" aria-hidden="true" />}
                    {mode === 'export'
                      ? `Reconnect ${authRecovery.platform} for export`
                      : `Reconnect ${authRecovery.platform}`}
                  </button>
                </div>
              </div>
            </div>
          )}

          {error && !authRecovery && (
            <div role="alert" className="alert alert-error mt-3">
              {error}
            </div>
          )}

          {result && (
            <div className="result-panel mt-3" role="status">
              <div className="result-panel-title">
                <span>{statusInfo?.text}</span>
                <span className={`badge ${statusInfo?.tone || 'badge-muted'}`}>
                  {mode === 'export' && typeof result.total_count === 'number'
                    ? `${formatCount(result.tracks_processed)} / ${formatCount(result.total_count)} exported`
                    : `${formatCount(result.tracks_processed)} tracks processed`}
                </span>
              </div>

              {mode === 'export' && (
                <div className="form-stack mt-2">
                  {typeof result.total_count === 'number' && (
                    <p className="field-hint">
                      Exported {formatCount(result.tracks_processed)} of {formatCount(result.total_count)} tracks
                      {typeof result.attempted_count === 'number' && result.attempted_count !== result.total_count
                        ? ` (${formatCount(result.attempted_count)} attempted)`
                        : ''}
                      {result.status === 'Partial_Failure' && Number(result.tracks_processed) === 0
                        ? ' — the destination playlist was created, but no tracks could be added yet.'
                        : '.'}
                    </p>
                  )}

                  {Number(result.deferred_count) > 0 && (
                    <p className="field-hint">
                      Tracks left unattempted when the export stopped: {formatCount(result.deferred_count)}.
                    </p>
                  )}

                  {result.rate_limited && (
                    <div className="alert alert-warn">
                      {platform} rate limited this export.
                      {Number(result.retry_after_seconds) > 0
                        ? ` Wait about ${Math.ceil(Number(result.retry_after_seconds))} seconds before trying again.`
                        : ' Wait briefly before trying again.'}
                    </div>
                  )}

                  {result.failed_tracks?.some(({ code }) => code === 'TOKEN_EXPIRED' || code === 'MISSING_SCOPE') && (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => handleConnectProvider('export')}>
                      Reconnect {platform}
                    </button>
                  )}

                  {exportUrlValid && (
                    <div>
                      <a
                        href={result.external_playlist_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn btn-secondary btn-sm"
                      >
                        Open playlist on {platform}
                        <ExternalIcon />
                      </a>
                    </div>
                  )}
                </div>
              )}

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
                      <li key={`${track.master_track_id || track.title}-${index}`}>
                        <span>{track.title || 'Untitled track'}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {mode === 'export' && result.failed_tracks?.length > 0 && (
                <div className="field-hint">
                  <p>Some matched tracks failed to write to {platform}:</p>
                  <ul className="result-list">
                    {result.failed_tracks.map((track, index) => (
                      <li key={`${track.master_track_id || track.title}-${index}`}>
                        <span>{track.title || 'Untitled track'}</span>
                        <span className="text-demo">{failedReasonLabel(track.code)}</span>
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
