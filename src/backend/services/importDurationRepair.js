const db = require('../config/db');
const { getProviderAdapter } = require('../providers');
const { transaction } = require('./listeningHistoryService');
const { invalidateTrackStreamCache } = require('./dsaRegistry');

const BATCH_SIZE = 12;

function verifiedDurationSeconds(milliseconds) {
  const seconds = Math.round(Number(milliseconds) / 1000);
  return Number.isInteger(seconds) && seconds > 1 && seconds <= 86400 ? seconds : null;
}

async function updatePlaceholderDuration(query, trackId, duration) {
  const result = await query(
    `UPDATE Master_Tracks SET duration_seconds = ?
     WHERE master_track_id = ? AND duration_seconds = 1 AND is_demo = FALSE AND status = 'Active'`,
    [duration, trackId]
  );
  if (!result.affectedRows) return false;
  await query(
    `UPDATE Playlists p
     JOIN (
       SELECT playlist_id, COUNT(*) AS copies FROM Playlist_Tracks
       WHERE master_track_id = ? GROUP BY playlist_id
     ) tracks ON tracks.playlist_id = p.playlist_id
     SET p.total_duration_seconds = p.total_duration_seconds + tracks.copies * ?`,
    [trackId, duration - 1]
  );
  return true;
}

async function findImportedDurationCandidates(userId, afterId = 0, trackIds = null) {
  return db.query(
    `SELECT mt.master_track_id, mt.title, entry.provider, entry.external_track_id
     FROM (
       SELECT i.master_track_id, MIN(i.entry_id) AS entry_id
       FROM User_Import_Entries i
       JOIN Master_Tracks track ON track.master_track_id = i.master_track_id
       JOIN Platform_Sources ps ON ps.master_track_id = i.master_track_id
         AND ps.platform = i.provider AND BINARY ps.external_track_id = BINARY i.external_track_id
       WHERE i.user_id = ? AND i.source_type = 'playlist' AND i.master_track_id > ?
         ${trackIds ? `AND i.master_track_id IN (${trackIds.map(() => '?').join(', ')})` : ''}
         AND track.duration_seconds = 1 AND track.is_demo = FALSE AND track.status = 'Active'
         AND EXISTS (
           SELECT 1 FROM Playlist_Tracks pt JOIN Playlists p ON p.playlist_id = pt.playlist_id
           WHERE pt.master_track_id = i.master_track_id AND p.owner_id = i.user_id
             AND p.playlist_type = 'Imported'
         )
       GROUP BY i.master_track_id
       ORDER BY i.master_track_id
       LIMIT ?
     ) batch
     JOIN User_Import_Entries entry ON entry.entry_id = batch.entry_id
     JOIN Master_Tracks mt ON mt.master_track_id = batch.master_track_id
     ORDER BY mt.master_track_id`,
    [userId, afterId, ...(trackIds || []), BATCH_SIZE + 1]
  );
}

async function repairImportedDurations(userId, trackIds) {
  let updated = 0;
  const examined = new Set();
  const signal = AbortSignal.timeout(12000);
  // Recheck each submitted ID against the account's imports. The client supplies no metadata.
  const candidates = await findImportedDurationCandidates(userId, 0, trackIds);
  for (let offset = 0; offset < candidates.length && !signal.aborted; offset += 3) {
    const batch = candidates.slice(offset, offset + 3);
    const results = await Promise.all(batch.map(async (candidate) => {
      const { master_track_id: id, provider, external_track_id: externalId } = candidate;
      examined.add(id);
      let source;
      try {
        source = await getProviderAdapter(provider).verifySource(externalId, null, { officialOnly: true, signal });
      } catch (error) {
        return error.status === 429 || error.statusCode === 429 || error.code === 'RATE_LIMITED';
      }
      const duration = verifiedDurationSeconds(source?.duration_ms);
      if (!duration) return false;
      if (await transaction((query) => updatePlaceholderDuration(query, id, duration))) {
        invalidateTrackStreamCache(id);
        updated += 1;
      }
      return false;
    }));
    if (results.some(Boolean)) break;
  }
  return { updated, skipped: trackIds.length - updated, checked: examined.size };
}

module.exports = {
  BATCH_SIZE, findImportedDurationCandidates, repairImportedDurations, verifiedDurationSeconds, updatePlaceholderDuration,
};
