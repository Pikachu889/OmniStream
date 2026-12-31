import { sanitizeSessionUrl } from './playbackSession.js';

export const QUALIFIED_LISTEN_MIN_SECONDS = 30;
export const QUALIFIED_LISTEN_MIN_RATIO = 0.9;
const MAX_PROGRESS_STEP_SECONDS = 5;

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
  track = null,
  stream = null,
  isPreview = false,
} = {}) {
  return {
    occurrenceId,
    measuredSeconds: Math.max(Number(measuredSeconds) || 0, 0),
    lastPositionSeconds: null,
    submitted: false,
    submitting: false,
    isPreview: Boolean(isPreview),
    masterTrackId: track?.master_track_id != null ? Number(track.master_track_id) : null,
    sourceUsed: stream?.platform || track?.provider || '',
    externalId: stream?.external_track_id || track?.external_id || '',
    trackTitle: track?.title || '',
    trackArtists: Array.isArray(track?.artists) ? track.artists.join(', ') : (track?.artists || ''),
    artworkUrl: sanitizeSessionUrl(track?._kind === 'live' ? track?.artwork_url : track?.cover_art_url) || '',
    durationSeconds: getKnownTrackDurationSeconds(track),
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
