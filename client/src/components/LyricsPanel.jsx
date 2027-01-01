import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchTrackLyrics } from '../api';
import { getTrackInformationIdentity, isSafeHttpsUrl } from './SongCreditsDialog';
import SignalLoader from './ui/SignalLoader';
import { AlertIcon, ExternalIcon, RefreshIcon } from './ui/Icons';
import { formatDuration } from '../lib/format';

const LRC_TIMESTAMP_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
const LRC_OFFSET_RE = /^\[offset:\s*([+-]?\d+)\s*\]$/i;
const LRC_META_TAG_RE = /^\[(?:ar|ti|al|au|by|length|re|ve|id|offset):.*\]$/i;
const CLOCK_SUPPORTED_PLATFORMS = new Set(['Local_Upload', 'YouTube', 'SoundCloud', 'Spotify']);

function isSafeGeniusUrl(value) {
  if (!isSafeHttpsUrl(value)) return false;
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    return (host === 'genius.com' || host === 'www.genius.com') && parsed.pathname.length > 1;
  } catch {
    return false;
  }
}

export function parseLrcLines(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  let offsetMs = 0;
  const parsed = [];
  let sawBracketTimestamp = false;
  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const offsetMatch = trimmed.match(LRC_OFFSET_RE);
    if (offsetMatch) {
      const parsedOffset = Number(offsetMatch[1]);
      if (Number.isFinite(parsedOffset) && Math.abs(parsedOffset) <= 60_000) {
        offsetMs = parsedOffset;
      }
      continue;
    }

    if (LRC_META_TAG_RE.test(trimmed)) {
      continue;
    }

    LRC_TIMESTAMP_RE.lastIndex = 0;
    const timestamps = [];
    let match;
    while ((match = LRC_TIMESTAMP_RE.exec(trimmed)) !== null) {
      sawBracketTimestamp = true;
      const mins = Number(match[1]);
      const secs = Number(match[2]);
      const fracRaw = match[3] || '';
      if (!Number.isInteger(mins) || !Number.isInteger(secs) || secs >= 60) {
        continue;
      }
      const ms = fracRaw ? Number(fracRaw.padEnd(3, '0').slice(0, 3)) : 0;
      timestamps.push(Math.max(0, mins * 60_000 + secs * 1000 + ms - offsetMs));
    }

    if (timestamps.length === 0) continue;
    const text = trimmed.replace(LRC_TIMESTAMP_RE, '').trim();
    for (const timeMs of timestamps) {
      parsed.push({ time_ms: timeMs, text });
    }
  }
  if (!sawBracketTimestamp || parsed.length === 0) return null;
  parsed.sort((a, b) => a.time_ms - b.time_ms);
  return parsed;
}

function normalizeSyncedLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;
  const normalized = [];
  let prevTime = -1;
  for (const entry of lines) {
    const timeMs = Number(entry?.time_ms);
    if (!Number.isFinite(timeMs) || timeMs < 0 || timeMs < prevTime) return null;
    prevTime = timeMs;
    normalized.push({
      time_ms: timeMs,
      text: typeof entry?.text === 'string' ? entry.text : String(entry?.text ?? ''),
    });
  }
  return normalized.length > 0 ? normalized : null;
}

export default function LyricsPanel({
  active,
  track,
  stream,
  positionSeconds = 0,
  authToken = '',
  onMilestonesUnlocked,
}) {
  const [payload, setPayload] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const abortRef = useRef(null);
  const reqSeqRef = useRef(0);
  const activeLineRef = useRef(null);

  const identity = useMemo(() => getTrackInformationIdentity(track), [track]);
  const identityKey = identity ? `${identity.kind}:${identity.id}` : '';

  const loadLyrics = useCallback(async () => {
    if (!active || !identity) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++reqSeqRef.current;

    setLoading(true);
    setError('');
    try {
      const response = await fetchTrackLyrics(
        identity.kind,
        identity.id,
        authToken,
        controller.signal,
        { recordView: Boolean(authToken) }
      );
      if (controller.signal.aborted || seq !== reqSeqRef.current) return;
      setPayload(response || null);
      if (response?.new_milestones?.length > 0) {
        onMilestonesUnlocked?.(response);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || controller.signal.aborted || seq !== reqSeqRef.current) return;
      setPayload(null);
      setError(err?.message || 'Could not load lyrics for this track.');
    } finally {
      if (seq === reqSeqRef.current && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [active, identityKey, identity, authToken, onMilestonesUnlocked]);

  // Fetch ONLY while Lyrics tab is actively visible; abort on close or track switch
  useEffect(() => {
    if (!active || !identityKey) {
      abortRef.current?.abort();
      reqSeqRef.current += 1;
      setLoading(false);
      if (!identityKey) {
        setPayload(null);
        setError('');
      }
      return undefined;
    }
    setPayload(null);
    setError('');
    loadLyrics();
    return () => {
      abortRef.current?.abort();
      reqSeqRef.current += 1;
    };
  }, [active, identityKey, loadLyrics]);

  const syncedLines = useMemo(() => {
    if (!payload) return null;
    if (payload.status === 'synced') {
      const direct = normalizeSyncedLines(payload.lines);
      if (direct) return direct;
      if (typeof payload.text === 'string') return parseLrcLines(payload.text);
    }
    return null;
  }, [payload]);

  const effectiveStatus = useMemo(() => {
    if (!payload) return '';
    if (payload.status === 'synced' && !syncedLines) {
      return payload.text ? 'plain' : 'unavailable';
    }
    return payload.status || 'unavailable';
  }, [payload, syncedLines]);

  const platform = stream?.platform || '';
  const hasRealClock = CLOCK_SUPPORTED_PLATFORMS.has(platform) && Number.isFinite(Number(positionSeconds)) && Number(positionSeconds) >= 0;

  const activeLineIndex = useMemo(() => {
    if (!syncedLines || !hasRealClock) return -1;
    const posMs = Number(positionSeconds) * 1000;
    let found = -1;
    for (let i = 0; i < syncedLines.length; i += 1) {
      if (syncedLines[i].time_ms <= posMs) found = i;
      else break;
    }
    return found;
  }, [syncedLines, hasRealClock, positionSeconds]);

  useEffect(() => {
    if (!active || activeLineIndex < 0) return;
    activeLineRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [active, activeLineIndex]);

  if (!track) {
    return (
      <div className="state-block">
        <p className="state-text">
          Select a track to view its lyrics when available.
        </p>
      </div>
    );
  }

  if (!identity) {
    return (
      <div className="state-block" role="status">
        <p className="state-title">Lyrics unavailable</p>
        <p className="state-text">
          This track does not have a valid library or provider identifier for lyrics lookup.
        </p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="lyrics-loading" role="status" aria-live="polite">
        <SignalLoader label="Loading lyrics…" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="state-block" role="alert">
        <span className="state-icon">
          <AlertIcon />
        </span>
        <p className="state-title">Could not load lyrics</p>
        <p className="state-error-text">{error}</p>
        <button type="button" className="btn btn-secondary btn-sm" onClick={loadLyrics}>
          <RefreshIcon width={13} height={13} />
          Retry
        </button>
      </div>
    );
  }

  const source = payload?.source || null;
  const sourceUrl = source?.url && isSafeHttpsUrl(source.url) ? source.url : '';
  const geniusUrl = effectiveStatus === 'link_only' && source?.url && isSafeGeniusUrl(source.url)
    ? source.url
    : (effectiveStatus === 'link_only' && isSafeGeniusUrl(payload?.url) ? payload.url : '');

  return (
    <div className="lyrics-panel" aria-label="Track lyrics">
      <div className="lyrics-head">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-paper truncate">{track.title}</h2>
          <p className="text-xs text-muted truncate">
            {effectiveStatus === 'synced'
              ? 'Time-synced lyrics'
              : effectiveStatus === 'plain'
                ? 'Plain lyrics (unsynced)'
                : effectiveStatus === 'instrumental'
                  ? 'Instrumental'
                  : effectiveStatus === 'link_only'
                    ? 'External lyrics link'
                    : 'Lyrics unavailable'}
          </p>
        </div>
        <button
          type="button"
          className="icon-btn icon-btn-sm"
          onClick={loadLyrics}
          aria-label="Refresh lyrics"
          title="Refresh lyrics"
        >
          <RefreshIcon width={14} height={14} />
        </button>
      </div>

      {effectiveStatus === 'synced' && syncedLines && (
        <div className="lyrics-lines" role="region" aria-label="Synced lyrics">
          {!hasRealClock && (
            <p className="text-xs text-muted mb-2">
              Play this track to follow along with live timing.
            </p>
          )}
          {syncedLines.map((line, idx) => {
            const isCurrent = idx === activeLineIndex;
            const isPast = activeLineIndex >= 0 && idx < activeLineIndex;
            return (
              <p
                key={`${line.time_ms}-${idx}`}
                ref={isCurrent ? activeLineRef : undefined}
                className={`lyrics-line ${isCurrent ? 'is-current' : ''} ${isPast ? 'is-past' : ''}`.trim()}
                aria-current={isCurrent ? 'true' : undefined}
              >
                <span className="lyrics-time tabular">{formatDuration(line.time_ms / 1000)}</span>
                <span className="lyrics-text">{line.text || '♪'}</span>
              </p>
            );
          })}
        </div>
      )}

      {effectiveStatus === 'plain' && (
        <div className="lyrics-plain" role="region" aria-label="Plain lyrics">
          {String(payload?.text || '').split(/\r?\n/).map((line, idx) => (
            <p key={idx} className={line.trim() ? 'lyrics-plain-line' : 'lyrics-plain-break'}>
              {line.trim() ? line : '\u00a0'}
            </p>
          ))}
        </div>
      )}

      {effectiveStatus === 'instrumental' && (
        <div className="state-block" role="status">
          <p className="state-title">Instrumental track</p>
          <p className="state-text">
            {payload?.reason || 'No lyrics were listed because this track is marked instrumental.'}
          </p>
        </div>
      )}

      {effectiveStatus === 'link_only' && (
        <div className="lyrics-link-card" role="status">
          <p className="text-sm font-semibold text-paper">Read lyrics on Genius</p>
          <p className="text-xs text-secondary mt-1">
            {payload?.reason || 'Full lyrics text is hosted externally and not reproduced inline.'}
          </p>
          {geniusUrl ? (
            <a
              href={geniusUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-secondary btn-sm mt-3"
            >
              Open on Genius
              <ExternalIcon />
            </a>
          ) : (
            <p className="text-xs text-muted mt-2">No verified Genius URL was returned.</p>
          )}
        </div>
      )}

      {effectiveStatus === 'unavailable' && (
        <div className="state-block" role="status">
          <p className="state-title">No lyrics found</p>
          <p className="state-text">
            {payload?.reason || 'No matching lyrics were returned by configured providers.'}
          </p>
        </div>
      )}

      {source?.provider && (
        <footer className="lyrics-attribution">
          <span>Source: {source.provider}</span>
          {sourceUrl && (
            <a
              href={sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="credits-source-link"
            >
              <span>View source</span>
              <ExternalIcon width={11} height={11} />
            </a>
          )}
        </footer>
      )}
    </div>
  );
}
