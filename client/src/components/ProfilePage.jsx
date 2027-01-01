import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import {
  confirmEmailChange,
  deleteMyAvatar,
  fetchCanonicalListens,
  fetchListeningSummary,
  fetchMyAvatar,
  fetchMyProfile,
  importSpotifyExtendedHistory,
  requestEmailChange,
  setSpotifyHistorySync,
  updateMyProfile,
  uploadMyAvatar,
  validateSpotifyHistoryFile,
} from '../api';
import { displayArtists, formatBytes, formatCount, formatMilliseconds } from '../lib/format';
import {
  clearCorrectedFieldError,
  deriveUploadProgressState,
  normalizeSixDigitCode,
  validateEmailChangeCode,
  validateEmailChangeRequest,
} from '../lib/formValidation';
import AccountDataPanel, { RemoveListeningHistory } from './AccountDataModal';
import ListeningAtlasView from './ListeningAtlasView';
import MilestonesPanel from './MilestonesPanel';
import DisclosureAccordion from './ui/DisclosureAccordion';
import { EyeIcon } from './ui/Icons';
import { measureIndicatorRect, shouldAnimateIndicator } from '../lib/travelingIndicator';

const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const AVATAR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const SECTIONS = [
  ['profile', 'Profile'],
  ['stats', 'Listen stats'],
  ['import-json', 'Import JSON'],
  ['milestones', 'Milestones'],
  ['atlas', 'Atlas'],
  ['data', 'Privacy & data'],
];
const PROVENANCE = {
  app: 'OmniStream',
  spotify_recent: 'Spotify API',
  spotify_extended: 'Spotify JSON',
};
const SYNC_STATUS = {
  disabled: 'Off',
  active: 'Active',
  paused_rate_limit: 'Paused by Spotify rate limit',
  reconnect_required: 'Reconnect required',
  error: 'Sync error',
  feature_disabled: 'Unavailable on this server',
};
const HISTORY_METRICS = [
  ['plays', 'Plays'],
  ['distinct_songs', 'Distinct songs'],
  ['listened_ms', 'Measured listening time'],
];
const timestamp = (value) => value ? new Date(value).toLocaleString() : '—';
const knownTime = (ms) => ms == null ? 'Time not reported' : formatMilliseconds(ms);
const metricValue = (row, key) => key === 'listened_ms'
  ? (row.plays_with_known_time ? knownTime(row[key]) : '—')
  : formatCount(row[key]);
const hasIncompleteTime = (row) => Number(row?.plays_with_known_time) < Number(row?.plays);

function SpotifySync({ status, busy, onToggle, onConnect }) {
  const reduceMotion = useReducedMotion();
  const [togglePulse, setTogglePulse] = useState(0);

  useEffect(() => {
    if (reduceMotion) setTogglePulse(0);
  }, [reduceMotion]);

  return (
    <section className="result-panel form-stack">
      <h3 className="result-panel-title">Spotify Recently Played sync</h3>
      <p className="field-hint">Turn on sync to let OmniStream periodically import recently played Spotify tracks from your connected account.</p>
      <label className="check-row spotify-switch-row">
        <span className="switch-control">
          <input
            type="checkbox"
            role="switch"
            className="switch-input"
            checked={status.enabled}
            disabled={busy}
            onChange={(event) => {
              if (!reduceMotion) setTogglePulse((n) => n + 1);
              onToggle(event.target.checked);
            }}
          />
          <span
            className={`switch-track${status.enabled ? ' is-checked' : ''}${busy ? ' is-disabled' : ''}`}
            aria-hidden="true"
          >
            <span
              key={`switch-thumb-${togglePulse}`}
              className={`switch-thumb${togglePulse > 0 && !reduceMotion ? ' is-squashing' : ''}`}
              onAnimationEnd={() => setTogglePulse(0)}
            />
          </span>
        </span>
        <span>Sync Spotify Recently Played</span>
      </label>
      <p role="status"><strong>{SYNC_STATUS[status.status] || 'Status unavailable'}</strong>{busy ? ' · Updating…' : ''}</p>
      <dl className="listening-details">
        <div><dt>Sync feature</dt><dd>{status.feature_enabled ? 'Available' : 'Disabled by server'}</dd></div>
        <div><dt>Spotify account</dt><dd>{status.connected ? 'Connected' : 'Disconnected'}</dd></div>
        <div><dt>Recently Played permission</dt><dd>{status.has_required_scope ? 'Granted' : 'Missing'}</dd></div>
        <div><dt>Coverage started</dt><dd>{timestamp(status.coverage_started_at)}</dd></div>
        <div><dt>Last successful sync</dt><dd>{timestamp(status.last_success_at)}</dd></div>
        <div><dt>Next scheduled sync</dt><dd>{timestamp(status.next_poll_at)}</dd></div>
        <div><dt>Coverage</dt><dd>{status.coverage_gap ? 'There may be missing plays between syncs' : 'No gap reported'}</dd></div>
        {status.last_error && <div><dt>Last error</dt><dd>{status.last_error.message || String(status.last_error)}</dd></div>}
      </dl>
      {!status.feature_enabled && <p className="field-hint">Your OmniStream operator can enable Spotify history sync on this server.</p>}
      {(!status.connected || !status.has_required_scope || status.reconnect_required) && (
        <div>
          <p className="field-hint">Connect or reconnect Spotify and grant Recently Played access to start syncing.</p>
          <button type="button" className="btn btn-secondary btn-sm mt-2" onClick={onConnect}>{status.connected ? 'Reconnect Spotify' : 'Connect Spotify'}</button>
        </div>
      )}
    </section>
  );
}

function ListenStats({ token, onPlayTrack, onOpenProviderSync, connectionsRevision }) {
  const [summary, setSummary] = useState(null);
  const [summaryError, setSummaryError] = useState('');
  const [summaryRevision, setSummaryRevision] = useState(0);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState('');
  const [provider, setProvider] = useState('');
  const [provenance, setProvenance] = useState('');
  const [notes, setNotes] = useState([]);
  const [cursor, setCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState('');
  const listRequest = useRef(null);
  const syncRequest = useRef(null);
  const filters = JSON.stringify([provider, provenance]);
  const filterRef = useRef(filters);
  filterRef.current = filters;

  useEffect(() => {
    const controller = new AbortController();
    setSummaryError('');
    fetchListeningSummary(token, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setSummary(data); })
      .catch((err) => { if (!controller.signal.aborted) setSummaryError(err.message); });
    return () => controller.abort();
  }, [token, summaryRevision, connectionsRevision]);

  useEffect(() => {
    setSyncBusy(false);
    setSyncError('');
    return () => {
      const controller = syncRequest.current;
      syncRequest.current = null;
      controller?.abort();
    };
  }, [token]);

  useEffect(() => {
    setNotes([]);
    setCursor(null);
    loadListens();
    return () => listRequest.current?.abort();
  }, [token, filters]);

  async function loadListens(nextCursor) {
    listRequest.current?.abort();
    const controller = new AbortController();
    listRequest.current = controller;
    const current = () => !controller.signal.aborted && filterRef.current === filters;
    setLoading(true);
    setListError('');
    try {
      const data = await fetchCanonicalListens(token, { provider, provenance, cursor: nextCursor, limit: 30 }, controller.signal);
      if (!current()) return;
      setNotes((previous) => nextCursor
        ? [...new Map([...previous, ...data.tracks].map((row) => [row.id, row])).values()]
        : data.tracks);
      setCursor(data.next_cursor);
    } catch (err) {
      if (current()) setListError(err.message || 'Listens could not be loaded.');
    } finally {
      if (current()) setLoading(false);
    }
  }

  async function toggleSync(enabled) {
    if (syncRequest.current) return;
    const controller = new AbortController();
    syncRequest.current = controller;
    setSyncBusy(true);
    setSyncError('');
    try {
      const result = await setSpotifyHistorySync(enabled, token, controller.signal);
      if (!controller.signal.aborted) setSummary((current) => ({ ...current, spotify_sync: result.spotify_sync }));
    } catch (err) {
      if (controller.signal.aborted) return;
      setSyncError(err.message || 'Spotify sync could not be updated.');
      if (err.payload?.spotify_sync) {
        setSummary((current) => ({ ...current, spotify_sync: err.payload.spotify_sync }));
      }
    } finally {
      if (syncRequest.current === controller) {
        syncRequest.current = null;
        setSyncBusy(false);
      }
    }
  }

  return (
    <div className="profile-section">
      <div className="profile-section-head">
        <h2>Listen stats</h2>
        <p>See recorded plays across OmniStream and your imported listening history.</p>
      </div>
      {!summary && !summaryError && <p className="field-hint" role="status">Loading listening summary…</p>}
      {summaryError && (
        <div className="alert alert-error" role="alert">
          {summaryError} <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSummaryRevision((value) => value + 1)}>Retry summary</button>
        </div>
      )}
      {summary && (() => {
        const summedProviderDistinct = summary.providers.reduce((sum, row) => sum + (Number(row.distinct_songs) || 0), 0);
        const hasDistinctOverlap = summedProviderDistinct > (Number(summary.total.distinct_songs) || 0);
        const totalIncomplete = hasIncompleteTime(summary.total);
        const anyProviderIncomplete = summary.providers.some(hasIncompleteTime);
        return (
          <>
            <dl className="listening-kpis">
              {HISTORY_METRICS.map(([key, name]) => (
                <div key={key}>
                  <dt>{name}</dt>
                  <dd>
                    {metricValue(summary.total, key)}
                    {key === 'listened_ms' && totalIncomplete && (
                      <span className="kpi-coverage-detail block">
                        Known for {formatCount(summary.total.plays_with_known_time)} of {formatCount(summary.total.plays)} plays
                      </span>
                    )}
                  </dd>
                </div>
              ))}
            </dl>
            {hasDistinctOverlap && (
              <p className="field-hint">
                Some songs were played on more than one provider, so the combined total ({formatCount(summary.total.distinct_songs)} distinct songs) is lower than the sum across provider rows ({formatCount(summedProviderDistinct)}).
              </p>
            )}
            {totalIncomplete && (
              <p className="field-hint">
                Some plays have no reported duration. Measured listening time includes only the {formatCount(summary.total.plays_with_known_time)} of {formatCount(summary.total.plays)} plays with a reported duration.
              </p>
            )}
            {summary.providers.length > 0 && (
              <div className="listening-table" tabIndex={0} role="region" aria-label="Scroll per-provider listening stats">
                <table>
                  <caption>Listening by provider</caption>
                  <thead>
                    <tr>
                      <th scope="col">Provider</th>
                      {HISTORY_METRICS.map(([key, name]) => <th scope="col" key={key}>{name}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {summary.providers.map((row) => (
                      <tr key={row.provider}>
                        <th scope="row">{row.provider}</th>
                        {HISTORY_METRICS.map(([key]) => (
                          <td key={key}>
                            {metricValue(row, key)}
                            {key === 'listened_ms' && hasIncompleteTime(row) && (
                              <span className="table-coverage-detail block">
                                {formatCount(row.plays_with_known_time)} / {formatCount(row.plays)} with known time
                              </span>
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {anyProviderIncomplete && (
                  <p className="field-hint mt-1.5">
                    Coverage details appear on rows where some plays are missing duration telemetry.
                  </p>
                )}
              </div>
            )}
            <SpotifySync status={summary.spotify_sync} busy={syncBusy} onToggle={toggleSync} onConnect={onOpenProviderSync} />
            {syncError && <p className="alert alert-error" role="alert">{syncError}</p>}
            <DisclosureAccordion title="Source coverage" className="result-panel" defaultOpen={false}>
              <dl className="listening-details">
                {Object.entries(PROVENANCE).map(([key, name]) => {
                  const coverage = summary.source_coverage[key];
                  const plays = typeof coverage === 'number' ? coverage : coverage?.plays ?? coverage?.count;
                  const description = typeof coverage === 'string' ? coverage : coverage?.description;
                  return <div key={key}><dt>{name}</dt><dd>{description || (plays != null ? `${formatCount(plays)} plays` : 'Coverage not reported')}</dd></div>;
                })}
              </dl>
              <p className="field-hint mt-2">{typeof summary.source_coverage.youtube === 'string' ? summary.source_coverage.youtube : 'The YouTube Data API does not expose watch history. YouTube plays recorded in OmniStream can appear here.'}</p>
            </DisclosureAccordion>
          </>
        );
      })()}
      <section className="result-panel form-stack">
        <h3 className="result-panel-title">Recorded listens</h3>
        <div className="listening-filters">
          <label className="field-label">Provider
            <select className="field" value={provider} onChange={(event) => setProvider(event.target.value)}>
              <option value="">All providers</option>
              {[...new Set(['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload', ...summary?.providers.map((row) => row.provider) || []])].map((name) => (
                <option key={name} value={name}>{name === 'Local_Upload' ? 'Local uploads' : name}</option>
              ))}
            </select>
          </label>
          <label className="field-label">Provenance
            <select className="field" value={provenance} onChange={(event) => setProvenance(event.target.value)}>
              <option value="">All sources</option>
              {Object.entries(PROVENANCE).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
            </select>
          </label>
        </div>
        {loading && <p className="field-hint" role="status">Loading listens…</p>}
        {listError && <div className="alert alert-error" role="alert">{listError} <button type="button" className="btn btn-secondary btn-sm" onClick={() => loadListens(cursor)}>Retry</button></div>}
        {!loading && !listError && !notes.length && <p className="field-hint">No listens match these filters.</p>}
        <ul className="result-list listening-list">
          {notes.map((row) => (
            <li key={row.id}>
              <div className="min-w-0">
                <strong>{row.title}</strong>
                <p className="field-hint">{displayArtists(row.artists)} · {row.provider} · {timestamp(row.played_at)} · {knownTime(row.listened_ms)}</p>
                <div className="listening-actions mt-1">
                  {row.provenance.map((source) => <span key={source} className="badge badge-muted">{PROVENANCE[source] || source}</span>)}
                </div>
              </div>
              {row.playable && (
                <button type="button" className="btn btn-secondary btn-sm" aria-label={`Play ${row.title}`}
                  onClick={() => {
                    if (row.master_track_id != null) {
                      onPlayTrack({ ...row, _kind: 'local' });
                      return;
                    }
                    const id = String(row.external_id || '');
                    const urls = row.provider === 'Spotify' && /^[A-Za-z0-9]{22}$/.test(id)
                      ? { canonical_url: `https://open.spotify.com/track/${id}`, embed_url: `https://open.spotify.com/embed/track/${id}` }
                      : row.provider === 'YouTube' && /^[A-Za-z0-9_-]{11}$/.test(id)
                        ? { canonical_url: `https://www.youtube.com/watch?v=${id}`, embed_url: `https://www.youtube.com/embed/${id}` }
                        : {};
                    onPlayTrack({ ...row, ...urls, _kind: 'live' });
                  }}>Play</button>
              )}
            </li>
          ))}
        </ul>
        {cursor && !listError && <button type="button" className="btn btn-secondary btn-sm self-start" disabled={loading} onClick={() => loadListens(cursor)}>Load more</button>}
      </section>
    </div>
  );
}

const IMPORT_COUNTS = [
  ['rows_received', 'Rows received'], ['accepted', 'Accepted'], ['inserted', 'Inserted'],
  ['duplicates', 'Duplicates'], ['merged', 'Merged'],
];
const SKIPS = {
  episodes: 'Episodes',
  local_files: 'Local files',
  invalid_uri: 'Invalid track URI',
  invalid_timestamp: 'Invalid timestamp',
  invalid_duration: 'Invalid duration',
  zero_duration: 'Zero duration',
  below_threshold: 'Below threshold',
};

const EMPTY_UPLOAD_PROGRESS = {
  loaded: 0,
  total: 0,
  percent: 0,
  lengthComputable: false,
  phase: 'uploading',
};

function SpotifyHistoryImport({ token }) {
  const [file, setFile] = useState(null);
  const [validating, setValidating] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(EMPTY_UPLOAD_PROGRESS);
  const [result, setResult] = useState(null);
  const [fileError, setFileError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dragging, setDragging] = useState(false);
  const [removing, setRemoving] = useState(false);
  const uploadRef = useRef(null);
  const selectionEpoch = useRef(0);
  const inputRef = useRef(null);
  const chooseBtnRef = useRef(null);

  useEffect(() => () => {
    selectionEpoch.current += 1;
    uploadRef.current?.abort();
  }, [token]);

  function reset() {
    selectionEpoch.current += 1;
    setFile(null);
    setValidating(false);
    setUploadProgress(EMPTY_UPLOAD_PROGRESS);
    setResult(null);
    setFileError('');
    setError('');
    setNotice('');
    if (inputRef.current) inputRef.current.value = '';
  }

  function reportFileError(message) {
    setFileError(message);
    window.requestAnimationFrame(() => chooseBtnRef.current?.focus?.());
  }

  async function choose(files) {
    if (uploadRef.current || !files.length) return;
    const fileCount = files.length;
    const chosen = files[0];
    reset();
    if (fileCount > 1) {
      reportFileError('Choose one Spotify JSON file at a time.');
      return;
    }
    const epoch = selectionEpoch.current;
    setValidating(true);
    try {
      await validateSpotifyHistoryFile(chosen);
      if (selectionEpoch.current === epoch) {
        setFileError('');
        setFile(chosen);
      }
    } catch (err) {
      if (selectionEpoch.current === epoch) {
        reportFileError(err.message);
      }
    } finally {
      if (selectionEpoch.current === epoch) setValidating(false);
    }
  }

  async function upload() {
    if (!file || uploadRef.current || removing) {
      if (!file && !uploadRef.current && !removing) {
        reportFileError('Choose a Spotify Extended Streaming History .json file.');
      }
      return;
    }
    const controller = new AbortController();
    uploadRef.current = controller;
    setUploading(true);
    setUploadProgress(EMPTY_UPLOAD_PROGRESS);
    setFileError('');
    setError('');
    setNotice('');
    setResult(null);
    try {
      const data = await importSpotifyExtendedHistory(file, token, {
        signal: controller.signal,
        onProgress: (info) => {
          if (!controller.signal.aborted) {
            setUploadProgress({
              loaded: info?.loaded ?? 0,
              total: info?.total ?? 0,
              percent: info?.percent ?? 0,
              lengthComputable: Boolean(info?.lengthComputable),
              phase: info?.phase || 'uploading',
            });
          }
        },
      });
      if (!controller.signal.aborted) setResult(data);
    } catch (err) {
      if (!controller.signal.aborted) setError(err.message || 'History import failed.');
    } finally {
      if (!controller.signal.aborted) {
        uploadRef.current = null;
        setUploading(false);
      }
    }
  }

  function cancelUpload() {
    uploadRef.current?.abort();
    uploadRef.current = null;
    setUploading(false);
    setUploadProgress(EMPTY_UPLOAD_PROGRESS);
    setNotice('Upload stopped. If processing already started, some plays may have been imported. Check Listen stats.');
  }

  const progressState = deriveUploadProgressState({ uploading, ...uploadProgress }, formatBytes);
  const fileDescribedBy = fileError ? 'spotify-json-hint spotify-json-error' : 'spotify-json-hint';

  return (
    <div className="profile-section">
      <div className="profile-section-head">
        <h2>Import Spotify history</h2>
        <p id="spotify-json-hint">Choose an audio JSON file from your Spotify Extended Streaming History export. Extract ZIP archives first. Each file can be up to 10 MiB.</p>
      </div>
      <p className="field-hint">The file goes only to OmniStream. The server strips raw IP, device, country, and incognito metadata during import and never retains it.</p>
      <div className={`listening-dropzone${dragging ? ' is-dragging' : ''}`}
        onDragOver={(event) => { event.preventDefault(); if (!uploading) setDragging(true); }}
        onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false); }}
        onDrop={(event) => { event.preventDefault(); setDragging(false); choose(event.dataTransfer.files); }}>
        <p>Drop one Spotify JSON file here</p>
        <input
          ref={inputRef}
          type="file"
          accept=".json,application/json"
          className="visually-hidden"
          tabIndex={-1}
          aria-label="Spotify history JSON file"
          aria-invalid={Boolean(fileError)}
          aria-describedby={fileDescribedBy}
          disabled={uploading}
          onChange={(event) => choose(event.target.files)}
        />
        <button
          ref={chooseBtnRef}
          type="button"
          className="btn btn-secondary btn-sm"
          aria-invalid={Boolean(fileError)}
          aria-describedby={fileDescribedBy}
          disabled={uploading}
          onClick={() => inputRef.current.click()}
        >
          Choose JSON file
        </button>
        {file && <p className="field-hint">{file.name} · {formatBytes(file.size)}</p>}
        {validating && <p role="status" className="field-hint">Checking file…</p>}
        {fileError && <p id="spotify-json-error" className="field-error" role="alert">{fileError}</p>}
      </div>
      <div className="listening-actions">
        <button type="button" className="btn btn-primary btn-sm" disabled={!file || uploading || removing || Boolean(result)} onClick={upload}>Upload history</button>
        {uploading && <button type="button" className="btn btn-secondary btn-sm" onClick={cancelUpload}>Cancel upload</button>}
        <button type="button" className="btn btn-ghost btn-sm" disabled={uploading} onClick={reset}>Reset</button>
      </div>
      {progressState.visible && (
        <div className="listening-progress-wrap">
          <progress
            className="listening-progress"
            aria-label={progressState.ariaLabel}
            {...(progressState.indeterminate ? {} : { value: progressState.value, max: progressState.max })}
          />
          <p className="field-hint" role="status" aria-live="polite">{progressState.statusText}</p>
        </div>
      )}
      {notice && <p className="alert alert-info" role="status">{notice}</p>}
      {error && <p className="alert alert-error" role="alert">{error}</p>}
      {result && (
        <section className="result-panel form-stack" aria-label="Import summary">
          <h3 className="result-panel-title" role="status">Import complete</h3>
          <dl className="listening-details">
            {IMPORT_COUNTS.map(([key, name]) => <div key={key}><dt>{name}</dt><dd>{formatCount(result[key])}</dd></div>)}
            <div><dt>Minimum listening time</dt><dd>{formatCount(result.threshold_ms)} ms</dd></div>
          </dl>
          <h4>Skipped rows</h4>
          <dl className="listening-details">
            {Object.entries(SKIPS).map(([key, name]) => <div key={key}><dt>{name}</dt><dd>{formatCount(result.skipped[key])}</dd></div>)}
          </dl>
        </section>
      )}
      <RemoveListeningHistory token={token} fixedScope="spotify_extended" disabled={uploading}
        onBusyChange={setRemoving} onRemoved={() => setResult(null)} />
    </div>
  );
}

function formatEmailChangeError(err, fallback) {
  const retryAfter = Number(err?.payload?.retry_after_seconds);
  if (err?.status === 429) {
    const base = err.message || 'Too many email change attempts.';
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      return `${base} Try again in ${Math.ceil(retryAfter)} seconds.`;
    }
    return base;
  }
  return err?.message || fallback;
}

export default function ProfilePage({
  token,
  accountId,
  section = 'profile',
  onSectionChange,
  onProfileUpdated,
  onEmailChanged,
  onDeleted,
  onPlayTrack,
  onOpenEntity,
  onSearchFallback,
  onOpenProviderSync,
  connectionsRevision,
}) {
  const [profile, setProfile] = useState(null);
  const [avatarUrl, setAvatarUrl] = useState('');
  const [avatarRevision, setAvatarRevision] = useState(0);
  const [username, setUsername] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Inline email-change flow state
  const [emailStep, setEmailStep] = useState('idle'); // 'idle' | 'request' | 'confirm'
  const [newEmail, setNewEmail] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [pendingEmail, setPendingEmail] = useState('');
  const [emailChallengeId, setEmailChallengeId] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [emailExpiresIn, setEmailExpiresIn] = useState(null);
  const [emailBusy, setEmailBusy] = useState(false);
  const [emailFieldErrors, setEmailFieldErrors] = useState({});
  const [emailError, setEmailError] = useState('');
  const [emailNotice, setEmailNotice] = useState('');

  const reduceMotion = useReducedMotion();
  const [tabIndicator, setTabIndicator] = useState(null);
  const [animateTabIndicator, setAnimateTabIndicator] = useState(false);
  const mountedRef = useRef(true);
  const tokenRef = useRef(token);
  const emailEpochRef = useRef(0);
  const lastRotatedTokenRef = useRef('');
  const tabsNavRef = useRef(null);
  const tabBtnRefs = useRef({});
  const activeTabRef = useRef(null);
  const lastTabSectionRef = useRef(null);
  const tabMeasuredRef = useRef(false);
  const tabReasonRef = useRef('mount');
  const newEmailInputRef = useRef(null);
  const currentPasswordInputRef = useRef(null);
  const emailCodeInputRef = useRef(null);
  const emailServerErrorFieldRef = useRef('');

  tokenRef.current = token;

  useEffect(() => {
    const tab = activeTabRef.current;
    const bar = tab?.parentElement;
    if (!bar) return;
    if (tab.offsetLeft < bar.scrollLeft) bar.scrollLeft = tab.offsetLeft;
    if (tab.offsetLeft + tab.offsetWidth > bar.scrollLeft + bar.clientWidth) {
      bar.scrollLeft = tab.offsetLeft + tab.offsetWidth - bar.clientWidth;
    }
  }, [section]);

  useLayoutEffect(() => {
    if (reduceMotion) {
      setTabIndicator(null);
      setAnimateTabIndicator(false);
      tabMeasuredRef.current = false;
      lastTabSectionRef.current = null;
      return undefined;
    }

    const container = tabsNavRef.current;
    const measure = (reason) => {
      const activeEl = tabBtnRefs.current[section];
      const rect = measureIndicatorRect(container, activeEl);
      if (!rect) {
        setTabIndicator(null);
        setAnimateTabIndicator(false);
        return;
      }
      const shouldAnim = shouldAnimateIndicator({
        prevKey: lastTabSectionRef.current,
        nextKey: section,
        hasMeasured: tabMeasuredRef.current,
        reduceMotion,
        reason,
      });
      tabMeasuredRef.current = true;
      lastTabSectionRef.current = section;
      setAnimateTabIndicator(shouldAnim);
      setTabIndicator(rect);
    };

    const activeReason = tabReasonRef.current;
    tabReasonRef.current = 'layout';
    measure(activeReason);

    const handleResize = () => measure('resize');
    window.addEventListener('resize', handleResize);
    let ro = null;
    if (typeof ResizeObserver !== 'undefined' && container) {
      ro = new ResizeObserver(() => measure('resize'));
      ro.observe(container);
    }
    return () => {
      window.removeEventListener('resize', handleResize);
      ro?.disconnect();
    };
  }, [section, reduceMotion]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      emailEpochRef.current += 1;
    };
  }, []);

  // Reset email-change state whenever the signed-in session token changes
  // (sign-out, account switch, or rotation).
  useEffect(() => {
    emailEpochRef.current += 1;
    setCurrentPassword('');
    setShowCurrentPassword(false);
    setEmailCode('');
    setEmailChallengeId('');
    setEmailExpiresIn(null);
    setEmailBusy(false);
    setEmailFieldErrors({});
    emailServerErrorFieldRef.current = '';

    if (token && token === lastRotatedTokenRef.current) {
      // Token rotated in-place from our own email-change confirmation; keep notice visible.
      setEmailStep('idle');
      setNewEmail('');
      setPendingEmail('');
      setEmailError('');
      return;
    }

    setEmailStep('idle');
    setNewEmail('');
    setPendingEmail('');
    setEmailError('');
    setEmailNotice('');
  }, [token]);

  useEffect(() => {
    if (token && token === lastRotatedTokenRef.current) {
      lastRotatedTokenRef.current = '';
      setLoading(false);
      return undefined;
    }
    let active = true;
    setLoading(true);
    setError('');
    fetchMyProfile(token).then(({ profile: nextProfile }) => {
      if (!active || tokenRef.current !== token) return;
      setProfile(nextProfile);
      setUsername(nextProfile.username || '');
    }).catch((err) => {
      if (active && tokenRef.current === token) {
        setError(err.message || 'Your profile could not be loaded.');
      }
    }).finally(() => {
      if (active && tokenRef.current === token) setLoading(false);
    });
    return () => { active = false; };
  }, [token]);

  useEffect(() => {
    let active = true;
    let objectUrl = '';
    setAvatarUrl('');
    if (profile?.avatar_url) {
      fetchMyAvatar(token).then((blob) => {
        if (!active || tokenRef.current !== token) return;
        objectUrl = URL.createObjectURL(blob);
        setAvatarUrl(objectUrl);
      }).catch(() => {
        if (active && tokenRef.current === token) {
          setAvatarUrl('');
          setError('Your profile photo could not be loaded.');
        }
      });
    }
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [profile?.avatar_url, avatarRevision, token]);

  async function handleSaveProfile(event) {
    event.preventDefault();
    const cleanName = username.trim();
    if (!cleanName || cleanName.length > 50) {
      setError('Display name must be between 1 and 50 characters.');
      return;
    }
    const requestToken = token;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await updateMyProfile(cleanName, requestToken);
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      const nextProfile = { ...profile, ...result.profile };
      setProfile(nextProfile);
      setUsername(nextProfile.username);
      onProfileUpdated?.(nextProfile);
      setNotice('Profile saved.');
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      setError(err.message || 'Your profile could not be saved.');
    } finally {
      if (mountedRef.current && tokenRef.current === requestToken) setSaving(false);
    }
  }

  async function handleAvatarChange(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (!AVATAR_TYPES.has(file.type) || file.size > MAX_AVATAR_BYTES) {
      setError('Choose a JPEG, PNG, or WebP image no larger than 5 MB.');
      return;
    }
    const requestToken = token;
    setUploading(true);
    setError('');
    setNotice('');
    try {
      const result = await uploadMyAvatar(file, requestToken);
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      const nextProfile = { ...profile, avatar_url: result.avatar_url };
      setProfile(nextProfile);
      setAvatarRevision((value) => value + 1);
      onProfileUpdated?.(nextProfile);
      setNotice('Profile photo updated.');
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      setError(err.message || 'The profile photo could not be uploaded.');
    } finally {
      if (mountedRef.current && tokenRef.current === requestToken) setUploading(false);
    }
  }

  async function handleRemoveAvatar() {
    const requestToken = token;
    setUploading(true);
    setError('');
    setNotice('');
    try {
      const result = await deleteMyAvatar(requestToken);
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      const nextProfile = { ...profile, avatar_url: result.avatar_url };
      setProfile(nextProfile);
      setAvatarRevision((value) => value + 1);
      onProfileUpdated?.(nextProfile);
      setNotice('Profile photo removed.');
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== requestToken) return;
      setError(err.message || 'The profile photo could not be removed.');
    } finally {
      if (mountedRef.current && tokenRef.current === requestToken) setUploading(false);
    }
  }

  function openEmailChangeForm(prefill = '') {
    emailEpochRef.current += 1;
    setEmailStep('request');
    setNewEmail(prefill);
    setCurrentPassword('');
    setShowCurrentPassword(false);
    setEmailChallengeId('');
    setEmailCode('');
    setEmailExpiresIn(null);
    setEmailFieldErrors({});
    emailServerErrorFieldRef.current = '';
    setEmailError('');
    setEmailNotice('');
    setEmailBusy(false);
  }

  function cancelEmailChange() {
    emailEpochRef.current += 1;
    setEmailStep('idle');
    setNewEmail('');
    setCurrentPassword('');
    setShowCurrentPassword(false);
    setPendingEmail('');
    setEmailChallengeId('');
    setEmailCode('');
    setEmailExpiresIn(null);
    setEmailFieldErrors({});
    emailServerErrorFieldRef.current = '';
    setEmailError('');
    setEmailBusy(false);
  }

  async function handleRequestEmailChange(event) {
    event.preventDefault();
    const cleanEmail = newEmail.trim();
    const passwordToSubmit = currentPassword;
    // Clear password from React state immediately before/regardless of outcome.
    setCurrentPassword('');
    setShowCurrentPassword(false);

    const validationErrors = validateEmailChangeRequest({
      email: cleanEmail,
      currentPassword: passwordToSubmit,
      currentEmail: profile?.email,
    });
    if (Object.keys(validationErrors).length > 0) {
      setEmailFieldErrors(validationErrors);
      emailServerErrorFieldRef.current = '';
      setEmailError('');
      if (validationErrors.newEmail) {
        newEmailInputRef.current?.focus?.();
      } else if (validationErrors.currentPassword) {
        currentPasswordInputRef.current?.focus?.();
      }
      return;
    }

    const requestToken = token;
    const epoch = ++emailEpochRef.current;
    setEmailBusy(true);
    setEmailFieldErrors({});
    emailServerErrorFieldRef.current = '';
    setEmailError('');
    setEmailNotice('');
    try {
      const result = await requestEmailChange(cleanEmail, passwordToSubmit, requestToken);
      if (!mountedRef.current || tokenRef.current !== requestToken || emailEpochRef.current !== epoch) {
        return;
      }
      setPendingEmail(cleanEmail);
      setEmailChallengeId(result.challenge_id || '');
      setEmailExpiresIn(Number(result.expires_in_seconds) || null);
      setEmailCode('');
      setEmailFieldErrors({});
      setEmailStep('confirm');
      setEmailNotice(`Verification code sent to ${cleanEmail}.`);
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== requestToken || emailEpochRef.current !== epoch) {
        return;
      }
      const message = formatEmailChangeError(err, 'Could not start email change.');
      if (err?.status === 403 || (err?.status === 400 && /password/i.test(message))) {
        emailServerErrorFieldRef.current = 'currentPassword';
        setEmailFieldErrors({ currentPassword: message });
        setEmailError('');
        window.requestAnimationFrame(() => currentPasswordInputRef.current?.focus?.());
      } else if ((err?.status === 400 || err?.status === 409) && /email|address/i.test(message)) {
        emailServerErrorFieldRef.current = 'newEmail';
        setEmailFieldErrors({ newEmail: message });
        setEmailError('');
        window.requestAnimationFrame(() => newEmailInputRef.current?.focus?.());
      } else {
        emailServerErrorFieldRef.current = '';
        setEmailError(message);
      }
    } finally {
      if (mountedRef.current && tokenRef.current === requestToken && emailEpochRef.current === epoch) {
        setCurrentPassword('');
        setEmailBusy(false);
      }
    }
  }

  async function handleConfirmEmailChange(event) {
    event.preventDefault();
    const cleanCode = normalizeSixDigitCode(emailCode);
    const codeError = validateEmailChangeCode(cleanCode);
    if (codeError) {
      setEmailFieldErrors({ code: codeError });
      emailServerErrorFieldRef.current = '';
      setEmailError('');
      emailCodeInputRef.current?.focus?.();
      return;
    }
    if (!emailChallengeId) {
      setEmailFieldErrors({});
      setEmailError('Your verification session expired. Request a new code.');
      setEmailStep('request');
      return;
    }

    const requestToken = token;
    const epoch = ++emailEpochRef.current;
    setEmailBusy(true);
    setEmailFieldErrors({});
    emailServerErrorFieldRef.current = '';
    setEmailError('');
    setEmailNotice('');
    try {
      const result = await confirmEmailChange(emailChallengeId, cleanCode, requestToken);
      if (!mountedRef.current || tokenRef.current !== requestToken || emailEpochRef.current !== epoch) {
        return;
      }
      const nextProfile = { ...profile, ...(result.profile || {}) };
      const updatedEmail = nextProfile.email || result.user?.email || pendingEmail;
      setProfile(nextProfile);
      setUsername(nextProfile.username || username);
      if (result.token) {
        lastRotatedTokenRef.current = result.token;
      }
      setEmailStep('idle');
      setNewEmail('');
      setPendingEmail('');
      setEmailChallengeId('');
      setEmailCode('');
      setEmailExpiresIn(null);
      setEmailFieldErrors({});
      emailServerErrorFieldRef.current = '';
      setCurrentPassword('');
      setShowCurrentPassword(false);
      setEmailNotice(`Email address updated to ${updatedEmail}.`);
      onEmailChanged?.(result);
    } catch (err) {
      if (!mountedRef.current || tokenRef.current !== requestToken || emailEpochRef.current !== epoch) {
        return;
      }
      const message = formatEmailChangeError(err, 'The verification code could not be confirmed.');
      if (err?.status === 400 || err?.status === 403 || err?.status === 409) {
        emailServerErrorFieldRef.current = 'code';
        setEmailFieldErrors({ code: message });
        setEmailError('');
        window.requestAnimationFrame(() => emailCodeInputRef.current?.focus?.());
      } else {
        emailServerErrorFieldRef.current = '';
        setEmailError(message);
      }
    } finally {
      if (mountedRef.current && tokenRef.current === requestToken && emailEpochRef.current === epoch) {
        setEmailBusy(false);
      }
    }
  }

  const expiryMinutes = emailExpiresIn ? Math.max(1, Math.round(emailExpiresIn / 60)) : null;

  return (
    <section className={`profile-page${section === 'atlas' ? ' profile-page-atlas' : ''}`} aria-labelledby="profile-page-title">
      <header className="profile-page-head">
        <div>
          <p className="profile-kicker">Your account</p>
          <h1 id="profile-page-title">Profile &amp; data</h1>
          <p className="profile-intro">Manage how you appear in OmniStream and control your account data.</p>
        </div>
      </header>

      <nav
        ref={tabsNavRef}
        className={`profile-tabs${tabIndicator && !reduceMotion ? ' has-traveling-indicator' : ''}`}
        aria-label="Profile sections"
      >
        {tabIndicator && !reduceMotion && (
          <span
            className={`profile-tab-indicator${animateTabIndicator ? ' is-animating' : ''}`}
            aria-hidden="true"
            style={{
              transform: `translate3d(${tabIndicator.left}px, ${tabIndicator.top}px, 0)`,
              width: `${tabIndicator.width}px`,
              height: `${tabIndicator.height}px`,
            }}
          />
        )}
        {SECTIONS.map(([id, name]) => (
          <button
            key={id}
            type="button"
            className="profile-tab"
            ref={(el) => {
              if (el) tabBtnRefs.current[id] = el;
              else delete tabBtnRefs.current[id];
              if (section === id) activeTabRef.current = el;
            }}
            aria-current={section === id ? 'page' : undefined}
            onClick={() => {
              tabReasonRef.current = 'selection';
              onSectionChange(id);
            }}
          >
            {name}
          </button>
        ))}
      </nav>

      {section === 'stats' ? (
        <ListenStats key={`${accountId}:${token}`} token={token} onPlayTrack={onPlayTrack} onOpenProviderSync={onOpenProviderSync} connectionsRevision={connectionsRevision} />
      ) : section === 'import-json' ? (
        <SpotifyHistoryImport key={`${accountId}:${token}`} token={token} />
      ) : section === 'milestones' ? (
        <MilestonesPanel key={`${accountId}:${token}`} token={token} />
      ) : section === 'atlas' ? (
        <ListeningAtlasView token={token} accountId={accountId} embedded onPlayTrack={onPlayTrack} onOpenEntity={onOpenEntity} onSearchFallback={onSearchFallback} />
      ) : section === 'data' ? (
        <div className="profile-section">
          <div className="profile-section-head">
            <h2>Privacy &amp; data</h2>
            <p>Profile details are separate from provider connections, imported library data, and account deletion controls.</p>
          </div>
          <AccountDataPanel key={`${accountId}:${token}`} token={token} onDeleted={onDeleted} />
        </div>
      ) : (
        <div className="profile-section">
          <div className="profile-section-head">
            <h2>Public profile</h2>
            <p>Your display name and photo identify you in OmniStream.</p>
          </div>

          {loading && <p className="field-hint" role="status">Loading your profile…</p>}
          {!loading && error && !profile && (
            <div className="alert alert-error" role="alert">
              <p>{error}</p>
              <button type="button" className="btn btn-secondary btn-sm mt-2" onClick={() => {
                setLoading(true);
                setError('');
                fetchMyProfile(token).then(({ profile: nextProfile }) => {
                  setProfile(nextProfile);
                  setUsername(nextProfile.username || '');
                }).catch((err) => setError(err.message || 'Your profile could not be loaded.')).finally(() => setLoading(false));
              }}>Try again</button>
            </div>
          )}

          {!loading && profile && (
            <>
              <div className="profile-form-wrap">
                <div className="profile-photo-row">
                  {avatarUrl ? (
                    <img className="profile-photo" src={avatarUrl} alt="Your profile" />
                  ) : (
                    <span className="profile-photo profile-photo-fallback" aria-hidden="true">{profile.username.slice(0, 2) || 'OS'}</span>
                  )}
                  <div className="form-stack">
                    <label htmlFor="profile-avatar" className="field-label">Profile photo</label>
                    <input id="profile-avatar" className="field" type="file" accept="image/jpeg,image/png,image/webp" disabled={uploading} onChange={handleAvatarChange} />
                    <p className="field-hint">JPEG, PNG, or WebP · up to 5 MB. Stored privately; visible to signed-in listeners in the Blend picker.</p>
                    {profile.avatar_url && <button type="button" className="btn btn-ghost btn-sm self-start" disabled={uploading} onClick={handleRemoveAvatar}>Remove photo</button>}
                  </div>
                </div>

                <form className="profile-form" onSubmit={handleSaveProfile}>
                  <div className="form-row">
                    <label htmlFor="profile-display-name" className="field-label">Display name</label>
                    <input id="profile-display-name" className="field" value={username} maxLength={50} autoComplete="nickname" onChange={(event) => setUsername(event.target.value)} required />
                    <p className="field-hint">Up to 50 characters. This name must be unique.</p>
                  </div>
                  <div className="form-row">
                    <label htmlFor="profile-email" className="field-label">Email</label>
                    <input id="profile-email" className="field" value={profile.email || ''} readOnly />
                    <p className="field-hint">Used for sign-in and account recovery.</p>
                  </div>
                  <button type="submit" className="btn btn-primary" disabled={saving || username.trim() === profile.username}>
                    {saving ? 'Saving…' : 'Save profile'}
                  </button>
                </form>
              </div>

              {notice && <div role="status" className="alert alert-success">{notice}</div>}
              {error && profile && <div role="alert" className="alert alert-error">{error}</div>}

              <div className="profile-section-head profile-email-head">
                <h2>Email address</h2>
                <p>Changing your email requires your current password and a verification code sent to the new address.</p>
              </div>

              <div className="profile-form-wrap profile-email-card">
                <div className="profile-email-summary">
                  <div className="min-w-0">
                    <span className="field-label">Current email</span>
                    <p className="profile-email-current break-anywhere">{profile.email || 'Not set'}</p>
                  </div>
                  {emailStep === 'idle' && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => openEmailChangeForm('')}
                    >
                      Change email
                    </button>
                  )}
                </div>

                {emailStep === 'request' && (
                  <form className="form-stack profile-email-form" onSubmit={handleRequestEmailChange} noValidate>
                    <div className="profile-email-fields">
                      <div className="form-row">
                        <label htmlFor="email-change-new" className="field-label">New email address</label>
                        <input
                          ref={newEmailInputRef}
                          id="email-change-new"
                          className="field"
                          type="email"
                          autoComplete="email"
                          value={newEmail}
                          aria-invalid={Boolean(emailFieldErrors.newEmail)}
                          aria-describedby={emailFieldErrors.newEmail ? 'email-change-new-error' : undefined}
                          onChange={(event) => {
                            const nextEmail = event.target.value;
                            setNewEmail(nextEmail);
                            if (emailFieldErrors.newEmail) {
                              if (emailServerErrorFieldRef.current === 'newEmail') {
                                emailServerErrorFieldRef.current = '';
                                setEmailFieldErrors((prev) => clearCorrectedFieldError(prev, 'newEmail', ''));
                              } else {
                                const nextErr = validateEmailChangeRequest({
                                  email: nextEmail,
                                  currentPassword,
                                  currentEmail: profile?.email,
                                }).newEmail;
                                setEmailFieldErrors((prev) => clearCorrectedFieldError(prev, 'newEmail', nextErr));
                              }
                            }
                            if (emailError) setEmailError('');
                          }}
                          placeholder="listener@example.com"
                          required
                          disabled={emailBusy}
                        />
                        {emailFieldErrors.newEmail && (
                          <p id="email-change-new-error" className="field-error" role="alert">
                            {emailFieldErrors.newEmail}
                          </p>
                        )}
                      </div>

                      <div className="form-row">
                        <label htmlFor="email-change-password" className="field-label">Current password</label>
                        <div className="password-field-wrap">
                          <input
                            ref={currentPasswordInputRef}
                            id="email-change-password"
                            className="field"
                            type={showCurrentPassword ? 'text' : 'password'}
                            autoComplete="current-password"
                            value={currentPassword}
                            aria-invalid={Boolean(emailFieldErrors.currentPassword)}
                            aria-describedby={emailFieldErrors.currentPassword ? 'email-change-password-hint email-change-password-error' : 'email-change-password-hint'}
                            onChange={(event) => {
                              const nextPassword = event.target.value;
                              setCurrentPassword(nextPassword);
                              if (emailFieldErrors.currentPassword) {
                                if (emailServerErrorFieldRef.current === 'currentPassword') {
                                  emailServerErrorFieldRef.current = '';
                                  setEmailFieldErrors((prev) => clearCorrectedFieldError(prev, 'currentPassword', ''));
                                } else {
                                  const nextErr = validateEmailChangeRequest({
                                    email: newEmail,
                                    currentPassword: nextPassword,
                                    currentEmail: profile?.email,
                                  }).currentPassword;
                                  setEmailFieldErrors((prev) => clearCorrectedFieldError(prev, 'currentPassword', nextErr));
                                }
                              }
                              if (emailError) setEmailError('');
                            }}
                            required
                            disabled={emailBusy}
                          />
                          <button
                            type="button"
                            className="password-toggle-btn"
                            aria-label={showCurrentPassword ? 'Hide password' : 'Show password'}
                            aria-pressed={showCurrentPassword}
                            onClick={() => setShowCurrentPassword((v) => !v)}
                          >
                            <EyeIcon hidden={showCurrentPassword} />
                          </button>
                        </div>
                        <p id="email-change-password-hint" className="field-hint">Cleared immediately after submitting this request.</p>
                        {emailFieldErrors.currentPassword && (
                          <p id="email-change-password-error" className="field-error" role="alert">
                            {emailFieldErrors.currentPassword}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="profile-email-actions">
                      <button type="submit" className="btn btn-primary btn-sm" disabled={emailBusy}>
                        {emailBusy && <span className="spinner" aria-hidden="true" />}
                        {emailBusy ? 'Sending code…' : 'Send verification code'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={emailBusy}
                        onClick={cancelEmailChange}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}

                {emailStep === 'confirm' && (
                  <form className="form-stack profile-email-form" onSubmit={handleConfirmEmailChange} noValidate>
                    <p className="profile-email-confirm-hint">
                      Enter the 6-digit verification code sent to <strong>{pendingEmail}</strong>.
                      {expiryMinutes ? ` The code expires in about ${expiryMinutes} minute${expiryMinutes === 1 ? '' : 's'}.` : ''}
                    </p>
                    <div className="form-row profile-code-row">
                      <label htmlFor="email-change-code" className="field-label">Verification code</label>
                      <input
                        ref={emailCodeInputRef}
                        id="email-change-code"
                        className="field tabular"
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        pattern="[0-9]{6}"
                        maxLength={6}
                        value={emailCode}
                        aria-invalid={Boolean(emailFieldErrors.code)}
                        aria-describedby={emailFieldErrors.code ? 'email-change-code-error' : undefined}
                        onChange={(event) => {
                          const nextCode = normalizeSixDigitCode(event.target.value);
                          setEmailCode(nextCode);
                          if (emailFieldErrors.code) {
                            if (emailServerErrorFieldRef.current === 'code') {
                              emailServerErrorFieldRef.current = '';
                              setEmailFieldErrors((prev) => clearCorrectedFieldError(prev, 'code', ''));
                            } else {
                              const nextErr = validateEmailChangeCode(nextCode);
                              setEmailFieldErrors((prev) => clearCorrectedFieldError(prev, 'code', nextErr));
                            }
                          }
                          if (emailError) setEmailError('');
                        }}
                        placeholder="6-digit code"
                        required
                        disabled={emailBusy}
                      />
                      {emailFieldErrors.code && (
                        <p id="email-change-code-error" className="field-error" role="alert">
                          {emailFieldErrors.code}
                        </p>
                      )}
                    </div>
                    <div className="profile-email-actions">
                      <button type="submit" className="btn btn-primary btn-sm" disabled={emailBusy}>
                        {emailBusy && <span className="spinner" aria-hidden="true" />}
                        {emailBusy ? 'Confirming…' : 'Confirm email change'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={emailBusy}
                        onClick={() => openEmailChangeForm(pendingEmail)}
                      >
                        Change address / new code
                      </button>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={emailBusy}
                        onClick={cancelEmailChange}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                )}

                {emailNotice && <div role="status" className="alert alert-success">{emailNotice}</div>}
                {emailError && <div role="alert" className="alert alert-error">{emailError}</div>}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
