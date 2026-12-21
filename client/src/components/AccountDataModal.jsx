import { useEffect, useState } from 'react';
import { deleteAccount, deleteImportedAccountData, disconnectProvider, fetchMyConnections } from '../api';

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
              <button type="button" className="btn btn-secondary btn-sm" disabled={!clearConfirmed || busy === 'imported'} onClick={handleClearImported}>{busy === 'imported' ? 'Removing…' : 'Remove imported data'}</button>
            </div>
          )}
        </section>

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
