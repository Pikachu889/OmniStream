import { useEffect, useRef, useState } from 'react';
import { deleteAccount, deleteImportedAccountData, deleteImportedListeningHistory, disconnectProvider, fetchMyConnections } from '../api';
import { formatCount } from '../lib/format';

export function RemoveListeningHistory({ token, fixedScope, disabled, onRemoved, onBusyChange }) {
  const [scope, setScope] = useState('all');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const request = useRef(null);
  const selectedScope = fixedScope || scope;

  useEffect(() => () => request.current?.abort(), [token]);

  async function remove() {
    if (disabled || !confirmed || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    onBusyChange?.(true);
    setError('');
    setNotice('');
    try {
      const result = await deleteImportedListeningHistory(token, { scope: selectedScope }, controller.signal);
      if (controller.signal.aborted) return;
      setConfirmed(false);
      setNotice(`Removed ${formatCount(result.observations_removed)} observations and ${formatCount(result.listens_removed)} listens. Updated ${formatCount(result.listens_rebuilt)} listens from remaining observations.`);
      onRemoved?.(result);
    } catch (err) {
      if (!controller.signal.aborted) setError(err.message || 'Imported listening history could not be removed.');
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setBusy(false);
        onBusyChange?.(false);
      }
    }
  }

  return (
    <section className="result-panel form-stack">
      <h3 className="result-panel-title">{fixedScope ? 'Remove imported Spotify JSON history' : 'Remove imported listening history'}</h3>
      <p className="field-hint">Verified OmniStream app plays remain intact.</p>
      {!fixedScope && (
        <label className="field-label">History to remove
          <select className="field" value={scope} disabled={busy} onChange={(event) => {
            setScope(event.target.value);
            setConfirmed(false);
            setNotice('');
            setError('');
          }}>
            <option value="all">All imported listening history</option>
            <option value="spotify_extended">Spotify JSON imports</option>
            <option value="spotify_recent">Spotify Recently Played sync</option>
          </select>
        </label>
      )}
      {selectedScope !== 'spotify_extended' && <p className="field-hint">Removing Spotify Recently Played observations also turns off Spotify history sync.</p>}
      <label className="check-row">
        <input type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => setConfirmed(event.target.checked)} />
        <span>I confirm permanent removal of the selected imported listening history.</span>
      </label>
      <button type="button" className="btn btn-secondary btn-sm self-start" disabled={disabled || busy || !confirmed} onClick={remove}>
        {busy ? 'Removing…' : 'Remove listening history'}
      </button>
      {notice && <p className="alert alert-info" role="status">{notice}</p>}
      {error && <p className="alert alert-error" role="alert">{error}</p>}
    </section>
  );
}

export default function AccountDataPanel({ token, onDeleted }) {
  const [connections, setConnections] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [clearPrompt, setClearPrompt] = useState(false);
  const [clearConfirmed, setClearConfirmed] = useState(false);
  const [deletePhrase, setDeletePhrase] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function loadConnections() {
    if (!token) return;
    setLoading(true);
    try {
      const data = await fetchMyConnections(token);
      setConnections(data.connections || []);
    } catch (err) {
      setError(err.message || 'Connected accounts could not be loaded.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setError('');
    setNotice('');
    setClearPrompt(false);
    setClearConfirmed(false);
    setDeletePhrase('');
    loadConnections();
  }, [token]);

  async function handleDisconnect(platform) {
    setBusy(platform);
    setError('');
    try {
      await disconnectProvider(platform, token);
      setNotice(`${platform} disconnected. Imported tracks remain in your OmniStream library.`);
      await loadConnections();
    } catch (err) {
      setError(err.message || `${platform} could not be disconnected.`);
    } finally {
      setBusy('');
    }
  }

  async function handleClearImported() {
    setBusy('imported');
    setError('');
    try {
      const result = await deleteImportedAccountData(token);
      setNotice(`Removed ${result.saved_tracks_removed} saved tracks and ${result.imported_playlists_removed} imported playlists. Provider catalog records are retained; your imported account links were removed.`);
      setClearConfirmed(false);
    } catch (err) {
      setError(err.message || 'Imported data could not be removed.');
    } finally {
      setBusy('');
    }
  }

  async function handleDeleteAccount() {
    if (deletePhrase !== 'DELETE') return;
    setBusy('account');
    setError('');
    try {
      await deleteAccount(token);
      onDeleted?.();
    } catch (err) {
      setError(err.message || 'The account could not be deleted.');
    } finally {
      setBusy('');
    }
  }

  return (
      <div className="form-stack">
        <section className="result-panel">
          <h3 className="result-panel-title">Connected providers</h3>
          <p className="field-hint">Disconnecting removes the saved provider credentials from OmniStream. It does not remove imported tracks.</p>
          {loading && <p className="field-hint">Loading connections…</p>}
          {!loading && connections.length === 0 && <p className="field-hint">No providers are connected.</p>}
          {connections.map((connection) => (
            <div key={connection.platform_name} className="flex items-center justify-between gap-2 py-2">
              <span>{connection.platform_name}</span>
              <button type="button" className="btn btn-secondary btn-sm" disabled={Boolean(busy)} onClick={() => handleDisconnect(connection.platform_name)}>
                {busy === connection.platform_name ? 'Disconnecting…' : 'Disconnect'}
              </button>
            </div>
          ))}
        </section>

        <section className="result-panel">
          <h3 className="result-panel-title">Remove imported data</h3>
          <p className="field-hint">Removes your provider-imported saved entries, imported playlists, import jobs, review queue items, and user-specific provenance. Shared catalog track/source records and your account are retained.</p>
          {!clearPrompt ? (
            <button type="button" className="btn btn-secondary btn-sm mt-2" onClick={() => setClearPrompt(true)}>Review removal</button>
          ) : (
            <div className="form-stack mt-2">
              <label className="check-row"><input type="checkbox" checked={clearConfirmed} onChange={(event) => setClearConfirmed(event.target.checked)} /><span>I understand this removes my imported library entries and imported playlists.</span></label>
              <button type="button" className="btn btn-secondary btn-sm" disabled={!clearConfirmed || Boolean(busy)} onClick={handleClearImported}>{busy === 'imported' ? 'Removing…' : 'Remove imported data'}</button>
            </div>
          )}
        </section>

        <RemoveListeningHistory token={token} disabled={Boolean(busy && busy !== 'history')}
          onBusyChange={(working) => setBusy(working ? 'history' : '')} />

        <section className="result-panel">
          <h3 className="result-panel-title text-demo">Delete account</h3>
          <p className="field-hint">Permanently deletes your account, provider connections, playlists, saved entries, history, reviews, and owned upload records/files. Shared catalog tracks may remain without your account association.</p>
          <label htmlFor="delete-account-confirm" className="field-label">Type DELETE to confirm</label>
          <input id="delete-account-confirm" className="field" value={deletePhrase} onChange={(event) => setDeletePhrase(event.target.value)} autoComplete="off" />
          <button type="button" className="btn btn-danger btn-sm mt-2" disabled={deletePhrase !== 'DELETE' || Boolean(busy)} onClick={handleDeleteAccount}>{busy === 'account' ? 'Deleting…' : 'Delete my account permanently'}</button>
        </section>

        {notice && <div role="status" className="alert alert-info">{notice}</div>}
        {error && <div role="alert" className="alert alert-error">{error}</div>}
      </div>
  );
}
