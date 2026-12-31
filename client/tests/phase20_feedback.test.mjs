import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEEDBACK_COMPLETE_MIN_RATIO,
  FEEDBACK_SKIP_MIN_SECONDS,
  QUALIFIED_LISTEN_MIN_RATIO,
  QUALIFIED_LISTEN_MIN_SECONDS,
  advanceOccurrenceProgress,
  buildFeedbackPayload,
  buildOccurrencePayload,
  buildStatsKey,
  canSendFeedback,
  createOccurrenceState,
  generateOccurrenceId,
  getKnownTrackDurationSeconds,
  isCompletionFeedback,
  isQualifiedListen,
  shouldSendSkipFeedback,
} from '../src/lib/listeningOccurrence.js';

const UUID = '11111111-2222-4333-8444-555555555555';
const track = {
  master_track_id: 42,
  provider: 'Spotify',
  external_id: 'AbCdEfGhIjKlMnOpQrStUv',
  title: 'Mock Track',
  artists: ['Mock Artist'],
  duration_seconds: 200,
  artwork_url: 'https://i.scdn.co/image/mock?token=secret',
};
const stream = { platform: 'Spotify', external_track_id: 'AbCdEfGhIjKlMnOpQrStUv' };

test('Phase 20: occurrence IDs are UUIDs and duration resolution prefers reported playback duration', () => {
  assert.match(generateOccurrenceId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(getKnownTrackDurationSeconds(track, 195), 195);
  assert.equal(getKnownTrackDurationSeconds(track, -1), 200);
  assert.equal(getKnownTrackDurationSeconds({ duration_ms: 181000 }), 181);
  assert.equal(getKnownTrackDurationSeconds({}), 0);
});

test('Phase 20: qualified listen requires 30s or 90% of short duration and excludes previews', () => {
  assert.equal(QUALIFIED_LISTEN_MIN_SECONDS, 30);
  assert.equal(QUALIFIED_LISTEN_MIN_RATIO, 0.9);
  assert.equal(isQualifiedListen(29, 200), false);
  assert.equal(isQualifiedListen(30, 200), true);
  assert.equal(isQualifiedListen(18, 20), true, '90% of a short track qualifies');
  assert.equal(isQualifiedListen(17.9, 20), false);
  assert.equal(isQualifiedListen(30, 200, { isPreview: true }), false, 'previews never qualify');
  assert.equal(isQualifiedListen(0, 200), false);
  assert.equal(isQualifiedListen(NaN, 200), false);
});

test('Phase 20: progress advances only while playing and caps 5s steps to resist seeks', () => {
  let state = createOccurrenceState({ occurrenceId: UUID, track, stream });
  assert.equal(state.sourceUsed, 'Spotify');
  assert.equal(state.externalId, stream.external_track_id);
  assert.equal(state.durationSeconds, 200);
  assert.equal(state.artworkUrl, '', 'live tracks use artwork_url, not cover_art_url');

  for (let t = 0; t <= 40; t += 5) {
    state = advanceOccurrenceProgress(state, { positionSeconds: t, durationSeconds: 200, isPlaying: true }).state;
  }
  assert.equal(state.measuredSeconds, 40);
  assert.equal(isQualifiedListen(state.measuredSeconds, state.durationSeconds), true);

  const paused = advanceOccurrenceProgress(state, { positionSeconds: 45, isPlaying: false });
  assert.equal(paused.delta, 0);
  assert.equal(paused.state.measuredSeconds, 40);

  const jumped = advanceOccurrenceProgress(state, { positionSeconds: 400, isPlaying: true });
  assert.equal(jumped.delta, 0, 'large seeks must not credit listening time');
  assert.equal(jumped.state.measuredSeconds, 40);

  const preview = advanceOccurrenceProgress(state, { positionSeconds: 405, isPlaying: true, isPreview: true });
  assert.equal(preview.state.isPreview, true);
  assert.equal(preview.qualified, false);
});

test('Phase 20: skip and completion feedback enforce distinct thresholds and platform gates', () => {
  assert.equal(FEEDBACK_SKIP_MIN_SECONDS, 5);
  assert.equal(FEEDBACK_COMPLETE_MIN_RATIO, 0.85);
  const occ = (measuredSeconds, overrides = {}) => ({
    ...createOccurrenceState({ occurrenceId: UUID, measuredSeconds, track, stream, ...overrides }),
    ...overrides,
  });

  assert.equal(canSendFeedback(occ(4)), true, 'feedback can be sent before the qualified-listen threshold');
  assert.equal(isCompletionFeedback(occ(4), 200), false);
  assert.equal(shouldSendSkipFeedback(occ(4), 200), false, 'skips under 5s produce no feedback');
  assert.equal(shouldSendSkipFeedback(occ(5), 200), true);
  assert.equal(isCompletionFeedback(occ(170), 200), true, '85% of 200s completes');
  assert.equal(shouldSendSkipFeedback(occ(170), 200), false, 'completion must not also emit a skip');
  assert.equal(isCompletionFeedback(occ(169), 200), false);

  // Short-track cap: threshold = min(dur * 0.85, max(dur - 5, dur * 0.8)).
  assert.equal(isCompletionFeedback(occ(16), 20), true);
  assert.equal(shouldSendSkipFeedback(occ(15), 20), true);

  for (const overrides of [
    { isPreview: true },
    { sourceFallback: true },
    { stream: { platform: 'Other' }, track: { ...track, provider: 'Other' } },
    { feedbackSent: true },
    { feedbackSubmitting: true },
    { measuredSeconds: 0 },
  ]) {
    assert.equal(canSendFeedback(occ(10, overrides)), false, `blocked by ${JSON.stringify(overrides)}`);
  }
  assert.equal(canSendFeedback(occ(10, { sourceUsed: 'SoundCloud', stream: { platform: 'SoundCloud' } })), true);
});

test('Phase 20: feedback payloads bind occurrence identity, full-mode source, and bounded numbers', () => {
  const occ = createOccurrenceState({ occurrenceId: UUID, measuredSeconds: 12.6, track, stream });
  const payload = buildFeedbackPayload(occ, 'skipped', track, stream);
  assert.deepEqual(payload, {
    occurrence_id: UUID,
    outcome: 'skipped',
    source_used: 'Spotify',
    master_track_id: 42,
    external_id: 'AbCdEfGhIjKlMnOpQrStUv',
    measured_seconds: 13,
    duration_seconds: 200,
  });
  assert.equal(buildFeedbackPayload(occ, 'completed', track, stream).outcome, 'completed');
  assert.equal(buildFeedbackPayload(occ, 'invalid', track, stream), null);
  assert.equal(buildFeedbackPayload(createOccurrenceState({ track, stream }), 'skipped', track, stream), null);
  const anonymous = createOccurrenceState({
    occurrenceId: UUID,
    measuredSeconds: 12,
    track: { title: 'Mock Track' },
    stream: { platform: 'SoundCloud' },
  });
  assert.equal(buildFeedbackPayload(anonymous, 'skipped', {}, { platform: 'SoundCloud' }), null,
    'missing master_track_id and external_id must not send ambiguous feedback');

  const occurrencePayload = buildOccurrencePayload(occ, track, stream);
  assert.equal(occurrencePayload.occurrence_id, UUID);
  assert.equal(occurrencePayload.duration_listened_seconds, 13);
  assert.equal(occurrencePayload.track_title, 'Mock Track');
  assert.equal(occurrencePayload.track_artists, 'Mock Artist');
  assert.equal(occurrencePayload.artwork_url, undefined, 'token-bearing artwork URL must be sanitized out');
  assert.equal(buildStatsKey(track), 'local:42');
  assert.equal(buildStatsKey({ provider: 'Spotify', external_id: 'AbCdEfGhIjKlMnOpQrStUv' }), 'live:Spotify:AbCdEfGhIjKlMnOpQrStUv');
  assert.equal(buildStatsKey({}), '');
});
