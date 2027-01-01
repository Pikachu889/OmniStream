export const OBSERVED_STATES = Object.freeze([
  'idle',
  'loading',
  'ready',
  'buffering',
  'playing',
  'paused',
  'stalled',
  'autoplay_blocked',
  'recovering',
  'ended',
  'error',
]);

export const STALL_THRESHOLD_MS = 8000;
export const MAX_STALL_RECOVERIES = 2;

const MUTE_CAPABLE_PLATFORMS = new Set(['Local_Upload', 'YouTube', 'SoundCloud']);

export function supportsMuteDetection(platform) {
  return MUTE_CAPABLE_PLATFORMS.has(String(platform || ''));
}

export function createAdapterFence({ playbackIdentity = '', sourceGeneration = 0, ownerEpoch = 0 } = {}) {
  return Object.freeze({
    playbackIdentity: String(playbackIdentity || ''),
    sourceGeneration: Number(sourceGeneration) || 0,
    ownerEpoch: Number(ownerEpoch) || 0,
  });
}

export function isFenceValid(currentFence, eventFence, isAudioOwner = false) {
  if (!isAudioOwner) return false;
  if (!currentFence || !eventFence) return false;
  if (String(eventFence.playbackIdentity || '') !== String(currentFence.playbackIdentity || '')) {
    return false;
  }
  if ((Number(eventFence.sourceGeneration) || 0) !== (Number(currentFence.sourceGeneration) || 0)) {
    return false;
  }
  if ((Number(eventFence.ownerEpoch) || 0) !== (Number(currentFence.ownerEpoch) || 0)) {
    return false;
  }
  return true;
}

export function evaluateMuteHonesty({ platform = '', observedMuted = null, intentionalMute = false } = {}) {
  if (!supportsMuteDetection(platform)) {
    return {
      supportsMute: false,
      unexpectedMute: null,
      observedMuted: null,
      message: '',
    };
  }
  const mutedBool = typeof observedMuted === 'boolean' ? observedMuted : null;
  const unexpected = mutedBool === true && !intentionalMute;
  return {
    supportsMute: true,
    unexpectedMute: unexpected,
    observedMuted: mutedBool,
    message: unexpected
      ? 'Player audio is muted unexpectedly. Unmute in OmniStream or the player controls.'
      : '',
  };
}

export function createPlaybackMachineState(overrides = {}) {
  const platform = String(overrides.platform || '');
  const supportsMute = supportsMuteDetection(platform);
  return {
    requestedPlaying: Boolean(overrides.requestedPlaying),
    intentAcked: false,
    actualPlaying: false,
    observedState: overrides.observedState || 'idle',
    adapterReady: false,
    confirmedPositionSeconds: Math.max(0, Number(overrides.confirmedPositionSeconds) || 0),
    confirmedDurationSeconds: Math.max(0, Number(overrides.confirmedDurationSeconds) || 0),
    lastProgressAdvanceAt: null,
    stallCount: 0,
    maxStallRecoveries: MAX_STALL_RECOVERIES,
    intentionalMute: Boolean(overrides.intentionalMute),
    unexpectedMute: supportsMute ? false : null,
    supportsMute,
    platform,
    fence: createAdapterFence(overrides.fence),
    lastReason: '',
  };
}

export function shouldAcceptProgressSample(state, sample = {}, { currentFence = null, isAudioOwner = false } = {}) {
  const fenceToCheck = currentFence || state?.fence;
  const eventFence = sample?.fence || (
    sample?.playbackIdentity !== undefined || sample?.sourceGeneration !== undefined || sample?.ownerEpoch !== undefined
      ? {
          playbackIdentity: sample.playbackIdentity,
          sourceGeneration: sample.sourceGeneration,
          ownerEpoch: sample.ownerEpoch ?? fenceToCheck?.ownerEpoch,
        }
      : null
  );

  if (!isFenceValid(fenceToCheck, eventFence, isAudioOwner)) {
    return { accepted: false, kind: 'rejected_fence', updateDisplayClock: false, advanceEvidence: false };
  }

  const pos = Number(sample.positionSeconds);
  const dur = Number(sample.durationSeconds);
  const validPos = Number.isFinite(pos) && pos >= 0;
  const validDur = Number.isFinite(dur) && dur > 0;

  if (sample.ended === true) {
    return {
      accepted: true,
      kind: 'ended',
      updateDisplayClock: validPos || validDur,
      advanceEvidence: false,
    };
  }

  if (sample.seekAck === true) {
    return {
      accepted: true,
      kind: 'seek_ack',
      updateDisplayClock: validPos || validDur,
      advanceEvidence: false,
    };
  }

  const unexpectedMute = typeof sample.observedMuted === 'boolean'
    ? evaluateMuteHonesty({
      platform: sample.platform || state?.platform,
      observedMuted: sample.observedMuted,
      intentionalMute: state?.intentionalMute,
    }).unexpectedMute
    : state?.unexpectedMute === true && !state?.intentionalMute;
  if (unexpectedMute) {
    return { accepted: false, kind: 'rejected_unexpected_mute', updateDisplayClock: false, advanceEvidence: false };
  }

  const isReady = sample.adapterReady !== false && (sample.adapterReady === true || state?.adapterReady === true);
  const isPlaying = sample.adapterPlaying === true;
  if (!isReady || !isPlaying) {
    return {
      accepted: false,
      kind: !isReady ? 'rejected_unready' : 'rejected_not_playing',
      updateDisplayClock: false,
      advanceEvidence: false,
    };
  }

  if (state && ['paused', 'stalled', 'buffering', 'error', 'autoplay_blocked'].includes(state.observedState)) {
    // Allow transition out of transient state ONLY if sample explicitly reports ready + playing
    if (sample.adapterReady !== true) {
      return {
        accepted: false,
        kind: 'rejected_state',
        updateDisplayClock: false,
        advanceEvidence: false,
      };
    }
  }

  if (!validPos && !validDur) {
    return { accepted: false, kind: 'rejected_invalid_values', updateDisplayClock: false, advanceEvidence: false };
  }
  if (['stalled', 'recovering'].includes(state?.observedState)
    && (!validPos || pos <= state.confirmedPositionSeconds + 0.05)) {
    return { accepted: false, kind: 'rejected_stalled', updateDisplayClock: false, advanceEvidence: false };
  }

  return {
    accepted: true,
    kind: 'playing',
    updateDisplayClock: true,
    advanceEvidence: true,
  };
}

export function reducePlaybackState(state, event = {}) {
  const now = Number.isFinite(Number(event.now)) ? Number(event.now) : Date.now();
  const type = event.type;

  // Layout resize, panel toggle, drawer toggle, tab blur/focus, or same-account auth refresh MUST NOT pause playback
  if (type === 'SYSTEM_NON_PAUSE_EVENT') {
    return state;
  }

  if (type === 'RESET_FOR_TRACK') {
    const platform = String(event.platform || '');
    const supportsMute = supportsMuteDetection(platform);
    return createPlaybackMachineState({
      requestedPlaying: Boolean(event.requestedPlaying),
      observedState: event.requestedPlaying ? 'loading' : 'idle',
      confirmedPositionSeconds: event.preservePosition ? state.confirmedPositionSeconds : 0,
      confirmedDurationSeconds: event.preservePosition ? state.confirmedDurationSeconds : 0,
      intentionalMute: state.intentionalMute,
      platform,
      fence: createAdapterFence(event.fence),
      supportsMute,
    });
  }

  if (type === 'SET_REQUESTED_PLAYING') {
    const nextIntent = Boolean(event.requestedPlaying);
    return {
      ...state,
      requestedPlaying: nextIntent,
      intentAcked: nextIntent ? state.intentAcked : false,
      observedState: nextIntent
        ? (state.actualPlaying ? 'playing' : (state.observedState === 'error' ? 'loading' : state.observedState === 'paused' || state.observedState === 'idle' ? 'loading' : state.observedState))
        : (state.observedState === 'ended' ? 'ended' : 'paused'),
      actualPlaying: nextIntent ? state.actualPlaying : false,
      lastProgressAdvanceAt: nextIntent ? now : null,
      lastReason: event.reason || '',
    };
  }

  if (type === 'ADAPTER_LOADING') {
    return {
      ...state,
      adapterReady: false,
      actualPlaying: false,
      observedState: 'loading',
      lastReason: event.reason || '',
    };
  }

  if (type === 'ADAPTER_READY') {
    return {
      ...state,
      adapterReady: true,
      observedState: state.actualPlaying ? 'playing' : (state.requestedPlaying ? 'ready' : 'ready'),
      lastReason: '',
    };
  }

  if (type === 'ADAPTER_INTENT_ACK') {
    return {
      ...state,
      intentAcked: true,
      lastProgressAdvanceAt: state.lastProgressAdvanceAt ?? now,
    };
  }

  if (type === 'ADAPTER_BUFFERING') {
    return {
      ...state,
      actualPlaying: false,
      observedState: 'buffering',
      lastReason: event.reason || '',
    };
  }

  if (type === 'ADAPTER_PLAYING') {
    if (['stalled', 'recovering'].includes(state.observedState)) return state;
    return {
      ...state,
      adapterReady: true,
      intentAcked: true,
      actualPlaying: true,
      observedState: 'playing',
      lastProgressAdvanceAt: state.lastProgressAdvanceAt ?? now,
      lastReason: '',
    };
  }

  if (type === 'ADAPTER_PAUSED') {
    return {
      ...state,
      actualPlaying: false,
      observedState: 'paused',
      lastProgressAdvanceAt: null,
      lastReason: event.reason || '',
    };
  }

  if (type === 'ADAPTER_AUTOPLAY_BLOCKED') {
    return {
      ...state,
      requestedPlaying: false,
      intentAcked: false,
      actualPlaying: false,
      observedState: 'autoplay_blocked',
      lastProgressAdvanceAt: null,
      lastReason: event.reason || 'Browser blocked autoplay.',
    };
  }

  if (type === 'ADAPTER_ENDED') {
    const dur = Number(event.durationSeconds);
    const pos = Number(event.positionSeconds);
    return {
      ...state,
      requestedPlaying: false,
      intentAcked: false,
      actualPlaying: false,
      observedState: 'ended',
      confirmedDurationSeconds: Number.isFinite(dur) && dur > 0 ? dur : state.confirmedDurationSeconds,
      confirmedPositionSeconds: Number.isFinite(pos) && pos >= 0
        ? pos
        : (Number.isFinite(dur) && dur > 0 ? dur : state.confirmedPositionSeconds),
      lastProgressAdvanceAt: null,
      lastReason: '',
    };
  }

  if (type === 'ADAPTER_ERROR') {
    return {
      ...state,
      actualPlaying: false,
      observedState: 'error',
      lastProgressAdvanceAt: null,
      lastReason: event.reason || 'Playback error.',
    };
  }

  if (type === 'PROGRESS_SAMPLE') {
    const check = shouldAcceptProgressSample(state, event.sample, {
      currentFence: event.currentFence || state.fence,
      isAudioOwner: event.isAudioOwner,
    });
    if (!check.accepted) {
      return state;
    }
    const pos = Number(event.sample?.positionSeconds);
    const dur = Number(event.sample?.durationSeconds);
    const nextPos = Number.isFinite(pos) && pos >= 0 ? pos : state.confirmedPositionSeconds;
    const nextDur = Number.isFinite(dur) && dur > 0 ? dur : state.confirmedDurationSeconds;
    const movedForward = nextPos > state.confirmedPositionSeconds + 0.05;

    if (check.kind === 'seek_ack') {
      return {
        ...state,
        confirmedPositionSeconds: nextPos,
        confirmedDurationSeconds: nextDur,
        lastProgressAdvanceAt: state.actualPlaying ? now : state.lastProgressAdvanceAt,
      };
    }

    if (check.kind === 'ended') {
      return {
        ...state,
        actualPlaying: false,
        observedState: 'ended',
        confirmedPositionSeconds: nextPos,
        confirmedDurationSeconds: nextDur,
        lastProgressAdvanceAt: null,
      };
    }

    return {
      ...state,
      adapterReady: true,
      intentAcked: true,
      actualPlaying: true,
      observedState: 'playing',
      confirmedPositionSeconds: nextPos,
      confirmedDurationSeconds: nextDur,
      stallCount: movedForward ? 0 : state.stallCount,
      lastProgressAdvanceAt: movedForward ? now : (state.lastProgressAdvanceAt ?? now),
      lastReason: '',
    };
  }

  if (type === 'TICK_STALL_CHECK') {
    const threshold = Number.isFinite(Number(event.thresholdMs)) ? Number(event.thresholdMs) : STALL_THRESHOLD_MS;
    if (!state.requestedPlaying) return state;
    if (['ended', 'error', 'autoplay_blocked', 'paused', 'idle'].includes(state.observedState)) {
      return state;
    }
    if (!state.adapterReady && state.observedState === 'loading') return state;
    const since = state.lastProgressAdvanceAt;
    if (since != null && now - since >= threshold) {
      if (state.observedState === 'recovering' && state.stallCount >= state.maxStallRecoveries) {
        return {
          ...state,
          actualPlaying: false,
          observedState: 'error',
          lastReason: 'Playback could not recover automatically. Retry or choose another source.',
        };
      }
      return {
        ...state,
        actualPlaying: false,
        observedState: 'stalled',
        lastReason: 'Playback stalled without forward progress.',
      };
    }
    return state;
  }

  if (type === 'START_RECOVERY') {
    if (state.stallCount >= state.maxStallRecoveries) {
      return {
        ...state,
        actualPlaying: false,
        observedState: 'error',
        lastReason: 'Playback could not recover automatically. Retry or choose another source.',
      };
    }
    return {
      ...state,
      actualPlaying: false,
      observedState: 'recovering',
      stallCount: state.stallCount + 1,
      lastProgressAdvanceAt: now,
      lastReason: `Recovering playback (attempt ${state.stallCount + 1} of ${state.maxStallRecoveries})…`,
    };
  }

  if (type === 'SET_INTENTIONAL_MUTE') {
    const nextMute = Boolean(event.muted);
    return {
      ...state,
      intentionalMute: nextMute,
      unexpectedMute: state.supportsMute ? (nextMute ? false : state.unexpectedMute) : null,
    };
  }

  if (type === 'MUTE_OBSERVED') {
    const honesty = evaluateMuteHonesty({
      platform: event.platform || state.platform,
      observedMuted: event.muted,
      intentionalMute: state.intentionalMute,
    });
    return {
      ...state,
      supportsMute: honesty.supportsMute,
      unexpectedMute: honesty.unexpectedMute,
    };
  }

  return state;
}

export function getPlaybackStatusLabel(state) {
  if (!state) return '';
  switch (state.observedState) {
    case 'loading':
      return 'Loading player…';
    case 'ready':
      return state.requestedPlaying ? 'Starting playback…' : 'Ready';
    case 'buffering':
      return 'Buffering…';
    case 'playing':
      return 'Playing';
    case 'paused':
      return 'Paused';
    case 'stalled':
      return 'Playback stalled';
    case 'autoplay_blocked':
      return 'Tap to play';
    case 'recovering':
      return state.lastReason || 'Recovering…';
    case 'ended':
      return 'Ended';
    case 'error':
      return state.lastReason || 'Playback error';
    default:
      return '';
  }
}

export function resolveUnifiedPlaybackStatus({
  track = null,
  stream = null,
  loading = false,
  fallbackLoading = false,
  error = '',
  fallbackExhausted = null,
  localAudioSrc = '',
  localNotice = '',
  hasEmbed = false,
  supportsVolume = false,
  unexpectedMute = null,
  observedState = 'idle',
  observedReason = '',
  isPlaying = false,
  restoredPaused = false,
  preferredPlatform = '',
  isDiscoveringSources = false,
  sourceDiscoveryError = '',
  platformLabel = '',
} = {}) {
  if (!track) return { text: 'Choose a track to start listening.', tone: '' };
  if (fallbackLoading) return { text: 'Finding alternate source…', tone: '' };
  if (loading && !stream) return { text: 'Finding a source…', tone: '' };
  if (fallbackExhausted) {
    return { text: fallbackExhausted.message || 'No alternate playable source found.', tone: 'is-error' };
  }
  if (error) return { text: error, tone: 'is-error' };
  if (!stream) return { text: 'No source resolved yet.', tone: 'is-warn' };

  const label = platformLabel || stream.platform || '';
  if (observedState === 'autoplay_blocked') {
    return { text: label ? `Tap to play · ${label}` : 'Tap to play · browser blocked autoplay.', tone: 'is-warn' };
  }
  if (supportsVolume && unexpectedMute === true) {
    return { text: label ? `Muted unexpectedly · ${label}` : 'Muted unexpectedly', tone: 'is-warn' };
  }
  if (observedState === 'stalled' || observedState === 'recovering' || observedState === 'error') {
    return { text: observedReason || getPlaybackStatusLabel({ observedState, lastReason: observedReason }), tone: 'is-warn' };
  }
  if (stream.platform === 'Local_Upload') {
    if (!localAudioSrc) {
      return { text: localNotice || 'Preparing your upload…', tone: 'is-warn' };
    }
    if (restoredPaused && !isPlaying) return { text: 'Session restored paused · press Play to resume.', tone: '' };
    const machineLabel = getPlaybackStatusLabel({ observedState, requestedPlaying: isPlaying, lastReason: observedReason });
    return { text: machineLabel || 'Ready in Now Playing', tone: '' };
  }
  if (!hasEmbed) {
    return { text: 'No in-room player for this source.', tone: 'is-warn' };
  }
  if (observedState === 'buffering') {
    return { text: label ? `Buffering · ${label}` : 'Buffering…', tone: '' };
  }
  if (restoredPaused && !isPlaying) {
    return { text: label ? `Restored paused · ${label}` : 'Restored paused', tone: '' };
  }
  if (observedState === 'playing') {
    return { text: label ? `Playing · ${label}` : 'Playing', tone: '' };
  }
  if (observedState === 'paused') {
    return { text: label ? `Paused · ${label}` : 'Paused', tone: '' };
  }
  if (observedState === 'ended') {
    return { text: label ? `Ended · ${label}` : 'Ended', tone: '' };
  }
  if (isDiscoveringSources) {
    return { text: label ? `Checking sources… (${label})` : 'Checking sources…', tone: '' };
  }
  if (sourceDiscoveryError) {
    return { text: sourceDiscoveryError, tone: 'is-warn' };
  }
  if (stream.fallback_triggered) {
    return {
      text: stream.fallback_from_platform
        ? `Fallback · ${stream.fallback_from_platform} → ${label}`
        : `Fallback source ready · ${label}`,
      tone: '',
    };
  }
  if (preferredPlatform) {
    return { text: label ? `Manual source · ${label}` : 'Manual source', tone: '' };
  }
  const machineLabel = getPlaybackStatusLabel({ observedState, requestedPlaying: isPlaying, lastReason: observedReason });
  return { text: machineLabel ? (label ? `${machineLabel} · ${label}` : machineLabel) : (label ? `Ready · ${label}` : 'Ready'), tone: '' };
}
