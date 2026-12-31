import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchTrackCredits } from '../api';
import Dialog from './ui/Dialog';
import ProviderMark from './ui/ProviderMark';
import SignalLoader from './ui/SignalLoader';
import TrackArtwork from './ui/TrackArtwork';
import { AlertIcon, CheckIcon, CloseIcon, ExternalIcon, RefreshIcon } from './ui/Icons';
import { displayArtists } from '../lib/format';

const VALID_PROVIDER_KINDS = new Set(['Spotify', 'YouTube', 'SoundCloud']);
const TRACK_ID_PATTERNS = {
  local: /^[1-9]\d*$/,
  Spotify: /^[A-Za-z0-9]{22}$/,
  YouTube: /^[A-Za-z0-9_-]{11}$/,
  SoundCloud: /^\d{1,20}$/,
};

function isValidTrackId(kind, id) {
  if (typeof id !== 'string') return false;
  const pattern = TRACK_ID_PATTERNS[kind];
  if (!pattern || !pattern.test(id)) return false;
  if (kind === 'local') {
    const num = Number(id);
    return Number.isSafeInteger(num) && num > 0;
  }
  return true;
}

export function isSafeHttpsUrl(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

export function getTrackInformationIdentity(track) {
  if (!track || typeof track !== 'object') return null;
  if (track._kind !== 'live' && track.master_track_id != null) {
    const idStr = String(track.master_track_id).trim();
    if (isValidTrackId('local', idStr)) {
      return {
        kind: 'local',
        id: idStr,
        paramValue: `local:${idStr}`,
      };
    }
  }
  const provider = String(track.provider || '');
  const externalId = String(track.external_id || '').trim();
  if (VALID_PROVIDER_KINDS.has(provider) && isValidTrackId(provider, externalId)) {
    return {
      kind: provider,
      id: externalId,
      paramValue: `provider:${provider}:${externalId}`,
    };
  }
  if (track.master_track_id != null) {
    const idStr = String(track.master_track_id).trim();
    if (isValidTrackId('local', idStr)) {
      return {
        kind: 'local',
        id: idStr,
        paramValue: `local:${idStr}`,
      };
    }
  }
  return null;
}

export function parseCreditsParam(rawValue) {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.length > 260) return null;
  if (trimmed.startsWith('local:')) {
    const id = trimmed.slice('local:'.length);
    if (isValidTrackId('local', id)) {
      return { kind: 'local', id, paramValue: `local:${id}` };
    }
    return null;
  }
  if (trimmed.startsWith('provider:')) {
    const rest = trimmed.slice('provider:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) return null;
    const platform = rest.slice(0, sep);
    const id = rest.slice(sep + 1);
    if (!VALID_PROVIDER_KINDS.has(platform)) return null;
    if (!isValidTrackId(platform, id)) return null;
    return { kind: platform, id, paramValue: `provider:${platform}:${id}` };
  }
  return null;
}

function CopyLinkIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11.4 4.5" />
      <path d="M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07l1.42-1.42" />
    </svg>
  );
}

export default function SongCreditsDialog({
  open,
  target,
  seedTrack = null,
  authToken = '',
  onClose,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const abortRef = useRef(null);
  const reqSeqRef = useRef(0);
  const copyTimerRef = useRef(0);

  const loadCredits = useCallback(async () => {
    if (!target?.kind || !target?.id) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++reqSeqRef.current;

    setLoading(true);
    setError('');
    try {
      const response = await fetchTrackCredits(target.kind, target.id, authToken, controller.signal);
      if (controller.signal.aborted || seq !== reqSeqRef.current) return;
      setData(response || null);
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted || seq !== reqSeqRef.current) return;
      setData(null);
      setError(err?.message || 'Could not load song credits right now.');
    } finally {
      if (seq === reqSeqRef.current && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [target?.kind, target?.id, authToken]);

  useEffect(() => {
    if (!open || !target?.kind || !target?.id) {
      abortRef.current?.abort();
      setData(null);
      setError('');
      setLoading(false);
      setCopied(false);
      return undefined;
    }
    loadCredits();
    return () => {
      abortRef.current?.abort();
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, [open, target?.kind, target?.id, loadCredits]);

  const groupedCredits = useMemo(() => {
    const groups = new Map();
    for (const credit of data?.credits || []) {
      if (!credit?.name) continue;
      const role = String(credit.role || 'Contributor').trim() || 'Contributor';
      if (!groups.has(role)) groups.set(role, []);
      groups.get(role).push(credit);
    }
    return Array.from(groups.entries());
  }, [data?.credits]);

  const displayTrack = data?.track || seedTrack;
  const artistsText = displayArtists(displayTrack?.artists);
  const safeSources = (data?.sources || []).filter((s) => s?.provider && isSafeHttpsUrl(s.url));
  const release = data?.release || null;
  const status = data?.status || (loading ? 'loading' : error ? 'error' : 'empty');

  async function handleCopyLink() {
    if (!target?.paramValue || typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    url.searchParams.set('credits', target.paramValue);
    try {
      await navigator.clipboard?.writeText(url.toString());
      setCopied(true);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <Dialog open={open} onClose={onClose} labelledBy="credits-dialog-title">
      <div className="dialog-head">
        <div className="min-w-0">
          <p className="dialog-kicker">Song credits</p>
          <h2 id="credits-dialog-title" className="dialog-title">
            {displayTrack?.title || 'Track credits'}
          </h2>
          {displayTrack && (
            <p className="text-xs text-secondary mt-1 truncate">
              {artistsText}
              {displayTrack.album_title ? ` · ${displayTrack.album_title}` : ''}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {target?.paramValue && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleCopyLink}
              aria-label="Copy link to song credits"
            >
              {copied ? <CheckIcon width={14} height={14} /> : <CopyLinkIcon />}
              <span>{copied ? 'Copied' : 'Copy link'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="icon-btn icon-btn-sm"
            aria-label="Close song credits"
          >
            <CloseIcon width={16} height={16} />
          </button>
        </div>
      </div>

      <div className="dialog-body credits-body">
        {displayTrack && (
          <div className="credits-hero">
            <TrackArtwork
              src={displayTrack._kind === 'live' ? displayTrack.artwork_url : displayTrack.cover_art_url}
              title={displayTrack.title || 'Track'}
              artists={artistsText}
              size={56}
            />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                {target?.kind && target.kind !== 'local' && (
                  <ProviderMark platform={target.kind} />
                )}
                {target?.kind === 'local' && (
                  <span className="badge badge-signal">Library track</span>
                )}
                {status === 'partial' && (
                  <span className="badge badge-demo">Partial credits</span>
                )}
                {status === 'complete' && (
                  <span className="badge badge-ok">Verified sources</span>
                )}
              </div>
              <p className="text-xs text-muted mt-1.5">
                Showing only credits returned by attributed metadata providers.
              </p>
            </div>
          </div>
        )}

        {loading && (
          <div className="credits-loading" role="status" aria-live="polite">
            <SignalLoader label="Loading attributed credits…" />
          </div>
        )}

        {!loading && error && (
          <div className="state-block" role="alert">
            <span className="state-icon">
              <AlertIcon />
            </span>
            <h3 className="state-title">Could not load credits</h3>
            <p className="state-error-text">{error}</p>
            <div className="state-actions">
              <button type="button" className="btn btn-primary btn-sm" onClick={loadCredits}>
                <RefreshIcon width={13} height={13} />
                Retry
              </button>
            </div>
          </div>
        )}

        {!loading && !error && status === 'empty' && groupedCredits.length === 0 && !release && (
          <div className="state-block" role="status">
            <h3 className="state-title">No credits available yet</h3>
            <p className="state-text">
              Connected metadata sources did not return role or release credits for this track.
              OmniStream does not fabricate missing contributor information.
            </p>
            <div className="state-actions">
              <button type="button" className="btn btn-secondary btn-sm" onClick={loadCredits}>
                <RefreshIcon width={13} height={13} />
                Check again
              </button>
            </div>
          </div>
        )}

        {!loading && !error && (groupedCredits.length > 0 || release) && (
          <div className="credits-sections">
            {status === 'partial' && (
              <div className="alert alert-info" role="status">
                Partial credits returned. Additional roles were not provided by available sources.
              </div>
            )}

            {release && (
              <section className="credits-section" aria-label="Release details">
                <h3 className="credits-section-title">Release</h3>
                <div className="credits-release-card">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-paper">{release.title}</p>
                    <p className="text-xs text-secondary mt-0.5">
                      {[release.date, Array.isArray(release.labels) ? release.labels.join(', ') : release.labels]
                        .filter(Boolean)
                        .join(' · ') || 'No release date listed'}
                    </p>
                  </div>
                  {release.source?.provider && isSafeHttpsUrl(release.source.url) && (
                    <a
                      href={release.source.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-ghost btn-sm"
                    >
                      {release.source.provider}
                      <ExternalIcon />
                    </a>
                  )}
                </div>
              </section>
            )}

            {groupedCredits.length > 0 && (
              <section className="credits-section" aria-label="Contributors by role">
                <h3 className="credits-section-title">Contributors</h3>
                <dl className="credits-role-list">
                  {groupedCredits.map(([role, people]) => (
                    <div key={role} className="credits-role-group">
                      <dt className="credits-role-label">{role}</dt>
                      <dd className="credits-people-list">
                        {people.map((person, idx) => (
                          <div key={`${role}:${person.name}:${idx}`} className="credits-person-row">
                            <span className="credits-person-name">{person.name}</span>
                            {person.source?.provider && isSafeHttpsUrl(person.source.url) ? (
                              <a
                                href={person.source.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="credits-source-link"
                              >
                                <span>{person.source.provider}</span>
                                <ExternalIcon width={11} height={11} />
                              </a>
                            ) : person.source?.provider ? (
                              <span className="text-xs text-muted">{person.source.provider}</span>
                            ) : null}
                          </div>
                        ))}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            )}

            {safeSources.length > 0 && (
              <section className="credits-section credits-sources-footer" aria-label="Source attribution">
                <h3 className="credits-section-title">Sources</h3>
                <div className="flex flex-wrap gap-2">
                  {safeSources.map((src, idx) => (
                    <a
                      key={`${src.provider}:${src.url}:${idx}`}
                      href={src.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-secondary btn-sm"
                    >
                      {src.provider}
                      <ExternalIcon />
                    </a>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
