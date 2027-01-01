import { sanitizeSessionUrl } from './playbackSession.js';

export const QUALIFIED_LISTEN_MIN_SECONDS = 30;
export const QUALIFIED_LISTEN_MIN_RATIO = 0.9;
export const FEEDBACK_SKIP_MIN_SECONDS = 5;
export const FEEDBACK_COMPLETE_MIN_RATIO = 0.85;
const MAX_PROGRESS_STEP_SECONDS = 5;
const FULL_MODE_PLATFORMS = new Set(['Local_Upload', 'Spotify', 'YouTube', 'SoundCloud']);

export function getBrowserTimezone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof tz === 'string' && tz.trim() ? tz.trim() : 'UTC';
  } catch {
    return 'UTC';
  }
}

export function generateOccurrenceId() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function getKnownTrackDurationSeconds(track, reportedDurationSeconds = 0) {
  const reported = Number(reportedDurationSeconds);
  if (Number.isFinite(reported) && reported > 0) return reported;
  const sec = Number(track?.duration_seconds);
  if (Number.isFinite(sec) && sec > 0) return sec;
  const ms = Number(track?.duration_ms);
  if (Number.isFinite(ms) && ms > 0) return ms / 1000;
  return 0;
}

export function isQualifiedListen(measuredSeconds, durationSeconds = 0, options = {}) {
  if (options?.isPreview) return false;
  const measured = Number(measuredSeconds);
  if (!Number.isFinite(measured) || measured <= 0) return false;
  if (measured >= QUALIFIED_LISTEN_MIN_SECONDS) return true;
  const duration = Number(durationSeconds);
  if (Number.isFinite(duration) && duration > 0 && measured >= duration * QUALIFIED_LISTEN_MIN_RATIO) {
    return true;
  }
  return false;
}

export function createOccurrenceState({
  occurrenceId = generateOccurrenceId(),
  measuredSeconds = 0,
  ackedDurationSeconds = 0,
  acceptedIdentity = null,
  accountScope = '',
  userId = null,
  lastSyncedAt = 0,
  track = null,
  stream = null,
  isPreview = false,
  sourceFallback = false,
  feedbackSent = false,
  sourceIntentToken = null,
  contextGrant = null,
} = {}) {
  const normalizedAcceptedIdentity = acceptedIdentity && typeof acceptedIdentity === 'object'
    ? {
        masterTrackId: acceptedIdentity.masterTrackId != null && Number.isInteger(Number(acceptedIdentity.masterTrackId))
          ? Number(acceptedIdentity.masterTrackId)
          : null,
        sourceUsed: String(acceptedIdentity.sourceUsed || ''),
        externalId: acceptedIdentity.externalId ? String(acceptedIdentity.externalId) : '',
      }
    : null;
  const resolvedArtworkRaw = track?._kind === 'live' ? track?.artwork_url : track?.cover_art_url;
  const safeArtwork = resolvedArtworkRaw && !String(resolvedArtworkRaw).includes('cdn.omnistream.local')
    ? (sanitizeSessionUrl(resolvedArtworkRaw) || '')
    : '';
  return {
    occurrenceId,
    measuredSeconds: Math.max(Number(measuredSeconds) || 0, 0),
    ackedDurationSeconds: Math.max(Number(ackedDurationSeconds) || 0, 0),
    acceptedIdentity: normalizedAcceptedIdentity,
    accountScope: accountScope != null && String(accountScope).trim() !== '' ? String(accountScope).trim() : (userId != null ? String(userId) : ''),
    userId: userId ?? null,
    lastSyncedAt: Number(lastSyncedAt) || 0,
    lastPositionSeconds: null,
    submitted: Boolean(normalizedAcceptedIdentity),
    submitting: false,
    feedbackSent: Boolean(feedbackSent),
    feedbackSubmitting: false,
    isPreview: Boolean(isPreview),
    sourceFallback: Boolean(sourceFallback),
    masterTrackId: track?.master_track_id != null ? Number(track.master_track_id) : null,
    sourceUsed: stream?.platform || track?.provider || '',
    externalId: stream?.external_track_id || track?.external_id || '',
    trackTitle: track?.title || '',
    trackArtists: Array.isArray(track?.artists) ? track.artists.join(', ') : (track?.artists || ''),
    artworkUrl: safeArtwork,
    durationSeconds: getKnownTrackDurationSeconds(track),
    // In-memory playback evidence lease state (never persisted to localStorage)
    evidenceLeaseToken: null,
    evidenceLeaseStatus: 'idle',
    evidenceSeq: 0,
    pendingEvidenceDeltaMs: 0,
    evidenceSourceUsed: '',
    evidenceExternalId: '',
    evidenceAdapter: '',
    evidenceSourceIntentToken: sourceIntentToken || null,
    evidenceContextGrant: contextGrant || track?.context_grant || null,
    evidenceStarting: false,
    evidenceCheckpointInFlight: false,
    evidenceTimezone: getBrowserTimezone(),
  };
}

export function shouldSyncOccurrenceDuration(state, { force = false, minDeltaSeconds = 15 } = {}) {
  if (!state?.occurrenceId || state.isPreview) return false;
  const rounded = Math.round(Number(state.measuredSeconds) || 0);
  if (rounded <= 0) return false;
  const acked = Math.max(Number(state.ackedDurationSeconds) || 0, 0);
  if (rounded <= acked) return false;
  if (!state.acceptedIdentity) {
    return isQualifiedListen(state.measuredSeconds, state.durationSeconds, { isPreview: state.isPreview });
  }
  if (force) return true;
  const minDelta = Math.max(1, Number(minDeltaSeconds) || 15);
  return rounded - acked >= minDelta;
}

export function buildOccurrenceUpdatePayload(state, track, stream, { updateOnly = false } = {}) {
  if (!state?.occurrenceId) return null;
  const locked = state.acceptedIdentity || null;
  const sourceUsed = locked?.sourceUsed || stream?.platform || state.sourceUsed || track?.provider || '';
  if (!sourceUsed) return null;
  const masterTrackId = locked
    ? locked.masterTrackId
    : (track?.master_track_id != null ? Number(track.master_track_id) : state.masterTrackId);
  const externalId = locked
    ? (locked.externalId || undefined)
    : (stream?.external_track_id || track?.external_id || state.externalId || undefined);
  const durationSeconds = Math.max(1, Math.round(Number(state.measuredSeconds) || 0));
  const title = track?.title || state.trackTitle || undefined;
  const artistsRaw = track?.artists ?? state.trackArtists;
  const artists = Array.isArray(artistsRaw) ? artistsRaw.join(', ') : (artistsRaw || undefined);
  const artworkRaw = track?._kind === 'live'
    ? (track?.artwork_url || state.artworkUrl)
    : (track?.cover_art_url || track?.artwork_url || state.artworkUrl);
  const artworkUrl = artworkRaw && !String(artworkRaw).includes('cdn.omnistream.local')
    ? (sanitizeSessionUrl(artworkRaw) || undefined)
    : undefined;
  const rawCanonicalUrl = sanitizeSessionUrl(stream?.canonical_url || track?.canonical_url);
  const canonicalUrl = rawCanonicalUrl && rawCanonicalUrl.startsWith('https://') ? rawCanonicalUrl : undefined;

  return {
    occurrence_id: state.occurrenceId,
    ...(masterTrackId != null && Number.isInteger(masterTrackId) ? { master_track_id: masterTrackId } : {}),
    source_used: sourceUsed,
    ...(externalId ? { external_id: String(externalId) } : {}),
    ...(canonicalUrl ? { canonical_url: canonicalUrl } : {}),
    duration_listened_seconds: durationSeconds,
    update_only: Boolean(updateOnly),
    ...(title ? { track_title: String(title).slice(0, 255) } : {}),
    ...(artists ? { track_artists: String(artists).slice(0, 255) } : {}),
    ...(artworkUrl ? { artwork_url: artworkUrl } : {}),
  };
}

export function canSendFeedback(occ) {
  if (!occ?.occurrenceId) return false;
  if (occ.feedbackSent || occ.feedbackSubmitting) return false;
  if (occ.isPreview || occ.sourceFallback) return false;
  const sourceUsed = String(occ.sourceUsed || '');
  if (!FULL_MODE_PLATFORMS.has(sourceUsed)) return false;
  const measured = Number(occ.measuredSeconds);
  return Number.isFinite(measured) && measured > 0;
}

export function isCompletionFeedback(occ, durationSeconds = 0) {
  if (!canSendFeedback(occ)) return false;
  const dur = Number(durationSeconds) || Number(occ.durationSeconds) || 0;
  if (!Number.isFinite(dur) || dur <= 0) return false;
  const measured = Number(occ.measuredSeconds) || 0;
  const threshold = Math.min(dur * FEEDBACK_COMPLETE_MIN_RATIO, Math.max(dur - 5, dur * 0.8));
  return measured >= threshold;
}

export function shouldSendSkipFeedback(occ, durationSeconds = 0) {
  if (!canSendFeedback(occ)) return false;
  const measured = Number(occ.measuredSeconds) || 0;
  if (measured < FEEDBACK_SKIP_MIN_SECONDS) return false;
  const dur = Number(durationSeconds) || Number(occ.durationSeconds) || 0;
  if (Number.isFinite(dur) && dur > 0 && isCompletionFeedback(occ, dur)) return false;
  return true;
}

export function buildFeedbackPayload(occ, outcome, track, stream) {
  if (!occ?.occurrenceId) return null;
  if (outcome !== 'skipped' && outcome !== 'completed') return null;
  if (!canSendFeedback(occ)) return null;
  const sourceUsed = stream?.platform || occ.sourceUsed || track?.provider || '';
  if (!FULL_MODE_PLATFORMS.has(sourceUsed)) return null;
  const masterTrackId = track?.master_track_id != null
    ? Number(track.master_track_id)
    : occ.masterTrackId;
  const externalId = stream?.external_track_id || track?.external_id || occ.externalId || undefined;
  if (masterTrackId == null && !externalId) return null;
  const durationSeconds = getKnownTrackDurationSeconds(track, occ.durationSeconds);

  return {
    occurrence_id: occ.occurrenceId,
    outcome,
    source_used: sourceUsed,
    ...(masterTrackId != null && Number.isInteger(masterTrackId) ? { master_track_id: masterTrackId } : {}),
    ...(externalId ? { external_id: String(externalId) } : {}),
    measured_seconds: Math.max(1, Math.round(Number(occ.measuredSeconds) || 0)),
    duration_seconds: Math.max(0, Math.round(Number(durationSeconds) || 0)),
  };
}

export function advanceOccurrenceProgress(state, { positionSeconds, durationSeconds = 0, isPlaying = false, isPreview = false } = {}) {
  if (!state) return { state, delta: 0, qualified: false };
  const next = { ...state };
  if (durationSeconds > 0 && Number.isFinite(Number(durationSeconds))) {
    next.durationSeconds = Number(durationSeconds);
  }
  if (isPreview) {
    next.isPreview = true;
  }
  const pos = Number(positionSeconds);
  if (!Number.isFinite(pos) || pos < 0) {
    return { state: next, delta: 0, qualified: isQualifiedListen(next.measuredSeconds, next.durationSeconds, { isPreview: next.isPreview }) };
  }

  let delta = 0;
  if (isPlaying && next.lastPositionSeconds !== null) {
    const rawDelta = pos - next.lastPositionSeconds;
    if (rawDelta > 0 && rawDelta <= MAX_PROGRESS_STEP_SECONDS) {
      delta = rawDelta;
      next.measuredSeconds += rawDelta;
    }
  }
  next.lastPositionSeconds = pos;

  return {
    state: next,
    delta,
    qualified: isQualifiedListen(next.measuredSeconds, next.durationSeconds, { isPreview: next.isPreview }),
  };
}

export function buildOccurrencePayload(state, track, stream) {
  if (!state?.occurrenceId) return null;
  const sourceUsed = stream?.platform || state.sourceUsed || track?.provider || '';
  if (!sourceUsed) return null;
  const masterTrackId = track?.master_track_id != null
    ? Number(track.master_track_id)
    : state.masterTrackId;
  const externalId = stream?.external_track_id || track?.external_id || state.externalId || undefined;
  const title = track?.title || state.trackTitle || undefined;
  const artistsRaw = track?.artists ?? state.trackArtists;
  const artists = Array.isArray(artistsRaw) ? artistsRaw.join(', ') : (artistsRaw || undefined);
  const artworkRaw = track?._kind === 'live' ? track?.artwork_url : (track?.cover_art_url || state.artworkUrl);
  const artworkUrl = sanitizeSessionUrl(artworkRaw) || undefined;

  return {
    occurrence_id: state.occurrenceId,
    ...(masterTrackId != null && Number.isInteger(masterTrackId) ? { master_track_id: masterTrackId } : {}),
    source_used: sourceUsed,
    ...(externalId ? { external_id: String(externalId) } : {}),
    duration_listened_seconds: Math.max(1, Math.round(state.measuredSeconds)),
    ...(title ? { track_title: String(title).slice(0, 255) } : {}),
    ...(artists ? { track_artists: String(artists).slice(0, 255) } : {}),
    ...(artworkUrl ? { artwork_url: artworkUrl } : {}),
  };
}

export function buildStatsKey(track) {
  if (!track) return '';
  if (track.master_track_id != null) {
    return `local:${track.master_track_id}`;
  }
  const provider = track.provider || '';
  const externalId = track.external_id || '';
  if (provider && externalId) {
    return `live:${provider}:${externalId}`;
  }
  return '';
}
