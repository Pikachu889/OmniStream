import { useEffect, useRef, useState } from 'react';
import { resolvePlaylistDrift, suppressPlaylistDrift } from '../api';
import Dialog from './ui/Dialog';
import ProviderMark from './ui/ProviderMark';
import { AlertIcon, CloseIcon, DriftIcon, ExternalIcon, RefreshIcon } from './ui/Icons';
import { formatCount } from '../lib/format';
import { apiErrorText } from '../lib/providerMessages';

function newIdempotencyKey() {
  if (typeof window !== 'undefined' && window.crypto?.randomUUID) {
    return window.crypto.randomUUID();
  }
  return `drift-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function summarizeChanges(changes) {
  if (!changes) return 'Changes detected between OmniStream and provider.';
  const parts = [];
  if (changes.local_added > 0) parts.push(`+${formatCount(changes.local_added)} local`);
  if (changes.local_removed > 0) parts.push(`-${formatCount(changes.local_removed)} local`);
  if (changes.remote_added > 0) parts.push(`+${formatCount(changes.remote_added)} remote`);
  if (changes.remote_removed > 0) parts.push(`-${formatCount(changes.remote_removed)} remote`);
  if (changes.order_changed) parts.push('order changed');
  if (changes.metadata_changed) parts.push('title/description changed');
  return parts.length > 0 ? parts.join(' · ') : 'Differences detected.';
}

export default function PlaylistDriftModal({
  open,
  onClose,
  links = [],
  partial = false,
  authToken = '',
  onRefresh,
  onResolved,
}) {
  const [busyKey, setBusyKey] = useState('');
  const [approvedRevisionByLink, setApprovedRevisionByLink] = useState({});
  const [resultsByLink, setResultsByLink] = useState({});
  const [errorByLink, setErrorByLink] = useState({});
  const [idempotencyKeys, setIdempotencyKeys] = useState({});
  const prevRevisionsRef = useRef({});

  // Reset approval checkboxes, results, errors, and idempotency keys whenever a link's revision changes.
  useEffect(() => {
    const prev = prevRevisionsRef.current;
    const next = {};
    const changedLinkIds = [];
    for (const link of links || []) {
      if (!link || link.link_id == null) continue;
      const rev = String(link.revision || '');
      next[link.link_id] = rev;
      if (link.link_id in prev && prev[link.link_id] !== rev) {
        changedLinkIds.push(link.link_id);
      }
    }
    prevRevisionsRef.current = next;
    if (changedLinkIds.length === 0) return;

    setApprovedRevisionByLink((cur) => {
      const copy = { ...cur };
      for (const id of changedLinkIds) delete copy[id];
      return copy;
    });
    setResultsByLink((cur) => {
      const copy = { ...cur };
      for (const id of changedLinkIds) delete copy[id];
      return copy;
    });
    setErrorByLink((cur) => {
      const copy = { ...cur };
      for (const id of changedLinkIds) delete copy[id];
      return copy;
    });
    setIdempotencyKeys((cur) => {
      const copy = { ...cur };
      for (const key of Object.keys(copy)) {
        if (changedLinkIds.some((id) => key.startsWith(`${id}:`))) {
          delete copy[key];
        }
      }
      return copy;
    });
  }, [links]);

  function getOrCreateKey(linkId, action, revision) {
    const cacheId = `${linkId}:${action}:${revision || ''}`;
    if (idempotencyKeys[cacheId]) return idempotencyKeys[cacheId];
    const generated = newIdempotencyKey();
    setIdempotencyKeys((prev) => ({ ...prev, [cacheId]: generated }));
    return generated;
  }

  async function handleSuppress(link, action) {
    if (busyKey || !authToken || !link.revision) return;
    const key = `${link.link_id}:${action}`;
    setBusyKey(key);
    setErrorByLink((prev) => ({ ...prev, [link.link_id]: '' }));
    try {
      await suppressPlaylistDrift(
        link.link_id,
        { action, revision: link.revision, ...(action === 'snooze' ? { snooze_hours: 24 } : {}) },
        authToken
      );
      setResultsByLink((prev) => ({
        ...prev,
        [link.link_id]: action === 'snooze'
          ? 'Snoozed this revision for 24 hours.'
          : 'Dismissed this revision until further changes occur.',
      }));
      await onRefresh?.();
    } catch (err) {
      if (err?.code === 'STALE_REVISION') {
        setErrorByLink((prev) => ({
          ...prev,
          [link.link_id]: 'This playlist changed since the last check. Refreshing status…',
        }));
        await onRefresh?.();
      } else {
        setErrorByLink((prev) => ({
          ...prev,
          [link.link_id]: apiErrorText(err, 'Could not update drift notification.'),
        }));
      }
    } finally {
      setBusyKey('');
    }
  }

  async function handleResolve(link, action) {
    if (busyKey || !authToken || !link.revision || approvedRevisionByLink[link.link_id] !== link.revision) return;
    const key = `${link.link_id}:${action}`;
    const idempotencyKey = getOrCreateKey(link.link_id, action, link.revision);
    setBusyKey(key);
    setErrorByLink((prev) => ({ ...prev, [link.link_id]: '' }));
    try {
      const res = await resolvePlaylistDrift(
        link.link_id,
        {
          action,
          revision: link.revision,
          approved: true,
          idempotency_key: idempotencyKey,
        },
        authToken
      );
      let summary = '';
      if (action === 'reimport') {
        summary = `Merged ${formatCount(res.imported_count || 0)} new · ${formatCount(res.matched_count || 0)} matched · ${formatCount(res.duplicate_count || 0)} duplicates · ${formatCount(res.skipped_count || 0)} skipped.`;
        if (res.retained_local_discrepancies && res.discrepancy_note) {
          summary += ` ${res.discrepancy_note}`;
        }
      } else {
        summary = res.relinked
          ? `Created a new ${link.platform} copy (${formatCount(res.tracks_processed || 0)} / ${formatCount(res.total_count || 0)} tracks) and linked it.`
          : `Export finished partially (${formatCount(res.tracks_processed || 0)} / ${formatCount(res.total_count || 0)} tracks). Your existing link was preserved.`;
      }
      if (res.idempotent_replay) {
        summary += ' (Replayed previous result safely.)';
      }
      setResultsByLink((prev) => ({
        ...prev,
        [link.link_id]: {
          text: summary,
          externalUrl: res.external_playlist_url || null,
        },
      }));
      onResolved?.();
      await onRefresh?.();
    } catch (err) {
      if (err?.code === 'STALE_REVISION') {
        setErrorByLink((prev) => ({
          ...prev,
          [link.link_id]: 'This playlist changed while open. Refreshing latest differences…',
        }));
        await onRefresh?.();
      } else {
        setErrorByLink((prev) => ({
          ...prev,
          [link.link_id]: apiErrorText(err, 'Resolution failed.'),
        }));
      }
    } finally {
      setBusyKey('');
    }
  }

  const visibleLinks = links.filter((l) => l && l.status !== 'clean');

  return (
    <Dialog open={open} onClose={onClose} labelledBy="drift-modal-title" wide>
      <div className="dialog-head">
        <div>
          <p className="dialog-kicker">Playlist sync check</p>
          <h2 id="drift-modal-title" className="dialog-title">Playlist differences detected</h2>
        </div>
        <div className="flex items-center gap-2">
          {onRefresh && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={onRefresh}>
              <RefreshIcon width={13} height={13} />
              Recheck
            </button>
          )}
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close drift dialog">
            <CloseIcon width={15} height={15} />
          </button>
        </div>
      </div>

      <div className="dialog-body">
        <p className="field-hint">
          OmniStream never overwrites provider playlists or deletes local tracks automatically. Review each change below and approve an action only if you want it.
        </p>

        {partial && (
          <div className="alert alert-warn mt-3" role="status">
            Some remote playlists could not be fetched completely within the check budget. Incomplete links are marked conservatively and will not claim drift.
          </div>
        )}

        {visibleLinks.length === 0 ? (
          <div className="state-block mt-3">
            <span className="state-icon"><DriftIcon /></span>
            <p className="state-text">No active playlist differences to review right now.</p>
          </div>
        ) : (
          <div className="drift-list mt-4">
            {visibleLinks.map((link) => {
              const isBusy = Boolean(busyKey);
              const approved = Boolean(link.revision) && approvedRevisionByLink[link.link_id] === link.revision;
              const resInfo = resultsByLink[link.link_id];
              const errText = errorByLink[link.link_id];
              const canReimport = Boolean(link.capabilities?.can_reimport) && link.status === 'drift';
              const canExportCopy =
                Boolean(link.capabilities?.can_export_copy) &&
                Boolean(link.capabilities?.export_scope_granted) &&
                link.status === 'drift';

              return (
                <article key={link.link_id} className="drift-card">
                  <div className="drift-card-head">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <ProviderMark platform={link.platform} />
                        <h3 className="drift-card-title">{link.title}</h3>
                        <span className={`badge ${link.status === 'drift' ? 'badge-demo' : link.status === 'disconnected' ? 'badge-muted' : 'badge-signal'}`}>
                          {link.status === 'drift' ? 'Changes detected' : link.status === 'disconnected' ? 'Disconnected' : 'Unknown baseline'}
                        </span>
                        {link.suppressed && (
                          <span className="badge badge-muted">
                            {link.suppression_reason === 'dismissed' ? 'Dismissed' : 'Snoozed'}
                          </span>
                        )}
                      </div>
                      <p className="field-hint mt-1">
                        {link.status === 'drift'
                          ? summarizeChanges(link.changes)
                          : link.status === 'disconnected'
                            ? 'Reconnect the same provider account to check this playlist.'
                            : 'No verified baseline snapshot yet. Re-importing or exporting establishes a baseline.'}
                      </p>
                    </div>
                  </div>

                  {link.status === 'drift' && (
                    <label className="check-row mt-3">
                      <input
                        type="checkbox"
                        checked={approved}
                        onChange={(e) => {
                          const revision = e.target.checked ? link.revision : null;
                          setApprovedRevisionByLink((prev) => ({ ...prev, [link.link_id]: revision }));
                        }}
                      />
                      <span>
                        I approve this action for <strong>{link.title}</strong>. Re-import merges only (never deletes local tracks); Export copy creates a new {link.platform} playlist and keeps the old one untouched.
                      </span>
                    </label>
                  )}

                  {errText && (
                    <div className="alert alert-error mt-2" role="alert">
                      <AlertIcon width={14} height={14} className="inline mr-1" />
                      {errText}
                    </div>
                  )}

                  {resInfo && (
                    <div className="alert alert-info mt-2" role="status">
                      <p>{typeof resInfo === 'string' ? resInfo : resInfo.text}</p>
                      {typeof resInfo === 'object' && resInfo.externalUrl && (
                        <a
                          href={resInfo.externalUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="btn btn-secondary btn-sm mt-2"
                        >
                          Open new copy on {link.platform}
                          <ExternalIcon />
                        </a>
                      )}
                    </div>
                  )}

                  <div className="drift-card-actions mt-3">
                    {link.status === 'drift' && (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={!approved || !canReimport || isBusy}
                          onClick={() => handleResolve(link, 'reimport')}
                        >
                          {busyKey === `${link.link_id}:reimport` && <span className="spinner" aria-hidden="true" />}
                          Merge from {link.platform}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={!approved || !canExportCopy || isBusy}
                          title={!link.capabilities?.export_scope_granted ? `Reconnect ${link.platform} with export permission first` : undefined}
                          onClick={() => handleResolve(link, 'export_copy')}
                        >
                          {busyKey === `${link.link_id}:export_copy` && <span className="spinner" aria-hidden="true" />}
                          Export as new copy
                        </button>
                      </>
                    )}
                    {link.revision && (
                      <>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={isBusy}
                          onClick={() => handleSuppress(link, 'snooze')}
                        >
                          Snooze 24h
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={isBusy}
                          onClick={() => handleSuppress(link, 'dismiss')}
                        >
                          Dismiss
                        </button>
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </Dialog>
  );
}
