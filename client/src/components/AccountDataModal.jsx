import { useEffect, useRef, useState } from 'react';
import { deleteAccount, deleteImportedAccountData, deleteImportedListeningHistory, disconnectProvider, fetchMyConnections } from '../api';
import { formatCount } from '../lib/format';
import HoldToConfirm from './ui/HoldToConfirm';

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
  const [confirmingPlatform, setConfirmingPlatform] = useState('');
  const [clearPrompt, setClearPrompt] = useState(false);
  const [clearConfirmed, setClearConfirmed] = useState(false);
  const [deletePhrase, setDeletePhrase] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const disconnectTriggerRefs = useRef({});
  const pendingFocusPlatformRef = useRef('');

  async function loadConnections() {
    if (!token) return;
    setLoading(true);
    try {
      const data = await fetchMyConnections(token);
      const next = data.connections || [];
      setConnections(next);
      setConfirmingPlatform((prev) => (
        prev && next.some((connection) => connection.platform_name === prev) ? prev : ''
      ));
    } catch (err) {
      setError(err.message || 'Connected accounts could not be loaded.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setError('');
    setNotice('');
    setConfirmingPlatform('');
    setClearPrompt(false);
    setClearConfirmed(false);
    setDeletePhrase('');
    loadConnections();
  }, [token]);

  useEffect(() => {
    if (confirmingPlatform || !pendingFocusPlatformRef.current) return;
    const platform = pendingFocusPlatformRef.current;
    pendingFocusPlatformRef.current = '';
    window.requestAnimationFrame(() => {
      disconnectTriggerRefs.current[platform]?.focus?.();
    });
  }, [confirmingPlatform]);

  function dismissDisconnectConfirm(platform) {
    pendingFocusPlatformRef.current = platform;
    setConfirmingPlatform('');
  }

  async function handleDisconnect(platform) {
    setBusy(platform);
    setError('');
    try {
      await disconnectProvider(platform, token);
      setConfirmingPlatform('');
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
          {connections.map((connection) => {
            const platform = connection.platform_name;
            const isConfirming = confirmingPlatform === platform;
            return (
              <div key={platform} className="provider-connection-row py-2">
                <div className="flex items-center justify-between gap-2">
                  <span>{platform}</span>
                  {!isConfirming && (
                    <button
                      ref={(el) => {
                        if (el) disconnectTriggerRefs.current[platform] = el;
                        else delete disconnectTriggerRefs.current[platform];
                      }}
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={Boolean(busy)}
                      onClick={() => {
                        setError('');
                        setConfirmingPlatform(platform);
                      }}
                    >
                      Disconnect
                    </button>
                  )}
                </div>
                {isConfirming && (
                  <div className="mt-2">
                    <HoldToConfirm
                      holdLabel={`Hold to disconnect ${platform}`}
                      holdingLabel={`Keep holding to disconnect ${platform}…`}
                      confirmingLabel="Disconnecting…"
                      explicitLabel="Confirm without holding"
                      cancelLabel="Cancel"
                      disabled={Boolean(busy && busy !== platform)}
                      confirming={busy === platform}
                      resetKey={`${token || ''}:${platform}`}
                      autoFocusHold
                      onConfirm={() => handleDisconnect(platform)}
                      onDismiss={() => dismissDisconnectConfirm(platform)}
                    />
                  </div>
                )}
              </div>
            );
          })}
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
