const crypto = require('crypto');
const db = require('../config/db');
const { getProviderAdapter, ProviderError } = require('../providers');
const {
  getValidAccessToken,
  hasRequiredExportScope,
  importProviderPlaylistPage,
  exportOmniStreamPlaylist,
} = require('./providerSyncService');

const DRIFT_PLATFORMS = new Set(['Spotify', 'YouTube']);
const MAX_LINKS_PER_CHECK = 20;
const DEFAULT_MAX_REMOTE_PAGES = 5;
const REMOTE_PAGE_LIMIT = 50;
const REMOTE_CHECK_TIMEOUT_MS = 12_000;
const IMPORT_DESCRIPTION_RE = /^Imported from (Spotify|YouTube) \(([^)]+)\)$/;

const inFlightDriftChecks = new Map();
const resolutionLocks = new Map();

function getMaxRemotePages() {
  const raw = Number(process.env.DRIFT_MAX_REMOTE_PAGES);
  if (Number.isInteger(raw) && raw >= 1 && raw <= 20) return raw;
  return DEFAULT_MAX_REMOTE_PAGES;
}

function makeDriftError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function withKeyedLock(lockMap, key, fn) {
  const prev = lockMap.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const cleanup = next.finally(() => {
    if (lockMap.get(key) === cleanup) {
      lockMap.delete(key);
    }
  });
  lockMap.set(key, cleanup);
  return next;
}

function normalizeSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  return {
    title: String(snapshot.title || '').trim(),
    description: String(snapshot.description || '').trim(),
    items: Array.isArray(snapshot.items) ? snapshot.items.map((id) => String(id)) : [],
  };
}

function hashSnapshot(snapshot) {
  const normalized = normalizeSnapshot(snapshot);
  if (!normalized) return null;
  const membership = [...normalized.items].sort();
  const canonical = JSON.stringify({
    title: normalized.title,
    description: normalized.description,
    items: normalized.items,
    membership,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function computeRevision({ localHash, remoteHash, localBaseline, remoteBaseline }) {
  const payload = JSON.stringify({
    local_hash: localHash || null,
    remote_hash: remoteHash || null,
    local_baseline: localBaseline || null,
    remote_baseline: remoteBaseline || null,
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function parseJsonSnapshot(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return normalizeSnapshot(raw);
  if (typeof raw === 'string') {
    try {
      return normalizeSnapshot(JSON.parse(raw));
    } catch {
      return null;
    }
  }
  return null;
}

function parseJsonObject(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return null;
}

function countOccurrences(items) {
  const counts = new Map();
  for (const item of items) {
    counts.set(item, (counts.get(item) || 0) + 1);
  }
  return counts;
}

function diffSnapshots(baselineSnapshot, currentSnapshot) {
  const base = normalizeSnapshot(baselineSnapshot);
  const curr = normalizeSnapshot(currentSnapshot);
  if (!base || !curr) {
    return { added: 0, removed: 0, order_changed: false, metadata_changed: false };
  }

  const baseCounts = countOccurrences(base.items);
  const currCounts = countOccurrences(curr.items);

  let added = 0;
  let removed = 0;
  for (const [item, count] of currCounts.entries()) {
    const prev = baseCounts.get(item) || 0;
    if (count > prev) added += count - prev;
  }
  for (const [item, count] of baseCounts.entries()) {
    const next = currCounts.get(item) || 0;
    if (count > next) removed += count - next;
  }

  // Check whether relative order of shared items changed
  let orderChanged = false;
  if (added === 0 && removed === 0) {
    if (base.items.length === curr.items.length) {
      for (let i = 0; i < base.items.length; i += 1) {
        if (base.items[i] !== curr.items[i]) {
          orderChanged = true;
          break;
        }
      }
    }
  } else {
    const sharedSet = new Set();
    for (const item of baseCounts.keys()) {
      if (currCounts.has(item)) sharedSet.add(item);
    }
    const baseShared = base.items.filter((i) => sharedSet.has(i));
    const currShared = curr.items.filter((i) => sharedSet.has(i));
    const minLen = Math.min(baseShared.length, currShared.length);
    for (let i = 0; i < minLen; i += 1) {
      if (baseShared[i] !== currShared[i]) {
        orderChanged = true;
        break;
      }
    }
  }

  const metadataChanged = base.title !== curr.title || base.description !== curr.description;
  return {
    added,
    removed,
    order_changed: orderChanged,
    metadata_changed: metadataChanged,
  };
}

function emptyChanges() {
  return {
    local_added: 0,
    local_removed: 0,
    remote_added: 0,
    remote_removed: 0,
    order_changed: false,
    metadata_changed: false,
  };
}

async function buildLocalPlaylistSnapshot(playlistId, platform) {
  const plRows = await db.query(
    `SELECT playlist_id, owner_id, title, description, playlist_type
     FROM Playlists
     WHERE playlist_id = ?
     LIMIT 1`,
    [playlistId]
  );
  const playlist = plRows[0];
  if (!playlist) return null;

  const trackRows = await db.query(
    `SELECT pt.order_index, pt.master_track_id,
            (
              SELECT ps.external_track_id
              FROM Platform_Sources ps
              WHERE ps.master_track_id = pt.master_track_id
                AND ps.platform = ?
                AND ps.is_available = TRUE
              ORDER BY ps.source_id ASC
              LIMIT 1
            ) AS external_track_id
     FROM Playlist_Tracks pt
     WHERE pt.playlist_id = ?
     ORDER BY pt.order_index ASC, pt.master_track_id ASC`,
    [platform, playlistId]
  );

  const items = [];
  const externalIds = [];
  for (const row of trackRows || []) {
    if (row.external_track_id) {
      items.push(`ext:${row.external_track_id}`);
      externalIds.push(String(row.external_track_id));
    } else {
      items.push(`mt:${row.master_track_id}`);
      externalIds.push(null);
    }
  }

  const snapshot = normalizeSnapshot({
    title: playlist.title || '',
    description: playlist.description || '',
    items,
  });

  return {
    playlist,
    snapshot,
    hash: hashSnapshot(snapshot),
    externalIds,
  };
}

async function fetchRemotePlaylistSnapshot(adapter, accessToken, platform, externalPlaylistId, options = {}) {
  const maxPages = options.maxPages || getMaxRemotePages();
  const signal = options.signal || AbortSignal.timeout(REMOTE_CHECK_TIMEOUT_MS);

  let title = '';
  let description = '';
  if (typeof adapter.getPlaylistMetadata === 'function') {
    const meta = await adapter.getPlaylistMetadata(accessToken, externalPlaylistId, { signal });
    title = meta?.title || '';
    description = meta?.description || '';
  }

  const items = [];
  let cursor = platform === 'Spotify' ? '0' : '';
  let nextCursor = null;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    if (signal.aborted) {
      return { partial: true, snapshot: null, hash: null };
    }
    const page = await adapter.fetchPlaylistTracksPage(
      accessToken,
      externalPlaylistId,
      cursor || undefined,
      REMOTE_PAGE_LIMIT
    );
    for (const item of page?.items || []) {
      if (item?.external_id) {
        items.push(String(item.external_id));
      }
    }
    nextCursor = page?.nextCursor || null;
    if (!nextCursor) break;
    cursor = nextCursor;
  }

  if (nextCursor) {
    return { partial: true, snapshot: null, hash: null };
  }

  const snapshot = normalizeSnapshot({ title, description, items });
  return {
    partial: false,
    snapshot,
    hash: hashSnapshot(snapshot),
  };
}

async function upsertPlaylistProviderLink({
  userId,
  playlistId,
  platform,
  externalUserId,
  externalPlaylistId,
  localSnapshot = null,
  remoteSnapshot = null,
}) {
  if (!DRIFT_PLATFORMS.has(platform)) return;
  if (!externalUserId || !externalPlaylistId || String(externalPlaylistId).startsWith('__')) return;

  const normLocal = normalizeSnapshot(localSnapshot);
  const normRemote = normalizeSnapshot(remoteSnapshot);
  const localBaseline = normLocal ? hashSnapshot(normLocal) : null;
  const remoteBaseline = normRemote ? hashSnapshot(normRemote) : null;

  await db.query(
    `INSERT INTO Playlist_Provider_Links
       (user_id, playlist_id, platform, external_user_id, external_playlist_id,
        local_baseline, remote_baseline, local_baseline_snapshot, remote_baseline_snapshot,
        dismissed_revision, snoozed_revision, snoozed_until, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NOW())
     ON DUPLICATE KEY UPDATE
       external_user_id = VALUES(external_user_id),
       external_playlist_id = VALUES(external_playlist_id),
       local_baseline = VALUES(local_baseline),
       remote_baseline = VALUES(remote_baseline),
       local_baseline_snapshot = VALUES(local_baseline_snapshot),
       remote_baseline_snapshot = VALUES(remote_baseline_snapshot),
       dismissed_revision = NULL,
       snoozed_revision = NULL,
       snoozed_until = NULL,
       checked_at = NOW()`,
    [
      userId,
      playlistId,
      platform,
      String(externalUserId),
      String(externalPlaylistId),
      localBaseline,
      remoteBaseline,
      normLocal ? JSON.stringify(normLocal) : null,
      normRemote ? JSON.stringify(normRemote) : null,
    ]
  );
}

async function loadConnectedAccountsMap(userId) {
  const rows = await db.query(
    `SELECT connection_id, platform_name, external_user_id, granted_scopes
     FROM Connected_Accounts
     WHERE user_id = ? AND platform_name IN ('Spotify', 'YouTube')`,
    [userId]
  );
  const map = new Map();
  for (const row of rows || []) {
    map.set(row.platform_name, row);
  }
  return map;
}

async function backfillLegacyImportLinks(userId, connectedByPlatform) {
  try {
    const legacyPlaylists = await db.query(
      `SELECT p.playlist_id, p.title, p.description
       FROM Playlists p
       WHERE p.owner_id = ?
         AND p.playlist_type = 'Imported'
         AND NOT EXISTS (
           SELECT 1 FROM Playlist_Provider_Links ppl
           WHERE ppl.user_id = ? AND ppl.playlist_id = p.playlist_id
         )
       LIMIT 25`,
      [userId, userId]
    );

    for (const pl of legacyPlaylists || []) {
      let platform = null;
      let externalPlaylistId = null;

      const desc = typeof pl.description === 'string' ? pl.description.trim() : '';
      const descMatch = desc.match(IMPORT_DESCRIPTION_RE);
      if (descMatch) {
        const candidatePlatform = descMatch[1];
        const candidateExtId = descMatch[2].trim();
        if (DRIFT_PLATFORMS.has(candidatePlatform) && candidateExtId && !candidateExtId.startsWith('__')) {
          platform = candidatePlatform;
          externalPlaylistId = candidateExtId;
        }
      }

      if (!platform || !externalPlaylistId) {
        // Fallback: exact unambiguous provenance from User_Import_Entries for this playlist's tracks
        const provRows = await db.query(
          `SELECT DISTINCT uie.provider, uie.external_playlist_id
           FROM Playlist_Tracks pt
           INNER JOIN User_Import_Entries uie
             ON uie.user_id = ?
            AND uie.master_track_id = pt.master_track_id
            AND uie.source_type = 'playlist'
           WHERE pt.playlist_id = ?
             AND uie.provider IN ('Spotify', 'YouTube')
             AND uie.external_playlist_id IS NOT NULL
             AND uie.external_playlist_id <> ''
             AND uie.external_playlist_id NOT LIKE '\\_\\_%'
           LIMIT 2`,
          [userId, pl.playlist_id]
        );
        if (provRows.length === 1) {
          platform = provRows[0].provider;
          externalPlaylistId = String(provRows[0].external_playlist_id).trim();
        }
      }

      if (!platform || !externalPlaylistId || externalPlaylistId.startsWith('__')) continue;
      const conn = connectedByPlatform.get(platform);
      if (!conn?.external_user_id) continue;

      // Insert with NULL baselines so drift reports 'unknown' and NEVER fabricates drift.
      await db.query(
        `INSERT IGNORE INTO Playlist_Provider_Links
           (user_id, playlist_id, platform, external_user_id, external_playlist_id,
            local_baseline, remote_baseline, local_baseline_snapshot, remote_baseline_snapshot)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL)`,
        [userId, pl.playlist_id, platform, String(conn.external_user_id), externalPlaylistId]
      );
    }
  } catch {
    // Non-fatal legacy backfill
  }
}

async function evaluateDriftLink(userId, link, connectedByPlatform) {
  const linkId = Number(link.link_id);
  const playlistId = Number(link.playlist_id);
  const platform = link.platform;
  const externalPlaylistId = String(link.external_playlist_id);
  const conn = connectedByPlatform.get(platform);

  const localData = await buildLocalPlaylistSnapshot(playlistId, platform);
  const title = localData?.playlist?.title || link.playlist_title || 'Untitled Playlist';

  // Verify same connected account ownership BEFORE any remote call.
  if (!conn || String(conn.external_user_id) !== String(link.external_user_id)) {
    return {
      linkResult: {
        link_id: linkId,
        playlist_id: playlistId,
        platform,
        external_playlist_id: externalPlaylistId,
        title,
        status: 'disconnected',
        local_changed: false,
        remote_changed: false,
        revision: null,
        suppressed: false,
        suppression_reason: null,
        snoozed_until: null,
        changes: emptyChanges(),
        capabilities: {
          can_reimport: false,
          can_export_copy: false,
          export_scope_granted: false,
        },
      },
      partial: false,
      currentRevision: null,
      localData,
      remoteSnapshot: null,
    };
  }

  const exportScopeGranted = hasRequiredExportScope(platform, conn.granted_scopes);
  const capabilities = {
    can_reimport: true,
    can_export_copy: true,
    export_scope_granted: exportScopeGranted,
  };

  if (!localData) {
    return {
      linkResult: {
        link_id: linkId,
        playlist_id: playlistId,
        platform,
        external_playlist_id: externalPlaylistId,
        title,
        status: 'unknown',
        local_changed: false,
        remote_changed: false,
        revision: null,
        suppressed: false,
        suppression_reason: null,
        snoozed_until: null,
        changes: emptyChanges(),
        capabilities,
      },
      partial: true,
      currentRevision: null,
      localData: null,
      remoteSnapshot: null,
    };
  }

  let tokenInfo;
  try {
    tokenInfo = await getValidAccessToken(userId, platform);
  } catch (err) {
    const isDisconnected = err?.code === 'NOT_CONNECTED' || err?.code === 'TOKEN_EXPIRED';
    return {
      linkResult: {
        link_id: linkId,
        playlist_id: playlistId,
        platform,
        external_playlist_id: externalPlaylistId,
        title,
        status: isDisconnected ? 'disconnected' : 'unknown',
        local_changed: false,
        remote_changed: false,
        revision: null,
        suppressed: false,
        suppression_reason: null,
        snoozed_until: null,
        changes: emptyChanges(),
        capabilities: isDisconnected
          ? { can_reimport: false, can_export_copy: false, export_scope_granted: false }
          : capabilities,
      },
      partial: !isDisconnected,
      currentRevision: null,
      localData,
      remoteSnapshot: null,
    };
  }

  let remoteData;
  try {
    remoteData = await fetchRemotePlaylistSnapshot(
      tokenInfo.adapter,
      tokenInfo.accessToken,
      platform,
      externalPlaylistId
    );
  } catch (err) {
    const isDisconnected = err?.code === 'TOKEN_EXPIRED';
    return {
      linkResult: {
        link_id: linkId,
        playlist_id: playlistId,
        platform,
        external_playlist_id: externalPlaylistId,
        title,
        status: isDisconnected ? 'disconnected' : 'unknown',
        local_changed: false,
        remote_changed: false,
        revision: null,
        suppressed: false,
        suppression_reason: null,
        snoozed_until: null,
        changes: emptyChanges(),
        capabilities: isDisconnected
          ? { can_reimport: false, can_export_copy: false, export_scope_granted: false }
          : capabilities,
      },
      partial: !isDisconnected,
      currentRevision: null,
      localData,
      remoteSnapshot: null,
    };
  }

  if (remoteData.partial || !remoteData.snapshot || !remoteData.hash) {
    return {
      linkResult: {
        link_id: linkId,
        playlist_id: playlistId,
        platform,
        external_playlist_id: externalPlaylistId,
        title,
        status: 'unknown',
        local_changed: Boolean(link.local_baseline && localData.hash !== link.local_baseline),
        remote_changed: false,
        revision: null,
        suppressed: false,
        suppression_reason: null,
        snoozed_until: null,
        changes: emptyChanges(),
        capabilities,
      },
      partial: true,
      currentRevision: null,
      localData,
      remoteSnapshot: null,
    };
  }

  const revision = computeRevision({
    localHash: localData.hash,
    remoteHash: remoteData.hash,
    localBaseline: link.local_baseline || null,
    remoteBaseline: link.remote_baseline || null,
  });

  // NULL baselines MUST report status: 'unknown' and never fabricate drift.
  let status = 'unknown';
  let localChanged = false;
  let remoteChanged = false;
  let changes = emptyChanges();

  if (link.local_baseline && link.remote_baseline) {
    localChanged = localData.hash !== link.local_baseline;
    remoteChanged = remoteData.hash !== link.remote_baseline;
    status = (localChanged || remoteChanged) ? 'drift' : 'clean';

    const localBaselineSnap = parseJsonSnapshot(link.local_baseline_snapshot);
    const remoteBaselineSnap = parseJsonSnapshot(link.remote_baseline_snapshot);
    const localDiff = localBaselineSnap
      ? diffSnapshots(localBaselineSnap, localData.snapshot)
      : { added: 0, removed: 0, order_changed: false, metadata_changed: false };
    const remoteDiff = remoteBaselineSnap
      ? diffSnapshots(remoteBaselineSnap, remoteData.snapshot)
      : { added: 0, removed: 0, order_changed: false, metadata_changed: false };

    changes = {
      local_added: localDiff.added,
      local_removed: localDiff.removed,
      remote_added: remoteDiff.added,
      remote_removed: remoteDiff.removed,
      order_changed: Boolean(localDiff.order_changed || remoteDiff.order_changed),
      metadata_changed: Boolean(localDiff.metadata_changed || remoteDiff.metadata_changed),
    };
  }

  let suppressed = false;
  let suppressionReason = null;
  let snoozedUntilIso = null;

  if (link.dismissed_revision && link.dismissed_revision === revision) {
    suppressed = true;
    suppressionReason = 'dismissed';
  } else if (
    link.snoozed_revision &&
    link.snoozed_revision === revision &&
    link.snoozed_until
  ) {
    const snoozeMs = new Date(link.snoozed_until).getTime();
    if (!Number.isNaN(snoozeMs) && snoozeMs > Date.now()) {
      suppressed = true;
      suppressionReason = 'snoozed';
      snoozedUntilIso = new Date(snoozeMs).toISOString();
    }
  }

  await db.query(
    `UPDATE Playlist_Provider_Links SET checked_at = NOW() WHERE link_id = ? AND user_id = ?`,
    [linkId, userId]
  ).catch(() => {});

  return {
    linkResult: {
      link_id: linkId,
      playlist_id: playlistId,
      platform,
      external_playlist_id: externalPlaylistId,
      title,
      status,
      local_changed: localChanged,
      remote_changed: remoteChanged,
      revision,
      suppressed,
      suppression_reason: suppressionReason,
      snoozed_until: snoozedUntilIso,
      changes,
      capabilities,
    },
    partial: false,
    currentRevision: revision,
    localData,
    remoteSnapshot: remoteData.snapshot,
    remoteHash: remoteData.hash,
  };
}

async function getUserPlaylistDrift(userId) {
  const key = String(userId);
  if (inFlightDriftChecks.has(key)) {
    return inFlightDriftChecks.get(key);
  }

  const promise = (async () => {
    const connectedByPlatform = await loadConnectedAccountsMap(userId);
    await backfillLegacyImportLinks(userId, connectedByPlatform);

    const linkRows = await db.query(
      `SELECT ppl.link_id, ppl.user_id, ppl.playlist_id, ppl.platform, ppl.external_user_id,
              ppl.external_playlist_id, ppl.local_baseline, ppl.remote_baseline,
              ppl.local_baseline_snapshot, ppl.remote_baseline_snapshot,
              ppl.dismissed_revision, ppl.snoozed_revision, ppl.snoozed_until, ppl.checked_at,
              p.title AS playlist_title
       FROM Playlist_Provider_Links ppl
       INNER JOIN Playlists p ON p.playlist_id = ppl.playlist_id
       WHERE ppl.user_id = ?
       ORDER BY ppl.updated_at DESC, ppl.link_id DESC
       LIMIT ?`,
      [userId, MAX_LINKS_PER_CHECK]
    );

    const links = [];
    let partial = false;

    for (const row of linkRows || []) {
      const evaluated = await evaluateDriftLink(userId, row, connectedByPlatform);
      links.push(evaluated.linkResult);
      if (evaluated.partial) partial = true;
    }

    return { links, partial };
  })().finally(() => {
    inFlightDriftChecks.delete(key);
  });

  inFlightDriftChecks.set(key, promise);
  return promise;
}

async function loadOwnedLink(userId, linkId) {
  const rows = await db.query(
    `SELECT ppl.link_id, ppl.user_id, ppl.playlist_id, ppl.platform, ppl.external_user_id,
            ppl.external_playlist_id, ppl.local_baseline, ppl.remote_baseline,
            ppl.local_baseline_snapshot, ppl.remote_baseline_snapshot,
            ppl.dismissed_revision, ppl.snoozed_revision, ppl.snoozed_until, ppl.checked_at,
            p.title AS playlist_title
     FROM Playlist_Provider_Links ppl
     INNER JOIN Playlists p ON p.playlist_id = ppl.playlist_id
     WHERE ppl.link_id = ? AND ppl.user_id = ?
     LIMIT 1`,
    [linkId, userId]
  );
  return rows[0] || null;
}

async function suppressPlaylistDrift({ userId, linkId, action, revision, snoozeHours }) {
  if (!Number.isInteger(linkId) || linkId <= 0) {
    throw makeDriftError(400, 'INVALID_LINK_ID', 'Invalid playlist link id');
  }
  if (action !== 'snooze' && action !== 'dismiss') {
    throw makeDriftError(400, 'INVALID_ACTION', 'action must be snooze or dismiss');
  }
  const cleanRevision = typeof revision === 'string' ? revision.trim() : '';
  if (!cleanRevision || cleanRevision.length > 64) {
    throw makeDriftError(400, 'INVALID_REVISION', 'A valid revision string is required');
  }
  const rawHours = snoozeHours === undefined || snoozeHours === null ? 24 : Number(snoozeHours);
  const clampedHours = Number.isFinite(rawHours) ? Math.min(Math.max(Math.round(rawHours), 1), 168) : 24;

  const link = await loadOwnedLink(userId, linkId);
  if (!link) {
    throw makeDriftError(404, 'LINK_NOT_FOUND', 'Playlist sync link not found');
  }

  const connectedByPlatform = await loadConnectedAccountsMap(userId);
  const evaluated = await evaluateDriftLink(userId, link, connectedByPlatform);
  if (!evaluated.currentRevision || evaluated.currentRevision !== cleanRevision) {
    throw makeDriftError(
      409,
      'STALE_REVISION',
      'Playlist drift state has changed; refresh before suppressing',
      { current_revision: evaluated.currentRevision || null }
    );
  }

  if (action === 'dismiss') {
    await db.query(
      `UPDATE Playlist_Provider_Links
       SET dismissed_revision = ?, snoozed_revision = NULL, snoozed_until = NULL, checked_at = NOW()
       WHERE link_id = ? AND user_id = ?`,
      [cleanRevision, linkId, userId]
    );
    return {
      link_id: linkId,
      action: 'dismiss',
      revision: cleanRevision,
      snoozed_until: null,
    };
  }

  const snoozedUntil = new Date(Date.now() + clampedHours * 3600_000);
  await db.query(
    `UPDATE Playlist_Provider_Links
     SET snoozed_revision = ?, snoozed_until = ?, dismissed_revision = NULL, checked_at = NOW()
     WHERE link_id = ? AND user_id = ?`,
    [cleanRevision, snoozedUntil, linkId, userId]
  );

  return {
    link_id: linkId,
    action: 'snooze',
    revision: cleanRevision,
    snoozed_until: snoozedUntil.toISOString(),
  };
}

function hasLocalRemoteDiscrepancy({
  localData,
  remoteSnapshot,
  skippedCount,
  reviewQueuedCount,
}) {
  if (skippedCount > 0 || reviewQueuedCount > 0) return true;
  if (!localData || !remoteSnapshot) return true;

  const localExt = localData.externalIds || [];
  const remoteItems = remoteSnapshot.items || [];
  if (localExt.length !== remoteItems.length) return true;
  for (let i = 0; i < localExt.length; i += 1) {
    if (!localExt[i] || String(localExt[i]) !== String(remoteItems[i])) {
      return true;
    }
  }
  return false;
}

async function resolvePlaylistDrift({
  userId,
  linkId,
  action,
  revision,
  approved,
  idempotencyKey,
}) {
  if (!Number.isInteger(linkId) || linkId <= 0) {
    throw makeDriftError(400, 'INVALID_LINK_ID', 'Invalid playlist link id');
  }
  if (action !== 'reimport' && action !== 'export_copy') {
    throw makeDriftError(400, 'INVALID_ACTION', 'action must be reimport or export_copy');
  }
  if (approved !== true) {
    throw makeDriftError(
      400,
      'APPROVAL_REQUIRED',
      'Explicit user approval is required to resolve playlist drift'
    );
  }
  const cleanKey = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
  if (!cleanKey || cleanKey.length > 128) {
    throw makeDriftError(400, 'INVALID_IDEMPOTENCY_KEY', 'idempotency_key must be 1-128 characters');
  }
  const cleanRevision = typeof revision === 'string' ? revision.trim() : '';
  if (!cleanRevision || cleanRevision.length > 64) {
    throw makeDriftError(400, 'INVALID_REVISION', 'A valid revision string is required');
  }

  const lockKey = `${userId}:${linkId}:${cleanKey}`;
  return withKeyedLock(resolutionLocks, lockKey, async () => {
    // 1. Idempotency replay check (never create duplicate external copies)
    const existingRes = await db.query(
      `SELECT response_json
       FROM Playlist_Drift_Resolutions
       WHERE user_id = ? AND link_id = ? AND idempotency_key = ?
       LIMIT 1`,
      [userId, linkId, cleanKey]
    );
    if (existingRes.length) {
      const saved = parseJsonObject(existingRes[0].response_json) || {};
      return { ...saved, idempotent_replay: true };
    }

    // 2. Verify link ownership & connected account ownership
    const link = await loadOwnedLink(userId, linkId);
    if (!link) {
      throw makeDriftError(404, 'LINK_NOT_FOUND', 'Playlist sync link not found');
    }

    const connectedByPlatform = await loadConnectedAccountsMap(userId);
    const conn = connectedByPlatform.get(link.platform);
    if (!conn || String(conn.external_user_id) !== String(link.external_user_id)) {
      throw makeDriftError(
        409,
        'ACCOUNT_DISCONNECTED',
        `The original ${link.platform} account for this playlist link is disconnected or changed`
      );
    }

    // 3. Verify current revision
    const evaluated = await evaluateDriftLink(userId, link, connectedByPlatform);
    if (!evaluated.currentRevision || evaluated.currentRevision !== cleanRevision) {
      throw makeDriftError(
        409,
        'STALE_REVISION',
        'Playlist drift state has changed; refresh and review before resolving',
        { current_revision: evaluated.currentRevision || null }
      );
    }

    let responsePayload;

    if (action === 'export_copy') {
      const exported = await exportOmniStreamPlaylist(userId, link.platform, Number(link.playlist_id), true);
      let relinked = false;
      let newRevision;

      if (exported.status === 'Success' && exported.external_playlist_id) {
        const freshLocal = await buildLocalPlaylistSnapshot(Number(link.playlist_id), link.platform);
        const exportedExternalIds = Array.isArray(exported._exported_external_ids)
          ? exported._exported_external_ids
          : (freshLocal?.externalIds || []).filter(Boolean);
        const verifiedRemoteSnap = normalizeSnapshot({
          title: freshLocal?.snapshot?.title || link.playlist_title || '',
          description: '',
          items: exportedExternalIds,
        });
        const localHash = freshLocal?.hash || null;
        const remoteHash = hashSnapshot(verifiedRemoteSnap);

        await db.query(
          `UPDATE Playlist_Provider_Links
           SET external_playlist_id = ?,
               local_baseline = ?,
               remote_baseline = ?,
               local_baseline_snapshot = ?,
               remote_baseline_snapshot = ?,
               dismissed_revision = NULL,
               snoozed_revision = NULL,
               snoozed_until = NULL,
               checked_at = NOW()
           WHERE link_id = ? AND user_id = ?`,
          [
            String(exported.external_playlist_id),
            localHash,
            remoteHash,
            freshLocal?.snapshot ? JSON.stringify(freshLocal.snapshot) : null,
            JSON.stringify(verifiedRemoteSnap),
            linkId,
            userId,
          ]
        );
        relinked = true;
        newRevision = computeRevision({
          localHash,
          remoteHash,
          localBaseline: localHash,
          remoteBaseline: remoteHash,
        });
      }

      responsePayload = {
        link_id: linkId,
        action: 'export_copy',
        status: exported.status,
        relinked,
        external_playlist_id: exported.external_playlist_id,
        external_playlist_url: exported.external_playlist_url,
        tracks_processed: exported.tracks_processed,
        total_count: exported.total_count,
        unmatched_tracks: exported.unmatched_tracks || [],
        failed_tracks: exported.failed_tracks || [],
        error_message: exported.error_message || null,
        ...(relinked ? { revision: newRevision } : {}),
      };
    } else {
      // Explicit merge-only reimport across bounded pages (NEVER deletes local tracks)
      const maxPages = getMaxRemotePages();
      let cursor = link.platform === 'Spotify' ? '0' : undefined;
      let tracksProcessed = 0;
      let importedCount = 0;
      let matchedCount = 0;
      let duplicateCount = 0;
      let skippedCount = 0;
      let reviewQueuedCount = 0;
      let partial = false;

      for (let pageIdx = 0; pageIdx < maxPages; pageIdx += 1) {
        const pageResult = await importProviderPlaylistPage(
          userId,
          link.platform,
          String(link.external_playlist_id),
          link.playlist_title,
          cursor,
          null,
          REMOTE_PAGE_LIMIT
        );
        tracksProcessed += Number(pageResult.tracks_processed) || 0;
        importedCount += Number(pageResult.imported_count) || 0;
        matchedCount += Number(pageResult.matched_count) || 0;
        duplicateCount += Number(pageResult.duplicate_count) || 0;
        skippedCount += Number(pageResult.skipped_count) || 0;
        reviewQueuedCount += Number(pageResult.review_queued_count) || 0;

        if (pageResult.rate_limited) {
          partial = true;
          break;
        }
        if (!pageResult.next_cursor) {
          cursor = null;
          break;
        }
        cursor = pageResult.next_cursor;
        if (pageIdx === maxPages - 1 && cursor) {
          partial = true;
        }
      }

      const freshLocal = await buildLocalPlaylistSnapshot(Number(link.playlist_id), link.platform);
      const remoteSnapshot = evaluated.remoteSnapshot;
      const remoteHash = evaluated.remoteHash || (remoteSnapshot ? hashSnapshot(remoteSnapshot) : null);

      const retainedLocalDiscrepancies = hasLocalRemoteDiscrepancy({
        localData: freshLocal,
        remoteSnapshot,
        skippedCount,
        reviewQueuedCount,
      });
      const discrepancyNote = retainedLocalDiscrepancies
        ? 'Merge-only reimport preserved existing local tracks or ordering differences; local and remote playlists are not identical.'
        : null;

      let newRevision = null;
      if (!partial && freshLocal?.hash && remoteHash) {
        await db.query(
          `UPDATE Playlist_Provider_Links
           SET local_baseline = ?,
               remote_baseline = ?,
               local_baseline_snapshot = ?,
               remote_baseline_snapshot = ?,
               dismissed_revision = NULL,
               snoozed_revision = NULL,
               snoozed_until = NULL,
               checked_at = NOW()
           WHERE link_id = ? AND user_id = ?`,
          [
            freshLocal.hash,
            remoteHash,
            JSON.stringify(freshLocal.snapshot),
            JSON.stringify(remoteSnapshot),
            linkId,
            userId,
          ]
        );
        newRevision = computeRevision({
          localHash: freshLocal.hash,
          remoteHash,
          localBaseline: freshLocal.hash,
          remoteBaseline: remoteHash,
        });
      }

      responsePayload = {
        link_id: linkId,
        action: 'reimport',
        status: partial ? 'Partial_Failure' : 'Success',
        merge_only: true,
        tracks_processed: tracksProcessed,
        imported_count: importedCount,
        matched_count: matchedCount,
        duplicate_count: duplicateCount,
        skipped_count: skippedCount,
        review_queued_count: reviewQueuedCount,
        retained_local_discrepancies: retainedLocalDiscrepancies,
        discrepancy_note: discrepancyNote,
        partial,
        revision: newRevision,
      };
    }

    await db.query(
      `INSERT IGNORE INTO Playlist_Drift_Resolutions
         (user_id, link_id, idempotency_key, action, revision, response_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [userId, linkId, cleanKey, action, cleanRevision, JSON.stringify(responsePayload)]
    ).catch(() => {});

    return responsePayload;
  });
}

module.exports = {
  DRIFT_PLATFORMS,
  MAX_LINKS_PER_CHECK,
  getMaxRemotePages,
  normalizeSnapshot,
  hashSnapshot,
  computeRevision,
  diffSnapshots,
  buildLocalPlaylistSnapshot,
  fetchRemotePlaylistSnapshot,
  upsertPlaylistProviderLink,
  getUserPlaylistDrift,
  suppressPlaylistDrift,
  resolvePlaylistDrift,
};
