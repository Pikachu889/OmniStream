const crypto = require('crypto');
const db = require('../config/db');
const { getAuthSecret } = require('../middleware/auth');
const { discoverPlaybackSources } = require('./playbackResolver');
const {
  ISO_FORMAT,
  sqlTime,
  transaction,
  lockUser,
} = require('./listeningHistoryService');

const PLATFORMS = new Set(['Spotify', 'YouTube', 'SoundCloud', 'Local_Upload']);
const INTENT_KINDS = new Set(['manual_switch', 'fallback_rescue']);
const CONTEXT_KINDS = new Set(['recommendation', 'chart']);
const STOP_ACTIONS = new Set(['pause', 'end', 'switch']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TZ_RE = /^[A-Za-z0-9_+\-/]{1,64}$/;

const SOURCE_INTENT_DOMAIN = 'omnistream:source_intent:v1';
const CONTEXT_GRANT_DOMAIN = 'omnistream:context_grant:v1';
const SOURCE_INTENT_TTL_SECONDS = 1800; // 30 minutes
const CONTEXT_GRANT_TTL_SECONDS = 21600; // 6 hours

const LEASE_TTL_MS = 60_000;
const MAX_HEARTBEAT_GAP_MS = 45_000;
const ELAPSED_SLOP_MS = 0;
const END_MAX_DELTA_MS = 5_000;
const QUALIFIED_MIN_MS = 30_000;
const FALLBACK_TRUSTED_CAP_MS = 600_000;
const BACKDATE_TOLERANCE_MS = 60_000;

function evidenceError(statusCode, message, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function deriveDomainKey(domain) {
  return crypto.createHmac('sha256', getAuthSecret()).update(domain).digest();
}

function signDomainPayload(domain, payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', deriveDomainKey(domain))
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyDomainPayload(domain, token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', deriveDomainKey(domain))
    .update(encoded)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return null;
    if (decoded.v !== 1) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(Number(decoded.exp)) || Number(decoded.exp) < nowSec) return null;
    return decoded;
  } catch {
    return null;
  }
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signSourceIntentToken({
  kind,
  userId,
  occurrenceId,
  masterTrackId = null,
  canonicalTrackKey = null,
  provider,
  externalId = null,
  fromProvider,
}) {
  if (!INTENT_KINDS.has(kind)) return null;
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) return null;
  const occ = typeof occurrenceId === 'string' ? occurrenceId.trim().toLowerCase() : '';
  if (!UUID_RE.test(occ)) return null;
  if (!PLATFORMS.has(provider)) return null;
  const fromProv = typeof fromProvider === 'string' && fromProvider.trim()
    ? fromProvider.trim()
    : (kind === 'fallback_rescue' ? 'unknown' : '');
  if (!fromProv || fromProv === provider) return null;
  if (kind === 'manual_switch' && !PLATFORMS.has(fromProv)) return null;

  const mt = masterTrackId != null && Number.isInteger(Number(masterTrackId)) && Number(masterTrackId) > 0
    ? Number(masterTrackId)
    : null;
  const ext = typeof externalId === 'string' && externalId.trim() ? externalId.trim().slice(0, 255) : null;
  const tk = canonicalTrackKey
    || (mt != null ? `mt:${mt}` : (ext ? `${provider}:${ext}` : null));
  if (!tk) return null;

  const exp = Math.floor(Date.now() / 1000) + SOURCE_INTENT_TTL_SECONDS;
  return signDomainPayload(SOURCE_INTENT_DOMAIN, {
    v: 1,
    kind,
    uid,
    occ,
    mt,
    tk,
    prov: provider,
    ext,
    from_prov: fromProv,
    exp,
  });
}

function verifySourceIntentToken(token, expected = {}) {
  const payload = verifyDomainPayload(SOURCE_INTENT_DOMAIN, token);
  if (!payload) return null;
  if (!INTENT_KINDS.has(payload.kind)) return null;
  if (Number(payload.uid) !== Number(expected.userId)) return null;

  const expectedOcc = typeof expected.occurrenceId === 'string'
    ? expected.occurrenceId.trim().toLowerCase()
    : '';
  if (!expectedOcc || payload.occ !== expectedOcc) return null;
  if (!PLATFORMS.has(payload.prov) || payload.prov !== expected.provider) return null;
  if (!payload.from_prov || payload.from_prov === payload.prov) return null;

  const expectedExt = typeof expected.externalId === 'string' && expected.externalId.trim()
    ? expected.externalId.trim()
    : null;
  if (payload.ext != null) {
    if (!expectedExt || payload.ext !== expectedExt) return null;
  } else if (expectedExt != null && payload.prov !== 'Local_Upload') {
    return null;
  }

  const expectedMt = expected.masterTrackId != null && Number.isInteger(Number(expected.masterTrackId))
    ? Number(expected.masterTrackId)
    : null;
  if (payload.mt != null) {
    if (expectedMt == null || Number(payload.mt) !== expectedMt) return null;
  } else {
    if (expectedMt != null) return null;
    const expectedKey = expected.canonicalTrackKey || (expectedExt ? `${expected.provider}:${expectedExt}` : null);
    if (!expectedKey || payload.tk !== expectedKey) return null;
  }

  return payload;
}

function signContextGrant({
  contextKind,
  userId,
  masterTrackId = null,
  provider = null,
  externalId = null,
  canonicalTrackKey = null,
}) {
  if (!CONTEXT_KINDS.has(contextKind)) return null;
  const uid = Number(userId);
  if (!Number.isInteger(uid) || uid <= 0) return null;
  const mt = masterTrackId != null && Number.isInteger(Number(masterTrackId)) && Number(masterTrackId) > 0
    ? Number(masterTrackId)
    : null;
  const prov = provider && PLATFORMS.has(provider) ? provider : null;
  const ext = typeof externalId === 'string' && externalId.trim() ? externalId.trim().slice(0, 255) : null;
  const tk = canonicalTrackKey
    || (mt != null ? `mt:${mt}` : (prov && ext ? `${prov}:${ext}` : null));
  if (!tk) return null;

  const exp = Math.floor(Date.now() / 1000) + CONTEXT_GRANT_TTL_SECONDS;
  return signDomainPayload(CONTEXT_GRANT_DOMAIN, {
    v: 1,
    ctx: contextKind,
    uid,
    mt,
    prov,
    ext,
    tk,
    exp,
  });
}

function verifyContextGrant(token, expected = {}) {
  const payload = verifyDomainPayload(CONTEXT_GRANT_DOMAIN, token);
  if (!payload) return null;
  if (!CONTEXT_KINDS.has(payload.ctx)) return null;
  if (Number(payload.uid) !== Number(expected.userId)) return null;

  const expectedMt = expected.masterTrackId != null && Number.isInteger(Number(expected.masterTrackId))
    ? Number(expected.masterTrackId)
    : null;
  const expectedProv = expected.provider || null;
  const expectedExt = typeof expected.externalId === 'string' && expected.externalId.trim()
    ? expected.externalId.trim()
    : null;
  const expectedKey = expected.canonicalTrackKey
    || (expectedMt != null ? `mt:${expectedMt}` : (expectedProv && expectedExt ? `${expectedProv}:${expectedExt}` : null));

  const mtMatch = payload.mt != null && expectedMt != null && Number(payload.mt) === expectedMt;
  const provExtMatch = Boolean(
    payload.prov && payload.ext && expectedProv && expectedExt
    && payload.prov === expectedProv && payload.ext === expectedExt
  );
  const keyMatch = Boolean(payload.tk && expectedKey && payload.tk === expectedKey);

  if (!mtMatch && !provExtMatch && !keyMatch) return null;
  return payload;
}

function normalizeTimezone(rawTz) {
  if (typeof rawTz !== 'string') return 'UTC';
  const tz = rawTz.trim();
  if (!tz || tz.length > 64 || !TZ_RE.test(tz)) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date(0));
    return tz;
  } catch {
    return 'UTC';
  }
}

function computeLocalTimeInfo(serverUtcDate, timezone) {
  const tz = normalizeTimezone(timezone);
  const date = serverUtcDate instanceof Date ? serverUtcDate : new Date(serverUtcDate);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  const byType = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const year = byType.year || '1970';
  const month = byType.month || '01';
  const day = byType.day || '01';
  const rawHour = Number(byType.hour);
  const localHour = Number.isFinite(rawHour) ? rawHour % 24 : 0;
  const localDate = `${year}-${month}-${day}`;
  const isLateNight = localHour >= 22 || localHour < 4;

  return { timezone: tz, localDate, localHour, isLateNight };
}

function formatUtcIso6(date) {
  const iso = date.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  return `${iso.slice(0, 23)}000Z`;
}

function parseTimestampMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)) {
    return Date.parse(`${trimmed.replace(' ', 'T')}Z`);
  }
  return Date.parse(trimmed);
}

function rejectBackdatedTimestamp(body, referenceMs) {
  for (const field of ['client_timestamp', 'played_at']) {
    if (body[field] === undefined || body[field] === null || body[field] === '') continue;
    const parsedMs = parseTimestampMs(body[field]);
    if (!Number.isFinite(parsedMs) || Math.abs(parsedMs - referenceMs) > BACKDATE_TOLERANCE_MS) {
      throw evidenceError(400, `${field} is invalid or outside allowed clock skew`, 'BACKDATED_EVENT_REJECTED');
    }
  }
}

function computeQualification(creditedMs, trustedDurationMs) {
  const dur = Number(trustedDurationMs) || 0;
  const threshold90 = dur > 0 ? Math.ceil(dur * 0.9) : Infinity;
  const qualifiedListen = creditedMs >= QUALIFIED_MIN_MS || (dur > 0 && creditedMs >= threshold90);
  const completed90 = dur > 0 && creditedMs >= threshold90 && qualifiedListen;
  return { qualifiedListen, completed90 };
}

function computePostIntentThreshold(trustedDurationMs) {
  const dur = Number(trustedDurationMs) || 0;
  return Math.min(15_000, dur > 0 ? Math.ceil(dur * 0.5) : 15_000);
}

async function fetchServerUtcIso(query) {
  const rows = await query(`SELECT DATE_FORMAT(UTC_TIMESTAMP(6), '${ISO_FORMAT}') AS now_iso`);
  const raw = rows?.[0]?.now_iso;
  if (typeof raw === 'string' && raw.length >= 20) return raw;
  return formatUtcIso6(new Date());
}

async function safeNewMilestones(userId) {
  try {
    const { newMilestones } = require('./milestoneService');
    return await newMilestones(userId);
  } catch {
    return [];
  }
}

async function startPlaybackEvidence({ userId, body = {}, verifyLiveOfficialSource }) {
  const rawOccurrenceId = body.occurrence_id;
  const occurrenceId = typeof rawOccurrenceId === 'string' ? rawOccurrenceId.trim().toLowerCase() : '';
  if (!UUID_RE.test(occurrenceId)) {
    throw evidenceError(400, 'occurrence_id must be a valid UUID', 'INVALID_OCCURRENCE_ID');
  }

  const sourceUsed = typeof body.source_used === 'string' ? body.source_used.trim() : '';
  if (!PLATFORMS.has(sourceUsed)) {
    throw evidenceError(400, 'Valid source_used is required', 'INVALID_SOURCE');
  }

  if (body.is_preview === true) {
    throw evidenceError(422, 'Preview playback is excluded from milestone evidence', 'PREVIEW_EXCLUDED');
  }
  if (body.adapter_playing !== true) {
    throw evidenceError(422, 'Playback adapter must be actively playing', 'NOT_PLAYING');
  }

  if (body.replace_active !== undefined && typeof body.replace_active !== 'boolean') {
    throw evidenceError(400, 'replace_active must be a boolean', 'INVALID_PARAMETER');
  }
  const replaceActive = body.replace_active === true;

  const rawPositionMs = body.position_ms === undefined || body.position_ms === null ? 0 : Number(body.position_ms);
  if (!Number.isFinite(rawPositionMs) || rawPositionMs < 0 || rawPositionMs > 86_400_000) {
    throw evidenceError(400, 'position_ms must be a non-negative number', 'INVALID_POSITION');
  }
  const positionMs = Math.round(rawPositionMs);

  let masterTrackId = null;
  if (body.master_track_id !== undefined && body.master_track_id !== null && body.master_track_id !== '') {
    const parsedId = Number(body.master_track_id);
    if (typeof body.master_track_id === 'boolean' || !Number.isInteger(parsedId) || parsedId <= 0) {
      throw evidenceError(400, 'master_track_id must be a positive integer or null', 'INVALID_TRACK_ID');
    }
    masterTrackId = parsedId;
  }

  let externalId = null;
  if (body.external_id !== undefined && body.external_id !== null && body.external_id !== '') {
    if (typeof body.external_id !== 'string' || body.external_id.trim().length > 255) {
      throw evidenceError(400, 'external_id must be a string up to 255 characters', 'INVALID_EXTERNAL_ID');
    }
    externalId = body.external_id.trim();
  }

  const timezone = normalizeTimezone(body.timezone);

  // Authorize track and source BEFORE acquiring DB locks (no network calls inside transaction)
  let trustedDurationMs = 0;
  let genreId = null;
  let canonicalTrackKey = null;

  if (masterTrackId != null) {
    const trackRows = await db.query(
      `SELECT mt.master_track_id, mt.status, mt.is_demo, mt.duration_seconds, mt.genre_id,
              (SELECT MAX(lu.owner_id) FROM Local_Uploads lu WHERE lu.master_track_id = mt.master_track_id) AS local_upload_owner_id
       FROM Master_Tracks mt
       WHERE mt.master_track_id = ?
       LIMIT 1`,
      [masterTrackId]
    );
    const track = trackRows[0];
    if (!track || track.status !== 'Active' || Boolean(track.is_demo)) {
      throw evidenceError(404, 'Playable track not found', 'TRACK_NOT_FOUND');
    }
    if (track.local_upload_owner_id != null && Number(track.local_upload_owner_id) !== Number(userId)) {
      throw evidenceError(403, 'Forbidden: cannot record playback for another user\'s private upload', 'FORBIDDEN');
    }

    if (sourceUsed === 'Local_Upload') {
      if (track.local_upload_owner_id == null || Number(track.local_upload_owner_id) !== Number(userId)) {
        throw evidenceError(404, 'Local upload source not found for user', 'SOURCE_NOT_FOUND');
      }
    } else {
      const srcRows = await db.query(
        `SELECT external_track_id
         FROM Platform_Sources
         WHERE master_track_id = ? AND platform = ? AND is_available = TRUE
         ORDER BY (BINARY external_track_id = BINARY ?) DESC, source_id ASC
         LIMIT 1`,
        [masterTrackId, sourceUsed, externalId]
      );
      if (srcRows.length) {
        const catalogExternalId = String(srcRows[0].external_track_id || '').trim();
        if (externalId && catalogExternalId !== externalId) {
          throw evidenceError(422, 'Playback source does not match the track catalog', 'SOURCE_MISMATCH');
        }
        externalId = catalogExternalId || null;
      } else {
        if (!externalId) {
          throw evidenceError(404, 'Verified source not found for this track', 'SOURCE_NOT_FOUND');
        }
        const discovery = await discoverPlaybackSources({ masterTrackId, userId });
        if (!discovery.sources?.some((source) =>
          source.available && source.platform === sourceUsed && source.external_track_id === externalId
        )) {
          throw evidenceError(422, 'Live provider source does not match this track', 'UNVERIFIED_SOURCE');
        }
      }
    }

    trustedDurationMs = Math.max(0, Math.round((Number(track.duration_seconds) || 0) * 1000));
    genreId = track.genre_id != null ? Number(track.genre_id) : null;
    canonicalTrackKey = `mt:${masterTrackId}`;
  } else {
    if (sourceUsed === 'Local_Upload') {
      throw evidenceError(400, 'master_track_id is required for Local_Upload evidence', 'INVALID_SOURCE');
    }
    if (!externalId) {
      throw evidenceError(400, 'external_id is required when master_track_id is null', 'EXTERNAL_ID_REQUIRED');
    }
    const verifiedLive = typeof verifyLiveOfficialSource === 'function'
      ? await verifyLiveOfficialSource(sourceUsed, externalId, body.canonical_url)
      : null;
    if (!verifiedLive) {
      throw evidenceError(422, 'Live provider source could not be officially verified', 'UNVERIFIED_SOURCE');
    }
    trustedDurationMs = Math.max(0, Math.round(Number(verifiedLive.duration_ms) || 0));
    genreId = null;
    canonicalTrackKey = `${sourceUsed}:${externalId}`;
  }

  const claimedIntent = typeof body.source_intent_token === 'string' && body.source_intent_token.trim()
    ? verifySourceIntentToken(body.source_intent_token.trim(), {
      userId,
      occurrenceId,
      masterTrackId,
      canonicalTrackKey,
      provider: sourceUsed,
      externalId,
    })
    : null;

  const verifiedContext = typeof body.context_grant === 'string' && body.context_grant.trim()
    ? verifyContextGrant(body.context_grant.trim(), {
      userId,
      masterTrackId,
      provider: sourceUsed,
      externalId,
      canonicalTrackKey,
    })
    : null;

  return transaction(async (query) => {
    await lockUser(query, userId);

    const serverNowIso = await fetchServerUtcIso(query);
    const serverNowMs = parseTimestampMs(serverNowIso);
    const serverNowSql = sqlTime(serverNowIso);
    rejectBackdatedTimestamp(body, serverNowMs);

    const leaseRows = await query(
      `SELECT user_id, occurrence_id, lease_token_hash, provider, master_track_id, external_id,
              canonical_track_key, trusted_duration_ms, client_seq, last_position_ms, total_credited_ms,
              timezone, state,
              DATE_FORMAT(last_checkpoint_at, '${ISO_FORMAT}') AS last_checkpoint_at_iso,
              DATE_FORMAT(expires_at, '${ISO_FORMAT}') AS expires_at_iso
       FROM User_Playback_Evidence_Leases
       WHERE user_id = ?
       FOR UPDATE`,
      [userId]
    );
    const existingLease = leaseRows[0] || null;

    const evidenceRows = await query(
      `SELECT evidence_id, user_id, occurrence_id, provider, master_track_id, external_id,
              canonical_track_key, genre_id, trusted_duration_ms, credited_ms, post_intent_credited_ms,
              max_client_seq, timezone, qualified_listen, completed_90pct,
              pending_intent_kind, pending_intent_provider, pending_intent_external_id,
              manual_switch_verified, manual_switch_from_provider,
              fallback_rescue_verified, fallback_from_provider,
              recommendation_context_verified, chart_context_verified, closed_at
       FROM User_Milestone_Play_Evidence
       WHERE user_id = ? AND occurrence_id = ?
       FOR UPDATE`,
      [userId, occurrenceId]
    );
    const existingEvidence = evidenceRows[0] || null;
    const verifiedIntent = existingEvidence
      && claimedIntent?.from_prov === existingEvidence.provider
      && existingEvidence.provider !== sourceUsed
      ? claimedIntent
      : null;

    if (existingEvidence && existingEvidence.closed_at != null) {
      throw evidenceError(409, 'Playback occurrence is already closed', 'OCCURRENCE_CLOSED');
    }

    if (existingLease && existingLease.occurrence_id !== occurrenceId) {
      const existingExpiresMs = parseTimestampMs(existingLease.expires_at_iso || existingLease.expires_at);
      const isActiveUnexpired = existingLease.state === 'active'
        && Number.isFinite(existingExpiresMs)
        && existingExpiresMs > serverNowMs;
      if (isActiveUnexpired && !replaceActive) {
        throw evidenceError(409, 'Another playback evidence lease is currently active for this account', 'CONCURRENT_PLAYBACK_LEASE');
      }
      await query(
        `UPDATE User_Milestone_Play_Evidence
         SET closed_at = COALESCE(closed_at, ?), last_event_at = ?
         WHERE user_id = ? AND occurrence_id = ?`,
        [serverNowSql, serverNowSql, userId, existingLease.occurrence_id]
      );
    }

    const leaseToken = crypto.randomBytes(32).toString('hex');
    const leaseTokenHash = sha256Hex(leaseToken);
    const expiresAtIso = formatUtcIso6(new Date(serverNowMs + LEASE_TTL_MS));
    const expiresAtSql = sqlTime(expiresAtIso);
    const localInfo = computeLocalTimeInfo(new Date(serverNowMs), timezone);

    const manualFromProv = verifiedIntent?.kind === 'manual_switch' && PLATFORMS.has(verifiedIntent.from_prov)
      ? verifiedIntent.from_prov
      : null;
    const fallbackFromProv = verifiedIntent?.kind === 'fallback_rescue' && PLATFORMS.has(verifiedIntent.from_prov)
      ? verifiedIntent.from_prov
      : null;

    if (existingEvidence) {
      // Verify immutable track identity on resume
      if (existingEvidence.master_track_id != null) {
        if (masterTrackId == null || Number(existingEvidence.master_track_id) !== Number(masterTrackId)) {
          throw evidenceError(409, 'Playback occurrence identity conflicts with existing record', 'OCCURRENCE_CONFLICT');
        }
      } else {
        if (masterTrackId != null) {
          throw evidenceError(409, 'Playback occurrence identity conflicts with existing record', 'OCCURRENCE_CONFLICT');
        }
        if (existingEvidence.canonical_track_key !== canonicalTrackKey && !verifiedIntent) {
          throw evidenceError(409, 'Playback occurrence identity conflicts with existing record', 'OCCURRENCE_CONFLICT');
        }
      }

      const prevLeaseSeq = existingLease && existingLease.occurrence_id === occurrenceId
        ? Number(existingLease.client_seq) || 0
        : 0;
      const nextSeq = Math.max(Number(existingEvidence.max_client_seq) || 0, prevLeaseSeq) + 1;
      const effectiveDurationMs = Number(existingEvidence.trusted_duration_ms) || trustedDurationMs;
      const creditedMs = Number(existingEvidence.credited_ms) || 0;

      let pendingKind = existingEvidence.pending_intent_kind || null;
      let pendingProv = existingEvidence.pending_intent_provider || null;
      let pendingExt = existingEvidence.pending_intent_external_id ?? null;
      let postIntentCreditedMs = Number(existingEvidence.post_intent_credited_ms) || 0;
      let nextManualFrom = existingEvidence.manual_switch_from_provider || null;
      let nextFallbackFrom = existingEvidence.fallback_from_provider || null;

      if (verifiedIntent) {
        pendingKind = verifiedIntent.kind;
        pendingProv = sourceUsed;
        pendingExt = externalId;
        postIntentCreditedMs = 0;
        if (manualFromProv) nextManualFrom = manualFromProv;
        if (fallbackFromProv) nextFallbackFrom = fallbackFromProv;
      }

      const recVerified = Boolean(existingEvidence.recommendation_context_verified)
        || verifiedContext?.ctx === 'recommendation';
      const chartVerified = Boolean(existingEvidence.chart_context_verified)
        || verifiedContext?.ctx === 'chart';

      await query(
        `UPDATE User_Milestone_Play_Evidence
         SET provider = ?, external_id = ?, max_client_seq = ?, last_event_at = ?,
             pending_intent_kind = ?, pending_intent_provider = ?, pending_intent_external_id = ?,
             post_intent_credited_ms = ?, manual_switch_from_provider = ?, fallback_from_provider = ?,
             recommendation_context_verified = ?, chart_context_verified = ?
         WHERE user_id = ? AND occurrence_id = ?`,
        [
          sourceUsed,
          externalId,
          nextSeq,
          serverNowSql,
          pendingKind,
          pendingProv,
          pendingExt,
          postIntentCreditedMs,
          nextManualFrom,
          nextFallbackFrom,
          recVerified,
          chartVerified,
          userId,
          occurrenceId,
        ]
      );

      await query(
        `INSERT INTO User_Playback_Evidence_Leases
           (user_id, occurrence_id, lease_token_hash, provider, master_track_id, external_id,
            canonical_track_key, trusted_duration_ms, client_seq, last_position_ms, total_credited_ms,
            timezone, started_at, last_checkpoint_at, expires_at, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
         ON DUPLICATE KEY UPDATE
           occurrence_id = VALUES(occurrence_id),
           lease_token_hash = VALUES(lease_token_hash),
           provider = VALUES(provider),
           master_track_id = VALUES(master_track_id),
           external_id = VALUES(external_id),
           canonical_track_key = VALUES(canonical_track_key),
           trusted_duration_ms = VALUES(trusted_duration_ms),
           client_seq = VALUES(client_seq),
           last_position_ms = VALUES(last_position_ms),
           total_credited_ms = VALUES(total_credited_ms),
           timezone = VALUES(timezone),
           last_checkpoint_at = VALUES(last_checkpoint_at),
           expires_at = VALUES(expires_at),
           state = 'active'`,
        [
          userId,
          occurrenceId,
          leaseTokenHash,
          sourceUsed,
          masterTrackId,
          externalId,
          existingEvidence.canonical_track_key,
          effectiveDurationMs || null,
          nextSeq,
          positionMs,
          creditedMs,
          existingEvidence.timezone || localInfo.timezone,
          serverNowSql,
          serverNowSql,
          expiresAtSql,
        ]
      );

      return {
        status: 200,
        body: {
          occurrence_id: occurrenceId,
          lease_token: leaseToken,
          seq: nextSeq,
          credited_ms: creditedMs,
          trusted_duration_ms: effectiveDurationMs,
          qualified_listen: Boolean(existingEvidence.qualified_listen),
          completed_90pct: Boolean(existingEvidence.completed_90pct),
          timezone: existingEvidence.timezone || localInfo.timezone,
          lease_expires_at: expiresAtIso,
          intent_verified: Boolean(verifiedIntent),
          context_verified: verifiedContext ? verifiedContext.ctx : null,
        },
      };
    }

    // New occurrence
    const initialSeq = 1;
    const recVerified = verifiedContext?.ctx === 'recommendation';
    const chartVerified = verifiedContext?.ctx === 'chart';

    await query(
      `INSERT INTO User_Milestone_Play_Evidence
         (user_id, occurrence_id, provider, master_track_id, external_id, canonical_track_key,
          genre_id, trusted_duration_ms, credited_ms, post_intent_credited_ms, max_client_seq,
          timezone, first_event_at, last_event_at, local_date, local_hour, is_late_night,
          qualified_listen, completed_90pct,
          pending_intent_kind, pending_intent_provider, pending_intent_external_id,
          manual_switch_verified, manual_switch_from_provider,
          fallback_rescue_verified, fallback_from_provider,
          recommendation_context_verified, chart_context_verified)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?, FALSE, FALSE, ?, ?, ?, FALSE, ?, FALSE, ?, ?, ?)`,
      [
        userId,
        occurrenceId,
        sourceUsed,
        masterTrackId,
        externalId,
        canonicalTrackKey,
        genreId,
        trustedDurationMs || null,
        initialSeq,
        localInfo.timezone,
        serverNowSql,
        serverNowSql,
        localInfo.localDate,
        localInfo.localHour,
        localInfo.isLateNight,
        null,
        null,
        null,
        null,
        null,
        recVerified,
        chartVerified,
      ]
    );

    await query(
      `INSERT INTO User_Playback_Evidence_Leases
         (user_id, occurrence_id, lease_token_hash, provider, master_track_id, external_id,
          canonical_track_key, trusted_duration_ms, client_seq, last_position_ms, total_credited_ms,
          timezone, started_at, last_checkpoint_at, expires_at, state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'active')
       ON DUPLICATE KEY UPDATE
         occurrence_id = VALUES(occurrence_id),
         lease_token_hash = VALUES(lease_token_hash),
         provider = VALUES(provider),
         master_track_id = VALUES(master_track_id),
         external_id = VALUES(external_id),
         canonical_track_key = VALUES(canonical_track_key),
         trusted_duration_ms = VALUES(trusted_duration_ms),
         client_seq = VALUES(client_seq),
         last_position_ms = VALUES(last_position_ms),
         total_credited_ms = VALUES(total_credited_ms),
         timezone = VALUES(timezone),
         started_at = VALUES(started_at),
         last_checkpoint_at = VALUES(last_checkpoint_at),
         expires_at = VALUES(expires_at),
         state = 'active'`,
      [
        userId,
        occurrenceId,
        leaseTokenHash,
        sourceUsed,
        masterTrackId,
        externalId,
        canonicalTrackKey,
        trustedDurationMs || null,
        initialSeq,
        positionMs,
        localInfo.timezone,
        serverNowSql,
        serverNowSql,
        expiresAtSql,
      ]
    );

    return {
      status: 201,
      body: {
        occurrence_id: occurrenceId,
        lease_token: leaseToken,
        seq: initialSeq,
        credited_ms: 0,
        trusted_duration_ms: trustedDurationMs,
        qualified_listen: false,
        completed_90pct: false,
        timezone: localInfo.timezone,
        lease_expires_at: expiresAtIso,
        intent_verified: false,
        context_verified: verifiedContext ? verifiedContext.ctx : null,
      },
    };
  });
}

async function checkpointPlaybackEvidence({ userId, body = {} }) {
  const rawOccurrenceId = body.occurrence_id;
  const occurrenceId = typeof rawOccurrenceId === 'string' ? rawOccurrenceId.trim().toLowerCase() : '';
  if (!UUID_RE.test(occurrenceId)) {
    throw evidenceError(400, 'occurrence_id must be a valid UUID', 'INVALID_OCCURRENCE_ID');
  }

  const leaseToken = typeof body.lease_token === 'string' ? body.lease_token.trim() : '';
  if (!leaseToken || leaseToken.length > 256) {
    throw evidenceError(400, 'Valid lease_token is required', 'INVALID_LEASE_TOKEN');
  }

  const seq = Number(body.seq);
  if (typeof body.seq === 'boolean' || !Number.isInteger(seq) || seq <= 0) {
    throw evidenceError(400, 'seq must be a positive integer', 'INVALID_SEQUENCE');
  }

  if (body.is_preview === true) {
    throw evidenceError(422, 'Preview playback is excluded from milestone evidence', 'PREVIEW_EXCLUDED');
  }
  if (body.adapter_playing !== true) {
    throw evidenceError(422, 'Playback adapter must be actively playing', 'NOT_PLAYING');
  }

  const positionMs = Number(body.position_ms);
  if (typeof body.position_ms === 'boolean' || !Number.isFinite(positionMs) || positionMs < 0 || positionMs > 86_400_000) {
    throw evidenceError(400, 'position_ms must be a non-negative number', 'INVALID_POSITION');
  }

  const measuredDeltaMs = Number(body.measured_delta_ms);
  if (typeof body.measured_delta_ms === 'boolean' || !Number.isFinite(measuredDeltaMs) || measuredDeltaMs < 0 || measuredDeltaMs > 86_400_000) {
    throw evidenceError(400, 'measured_delta_ms must be a non-negative number', 'INVALID_DELTA');
  }

  if (body.source_used !== undefined && body.source_used !== null && !PLATFORMS.has(body.source_used)) {
    throw evidenceError(400, 'Invalid source_used', 'INVALID_SOURCE');
  }

  const txResult = await transaction(async (query) => {
    await lockUser(query, userId);

    const serverNowIso = await fetchServerUtcIso(query);
    const serverNowMs = parseTimestampMs(serverNowIso);
    const serverNowSql = sqlTime(serverNowIso);
    rejectBackdatedTimestamp(body, serverNowMs);

    const leaseRows = await query(
      `SELECT user_id, occurrence_id, lease_token_hash, provider, master_track_id, external_id,
              canonical_track_key, trusted_duration_ms, client_seq, last_position_ms, total_credited_ms,
              timezone, state,
              DATE_FORMAT(last_checkpoint_at, '${ISO_FORMAT}') AS last_checkpoint_at_iso,
              DATE_FORMAT(expires_at, '${ISO_FORMAT}') AS expires_at_iso
       FROM User_Playback_Evidence_Leases
       WHERE user_id = ? AND occurrence_id = ?
       FOR UPDATE`,
      [userId, occurrenceId]
    );
    const lease = leaseRows[0];
    if (!lease || !timingSafeEqualHex(sha256Hex(leaseToken), lease.lease_token_hash)) {
      throw evidenceError(409, 'Playback evidence lease is invalid', 'INVALID_LEASE');
    }

    const evidenceRows = await query(
      `SELECT evidence_id, user_id, occurrence_id, provider, master_track_id, external_id,
              canonical_track_key, genre_id, trusted_duration_ms, credited_ms, post_intent_credited_ms,
              max_client_seq, timezone, qualified_listen, completed_90pct,
              pending_intent_kind, pending_intent_provider, pending_intent_external_id,
              manual_switch_verified, manual_switch_from_provider,
              fallback_rescue_verified, fallback_from_provider,
              recommendation_context_verified, chart_context_verified, closed_at
       FROM User_Milestone_Play_Evidence
       WHERE user_id = ? AND occurrence_id = ?
       FOR UPDATE`,
      [userId, occurrenceId]
    );
    const evidence = evidenceRows[0];
    if (!evidence) {
      throw evidenceError(409, 'Playback evidence record not found', 'INVALID_LEASE');
    }
    if (evidence.closed_at != null || lease.state === 'closed') {
      throw evidenceError(409, 'Playback occurrence is closed', 'OCCURRENCE_CLOSED');
    }
    if (lease.state === 'paused') {
      throw evidenceError(409, 'Playback lease is paused; resume before checkpointing', 'LEASE_PAUSED');
    }
    if (lease.state !== 'active') {
      throw evidenceError(409, 'Playback lease is not active', 'INVALID_LEASE');
    }

    const leaseExpiresAtMs = parseTimestampMs(lease.expires_at_iso || lease.expires_at);
    if (!Number.isFinite(leaseExpiresAtMs) || serverNowMs > leaseExpiresAtMs) {
      await query(
        `UPDATE User_Playback_Evidence_Leases SET state = 'closed' WHERE user_id = ? AND occurrence_id = ?`,
        [userId, occurrenceId]
      );
      return {
        status: 409,
        body: { error: 'Playback evidence lease expired', code: 'LEASE_EXPIRED' },
      };
    }

    if (seq <= Number(lease.client_seq) || seq <= Number(evidence.max_client_seq)) {
      throw evidenceError(409, 'Checkpoint sequence must be strictly increasing', 'STALE_SEQUENCE');
    }

    const incomingProvider = body.source_used || lease.provider;
    const incomingExternalId = body.external_id !== undefined
      ? (typeof body.external_id === 'string' && body.external_id.trim() ? body.external_id.trim() : null)
      : lease.external_id;
    const sourceChanged = incomingProvider !== lease.provider
      || String(incomingExternalId ?? '') !== String(lease.external_id ?? '');

    let verifiedIntent = null;
    if (sourceChanged && typeof body.source_intent_token === 'string' && body.source_intent_token.trim()) {
      verifiedIntent = verifySourceIntentToken(body.source_intent_token.trim(), {
        userId,
        occurrenceId,
        masterTrackId: evidence.master_track_id,
        canonicalTrackKey: evidence.master_track_id != null
          ? `mt:${evidence.master_track_id}`
          : `${incomingProvider}:${incomingExternalId}`,
        provider: incomingProvider,
        externalId: incomingExternalId,
      });
      if (verifiedIntent?.from_prov !== lease.provider || incomingProvider === lease.provider) {
        verifiedIntent = null;
      }
    }
    if (sourceChanged && !verifiedIntent) {
      throw evidenceError(409, 'Source changed without a valid signed source intent token', 'SOURCE_MISMATCH');
    }

    const lastCheckpointMs = parseTimestampMs(lease.last_checkpoint_at_iso || lease.last_checkpoint_at);
    const serverElapsedMs = Number.isFinite(lastCheckpointMs)
      ? Math.max(0, serverNowMs - lastCheckpointMs)
      : 0;

    if (
      body.seek_detected === true
      || measuredDeltaMs > MAX_HEARTBEAT_GAP_MS
      || (measuredDeltaMs > 5000 && measuredDeltaMs > serverElapsedMs + 5000)
    ) {
      throw evidenceError(422, 'Playback progress delta failed rate/seek validation', 'INVALID_PROGRESS_DELTA');
    }

    const posJumpMs = Math.round(positionMs) - (Number(lease.last_position_ms) || 0);
    if (posJumpMs > serverElapsedMs + 5000 && measuredDeltaMs > serverElapsedMs) {
      throw evidenceError(422, 'Seek jump rejected during playback checkpoint', 'SEEK_JUMP_REJECTED');
    }

    const boundedElapsed = Math.min(serverElapsedMs, MAX_HEARTBEAT_GAP_MS);
    const trustedDurationMs = Number(evidence.trusted_duration_ms) || 0;
    const prevCreditedMs = Number(evidence.credited_ms) || 0;
    const trustedRemainder = trustedDurationMs > 0
      ? Math.max(0, trustedDurationMs - prevCreditedMs)
      : Math.max(0, FALLBACK_TRUSTED_CAP_MS - prevCreditedMs);
    const deltaCreditedMs = Math.max(0, Math.floor(Math.min(measuredDeltaMs, boundedElapsed, trustedRemainder)));
    const newCreditedMs = prevCreditedMs + deltaCreditedMs;

    const qual = computeQualification(newCreditedMs, trustedDurationMs);
    const finalQualified = Boolean(evidence.qualified_listen) || qual.qualifiedListen;
    const finalCompleted90 = Boolean(evidence.completed_90pct) || qual.completed90;

    let pendingKind = evidence.pending_intent_kind || null;
    let pendingProv = evidence.pending_intent_provider || null;
    let pendingExt = evidence.pending_intent_external_id ?? null;
    let postIntentCreditedMs = Number(evidence.post_intent_credited_ms) || 0;
    let manualVerified = Boolean(evidence.manual_switch_verified);
    let fallbackVerified = Boolean(evidence.fallback_rescue_verified);
    let manualFrom = evidence.manual_switch_from_provider || null;
    let fallbackFrom = evidence.fallback_from_provider || null;

    if (verifiedIntent) {
      const intentChanged = pendingKind !== verifiedIntent.kind
        || pendingProv !== incomingProvider
        || String(pendingExt ?? '') !== String(incomingExternalId ?? '');
      if (intentChanged) {
        pendingKind = verifiedIntent.kind;
        pendingProv = incomingProvider;
        pendingExt = incomingExternalId;
        postIntentCreditedMs = 0;
        if (verifiedIntent.kind === 'manual_switch' && PLATFORMS.has(verifiedIntent.from_prov)) {
          manualFrom = verifiedIntent.from_prov;
        }
        if (verifiedIntent.kind === 'fallback_rescue' && PLATFORMS.has(verifiedIntent.from_prov)) {
          fallbackFrom = verifiedIntent.from_prov;
        }
      }
    }

    if (
      pendingKind
      && pendingProv === incomingProvider
      && String(pendingExt ?? '') === String(incomingExternalId ?? '')
    ) {
      postIntentCreditedMs += deltaCreditedMs;
      const minPostMs = computePostIntentThreshold(trustedDurationMs);
      if (finalQualified && postIntentCreditedMs >= minPostMs) {
        if (pendingKind === 'manual_switch') manualVerified = true;
        if (pendingKind === 'fallback_rescue') fallbackVerified = true;
      }
    }

    const expiresAtIso = formatUtcIso6(new Date(serverNowMs + LEASE_TTL_MS));
    const expiresAtSql = sqlTime(expiresAtIso);

    await query(
      `UPDATE User_Playback_Evidence_Leases
       SET provider = ?, external_id = ?, client_seq = ?, last_position_ms = ?,
           total_credited_ms = ?, last_checkpoint_at = ?, expires_at = ?
       WHERE user_id = ? AND occurrence_id = ?`,
      [
        incomingProvider,
        incomingExternalId,
        seq,
        Math.round(positionMs),
        newCreditedMs,
        serverNowSql,
        expiresAtSql,
        userId,
        occurrenceId,
      ]
    );

    await query(
      `UPDATE User_Milestone_Play_Evidence
       SET provider = ?, external_id = ?, credited_ms = ?, post_intent_credited_ms = ?,
           max_client_seq = ?, last_event_at = ?, qualified_listen = ?, completed_90pct = ?,
           pending_intent_kind = ?, pending_intent_provider = ?, pending_intent_external_id = ?,
           manual_switch_verified = ?, manual_switch_from_provider = ?,
           fallback_rescue_verified = ?, fallback_from_provider = ?
       WHERE user_id = ? AND occurrence_id = ?`,
      [
        incomingProvider,
        incomingExternalId,
        newCreditedMs,
        postIntentCreditedMs,
        seq,
        serverNowSql,
        finalQualified,
        finalCompleted90,
        pendingKind,
        pendingProv,
        pendingExt,
        manualVerified,
        manualFrom,
        fallbackVerified,
        fallbackFrom,
        userId,
        occurrenceId,
      ]
    );

    return {
      status: 200,
      body: {
        occurrence_id: occurrenceId,
        seq,
        delta_credited_ms: deltaCreditedMs,
        credited_ms: newCreditedMs,
        trusted_duration_ms: trustedDurationMs,
        qualified_listen: finalQualified,
        completed_90pct: finalCompleted90,
        lease_expires_at: expiresAtIso,
      },
    };
  });

  if (txResult.status !== 200) return txResult;

  const awarded = txResult.body.delta_credited_ms > 0 ? await safeNewMilestones(userId) : [];
  return {
    status: 200,
    body: {
      ...txResult.body,
      new_milestones: awarded,
    },
  };
}

async function stopPlaybackEvidence({ userId, body = {} }) {
  const rawOccurrenceId = body.occurrence_id;
  const occurrenceId = typeof rawOccurrenceId === 'string' ? rawOccurrenceId.trim().toLowerCase() : '';
  if (!UUID_RE.test(occurrenceId)) {
    throw evidenceError(400, 'occurrence_id must be a valid UUID', 'INVALID_OCCURRENCE_ID');
  }

  const leaseToken = typeof body.lease_token === 'string' ? body.lease_token.trim() : '';
  if (!leaseToken || leaseToken.length > 256) {
    throw evidenceError(400, 'Valid lease_token is required', 'INVALID_LEASE_TOKEN');
  }

  const seq = Number(body.seq);
  if (typeof body.seq === 'boolean' || !Number.isInteger(seq) || seq <= 0) {
    throw evidenceError(400, 'seq must be a positive integer', 'INVALID_SEQUENCE');
  }

  const action = typeof body.action === 'string' ? body.action.trim().toLowerCase() : '';
  if (!STOP_ACTIONS.has(action)) {
    throw evidenceError(400, 'action must be pause, end, or switch', 'INVALID_ACTION');
  }

  const rawPositionMs = body.position_ms === undefined || body.position_ms === null ? 0 : Number(body.position_ms);
  if (typeof body.position_ms === 'boolean' || !Number.isFinite(rawPositionMs) || rawPositionMs < 0 || rawPositionMs > 86_400_000) {
    throw evidenceError(400, 'position_ms must be a non-negative number', 'INVALID_POSITION');
  }
  const positionMs = Math.round(rawPositionMs);

  const rawDeltaMs = body.measured_delta_ms === undefined || body.measured_delta_ms === null ? 0 : Number(body.measured_delta_ms);
  if (typeof body.measured_delta_ms === 'boolean' || !Number.isFinite(rawDeltaMs) || rawDeltaMs < 0 || rawDeltaMs > 86_400_000) {
    throw evidenceError(400, 'measured_delta_ms must be a non-negative number', 'INVALID_DELTA');
  }
  const measuredDeltaMs = rawDeltaMs;

  const txResult = await transaction(async (query) => {
    await lockUser(query, userId);

    const serverNowIso = await fetchServerUtcIso(query);
    const serverNowMs = parseTimestampMs(serverNowIso);
    const serverNowSql = sqlTime(serverNowIso);
    rejectBackdatedTimestamp(body, serverNowMs);

    const leaseRows = await query(
      `SELECT user_id, occurrence_id, lease_token_hash, provider, master_track_id, external_id,
              canonical_track_key, trusted_duration_ms, client_seq, last_position_ms, total_credited_ms,
              timezone, state,
              DATE_FORMAT(last_checkpoint_at, '${ISO_FORMAT}') AS last_checkpoint_at_iso,
              DATE_FORMAT(expires_at, '${ISO_FORMAT}') AS expires_at_iso
       FROM User_Playback_Evidence_Leases
       WHERE user_id = ? AND occurrence_id = ?
       FOR UPDATE`,
      [userId, occurrenceId]
    );
    const lease = leaseRows[0];
    if (!lease || !timingSafeEqualHex(sha256Hex(leaseToken), lease.lease_token_hash)) {
      throw evidenceError(409, 'Playback evidence lease is invalid', 'INVALID_LEASE');
    }

    const evidenceRows = await query(
      `SELECT evidence_id, user_id, occurrence_id, provider, master_track_id, external_id,
              canonical_track_key, genre_id, trusted_duration_ms, credited_ms, post_intent_credited_ms,
              max_client_seq, timezone, qualified_listen, completed_90pct,
              pending_intent_kind, pending_intent_provider, pending_intent_external_id,
              manual_switch_verified, manual_switch_from_provider,
              fallback_rescue_verified, fallback_from_provider,
              recommendation_context_verified, chart_context_verified, closed_at
       FROM User_Milestone_Play_Evidence
       WHERE user_id = ? AND occurrence_id = ?
       FOR UPDATE`,
      [userId, occurrenceId]
    );
    const evidence = evidenceRows[0];
    if (!evidence) {
      throw evidenceError(409, 'Playback evidence record not found', 'INVALID_LEASE');
    }
    if (evidence.closed_at != null || lease.state === 'closed') {
      throw evidenceError(409, 'Playback occurrence is already closed', 'OCCURRENCE_CLOSED');
    }
    if (seq <= Number(lease.client_seq) || seq <= Number(evidence.max_client_seq)) {
      throw evidenceError(409, 'Stop sequence must be strictly increasing', 'STALE_SEQUENCE');
    }

    const trustedDurationMs = Number(evidence.trusted_duration_ms) || 0;
    let newCreditedMs = Number(evidence.credited_ms) || 0;
    let postIntentCreditedMs = Number(evidence.post_intent_credited_ms) || 0;
    let finalQualified = Boolean(evidence.qualified_listen);
    let finalCompleted90 = Boolean(evidence.completed_90pct);
    let manualVerified = Boolean(evidence.manual_switch_verified);
    let fallbackVerified = Boolean(evidence.fallback_rescue_verified);

    if (action === 'end') {
      const leaseExpiresAtMs = parseTimestampMs(lease.expires_at_iso || lease.expires_at);
      const isUnexpired = Number.isFinite(leaseExpiresAtMs) && serverNowMs <= leaseExpiresAtMs;
      if (lease.state === 'active' && isUnexpired && body.is_preview !== true && measuredDeltaMs > 0) {
        const lastCheckpointMs = parseTimestampMs(lease.last_checkpoint_at_iso || lease.last_checkpoint_at);
        const serverElapsedMs = Number.isFinite(lastCheckpointMs)
          ? Math.max(0, serverNowMs - lastCheckpointMs)
          : 0;
        if (
          body.seek_detected === true
          || measuredDeltaMs > MAX_HEARTBEAT_GAP_MS
          || (measuredDeltaMs > 5000 && measuredDeltaMs > serverElapsedMs + 5000)
        ) {
          throw evidenceError(422, 'Final playback progress delta failed validation', 'INVALID_PROGRESS_DELTA');
        }
        const posJumpMs = positionMs - (Number(lease.last_position_ms) || 0);
        if (posJumpMs > serverElapsedMs + 5000 && measuredDeltaMs > serverElapsedMs) {
          throw evidenceError(422, 'Seek jump rejected during playback end', 'SEEK_JUMP_REJECTED');
        }
        const trustedRemainder = trustedDurationMs > 0
          ? Math.max(0, trustedDurationMs - newCreditedMs)
          : Math.max(0, FALLBACK_TRUSTED_CAP_MS - newCreditedMs);
        const deltaCreditedMs = Math.max(
          0,
          Math.floor(Math.min(measuredDeltaMs, serverElapsedMs, END_MAX_DELTA_MS, trustedRemainder))
        );
        newCreditedMs += deltaCreditedMs;

        const qual = computeQualification(newCreditedMs, trustedDurationMs);
        finalQualified = finalQualified || qual.qualifiedListen;
        finalCompleted90 = finalCompleted90 || qual.completed90;

        if (
          evidence.pending_intent_kind
          && evidence.pending_intent_provider === lease.provider
          && String(evidence.pending_intent_external_id ?? '') === String(lease.external_id ?? '')
        ) {
          postIntentCreditedMs += deltaCreditedMs;
          const minPostMs = computePostIntentThreshold(trustedDurationMs);
          if (finalQualified && postIntentCreditedMs >= minPostMs) {
            if (evidence.pending_intent_kind === 'manual_switch') manualVerified = true;
            if (evidence.pending_intent_kind === 'fallback_rescue') fallbackVerified = true;
          }
        }
      }
    }

    const nextState = action === 'pause' ? 'paused' : 'closed';
    const nextClosedAt = action === 'pause' ? null : serverNowSql;

    await query(
      `UPDATE User_Playback_Evidence_Leases
       SET state = ?, client_seq = ?, last_position_ms = ?, total_credited_ms = ?, last_checkpoint_at = ?
       WHERE user_id = ? AND occurrence_id = ?`,
      [nextState, seq, positionMs, newCreditedMs, serverNowSql, userId, occurrenceId]
    );

    await query(
      `UPDATE User_Milestone_Play_Evidence
       SET credited_ms = ?, post_intent_credited_ms = ?, max_client_seq = ?, last_event_at = ?,
           qualified_listen = ?, completed_90pct = ?,
           manual_switch_verified = ?, fallback_rescue_verified = ?,
           closed_at = COALESCE(closed_at, ?)
       WHERE user_id = ? AND occurrence_id = ?`,
      [
        newCreditedMs,
        postIntentCreditedMs,
        seq,
        serverNowSql,
        finalQualified,
        finalCompleted90,
        manualVerified,
        fallbackVerified,
        nextClosedAt,
        userId,
        occurrenceId,
      ]
    );

    return {
      status: 200,
      body: {
        occurrence_id: occurrenceId,
        state: nextState,
        seq,
        credited_ms: newCreditedMs,
        qualified_listen: finalQualified,
        completed_90pct: finalCompleted90,
      },
    };
  });

  const awarded = action === 'end' && txResult.body.credited_ms > 0
    ? await safeNewMilestones(userId)
    : [];
  return {
    status: 200,
    body: {
      ...txResult.body,
      new_milestones: awarded,
    },
  };
}

async function recordContentViewEvidence({
  userId,
  contentKind,
  normalizedTrackKey,
  masterTrackId = null,
  provider = null,
  externalId = null,
  contentStatus,
}) {
  if (!userId || !['credits', 'lyrics'].includes(contentKind) || !normalizedTrackKey) {
    return false;
  }
  const safeProvider = provider && PLATFORMS.has(provider) ? provider : null;
  const safeExternalId = typeof externalId === 'string' && externalId.trim()
    ? externalId.trim().slice(0, 255)
    : null;
  const safeMasterId = masterTrackId != null && Number.isInteger(Number(masterTrackId)) && Number(masterTrackId) > 0
    ? Number(masterTrackId)
    : null;
  const safeStatus = String(contentStatus || 'ok').slice(0, 32);

  try {
    const result = await db.query(
      `INSERT IGNORE INTO User_Milestone_Content_Views
         (user_id, content_kind, normalized_track_key, master_track_id, provider, external_id, content_status, viewed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(6))`,
      [
        Number(userId),
        contentKind,
        String(normalizedTrackKey).slice(0, 280),
        safeMasterId,
        safeProvider,
        safeExternalId,
        safeStatus,
      ]
    );
    return Number(result?.affectedRows || 0) > 0;
  } catch {
    return false;
  }
}

module.exports = {
  UUID_RE,
  PLATFORMS,
  SOURCE_INTENT_TTL_SECONDS,
  CONTEXT_GRANT_TTL_SECONDS,
  LEASE_TTL_MS,
  MAX_HEARTBEAT_GAP_MS,
  ELAPSED_SLOP_MS,
  END_MAX_DELTA_MS,
  QUALIFIED_MIN_MS,
  signSourceIntentToken,
  verifySourceIntentToken,
  signContextGrant,
  verifyContextGrant,
  normalizeTimezone,
  computeLocalTimeInfo,
  startPlaybackEvidence,
  checkpointPlaybackEvidence,
  stopPlaybackEvidence,
  recordContentViewEvidence,
};
