const db = require('../config/db');
const { ISO_FORMAT, genuineTrack, transaction } = require('./listeningHistoryService');

const DEFINITIONS = [
  ['first_steps', 'First steps', 'Save your first genuine track to your OmniStream library.', 1, 25, 'Signal Tuner badge'],
  ['artist_discovery', 'Artist discovery', 'Save tracks by five distinct catalog artists.', 5, 50, 'Roster Compass frame'],
  ['genre_exploration', 'Genre exploration', 'Save tracks across three classified genres.', 3, 50, 'Frequency Spectrum emblem'],
  ['playlist_craft', 'Playlist craft', 'Add three distinct genuine tracks to one standard playlist you own.', 3, 75, 'Studio Selector crest'],
  ['across_the_dial', 'Across the dial', 'Save a track available from two verified external providers.', 1, 50, 'Crossfade Relay badge'],
  ['library_in_transit', 'Library in transit', 'Complete a provider playlist import with at least one imported or matched track.', 1, 50, 'Transit Beacon mark'],
  ['shared_signal', 'Shared signal', 'Add a genuine track as an editor to a shared playlist or to an owned playlist with an active collaborator.', 1, 50, 'Shared Signal harmonic'],
  ['local_signal', 'Local signal', 'Complete a local upload with confirmed rights.', 1, 50, 'Direct Line seal'],
].map(([key, display_name, description, goal, xp, reward]) => ({
  key, family: key, display_name, description, goal, reward, xp,
}));

const AWARDS = `milestone_key AS \`key\`, family, display_name, CAST(sequence AS CHAR) AS sequence,
  DATE_FORMAT(unlocked_at, '${ISO_FORMAT}') AS unlocked_at, goal_snapshot, progress_snapshot, reward_snapshot, xp_snapshot`;

function evidence(query, userId) {
  return query(`WITH viewer AS (SELECT CAST(? AS UNSIGNED) AS id),
    saved AS (
      SELECT mt.master_track_id, mt.genre_id, mt.genre_source
      FROM viewer v JOIN User_Saved_Tracks st ON st.user_id = v.id
      JOIN Master_Tracks mt ON mt.master_track_id = st.master_track_id
      WHERE ${genuineTrack('mt', 'v.id')}
    ), owned_playlists AS (
      SELECT p.playlist_id, p.owner_id, p.playlist_type
      FROM Playlists p JOIN viewer v ON v.id = p.owner_id
    ), crafted AS (
      SELECT COUNT(DISTINCT pt.master_track_id) AS progress FROM owned_playlists p
      JOIN Playlist_Tracks pt ON pt.playlist_id = p.playlist_id
      JOIN Master_Tracks mt ON mt.master_track_id = pt.master_track_id
      WHERE p.playlist_type = 'Standard' AND ${genuineTrack('mt', 'p.owner_id')}
      GROUP BY p.playlist_id
    )
    SELECT
      (SELECT COUNT(*) FROM saved) AS first_steps,
      (SELECT COUNT(DISTINCT ta.artist_id) FROM saved s JOIN Track_Artists ta USING (master_track_id)) AS artist_discovery,
      (SELECT COUNT(DISTINCT s.genre_id) FROM saved s JOIN Genres g USING (genre_id)
        WHERE s.genre_source <> 'unknown' AND LOWER(g.genre_name) NOT IN ('unknown', 'unclassified')) AS genre_exploration,
      LEAST(COALESCE((SELECT MAX(progress) FROM crafted), 0), 3) AS playlist_craft,
      EXISTS (SELECT 1 FROM saved s JOIN Platform_Sources ps USING (master_track_id)
        WHERE ps.platform IN ('Spotify', 'YouTube', 'SoundCloud') AND ps.is_available = TRUE
          AND ps.verification_status = 'Verified'
        GROUP BY s.master_track_id HAVING COUNT(DISTINCT ps.platform) >= 2) AS across_the_dial,
      EXISTS (SELECT 1 FROM Import_Jobs j JOIN viewer v ON v.id = j.user_id
        WHERE j.status = 'Completed' AND LEFT(j.external_playlist_id, 1) <> '_'
          AND j.imported_count + j.matched_count >= 1) AS library_in_transit,
      (EXISTS (SELECT 1 FROM owned_playlists p JOIN Playlist_Collaborators pc USING (playlist_id)
        JOIN Users member ON member.user_id = pc.user_id AND member.account_status = 'Active'
        JOIN Playlist_Tracks pt ON pt.playlist_id = p.playlist_id AND pt.added_by_user_id = p.owner_id
        JOIN Master_Tracks mt ON mt.master_track_id = pt.master_track_id
        WHERE pc.user_id <> p.owner_id AND ${genuineTrack('mt', 'p.owner_id')})
      OR EXISTS (SELECT 1 FROM viewer v JOIN Playlist_Tracks pt ON pt.added_by_user_id = v.id
        JOIN Playlists p USING (playlist_id)
        JOIN Users owner ON owner.user_id = p.owner_id AND owner.account_status = 'Active'
        JOIN Playlist_Collaborators pc ON pc.playlist_id = p.playlist_id AND pc.user_id = v.id
          AND pc.permission_level = 'Editor'
        JOIN Master_Tracks mt ON mt.master_track_id = pt.master_track_id
        WHERE p.owner_id <> v.id AND ${genuineTrack('mt', 'v.id')})) AS shared_signal,
      EXISTS (SELECT 1 FROM viewer v JOIN Local_Uploads lu ON lu.owner_id = v.id
        JOIN Master_Tracks mt USING (master_track_id)
        WHERE lu.rights_confirmed = TRUE AND ${genuineTrack('mt', 'v.id')}) AS local_signal`, [userId]);
}

async function evaluate(query, userId) {
  await query('INSERT IGNORE INTO User_Milestone_State (user_id, next_sequence) VALUES (?, 1)', [userId]);
  const [state] = await query(`SELECT CAST(next_sequence AS CHAR) AS next_sequence
    FROM User_Milestone_State WHERE user_id = ? FOR UPDATE`, [userId]);
  const [progress] = await evidence(query, userId);
  const unlocked = await query(`SELECT ${AWARDS} FROM User_Milestone_Unlocks WHERE user_id = ?`, [userId]);
  const existing = new Set(unlocked.map(award => award.key));
  const pending = DEFINITIONS.filter(item => !existing.has(item.key) && Number(progress[item.key]) >= item.goal);
  if (!pending.length) return { progress, unlocked, awards: [] };

  const firstSequence = state.next_sequence;
  let sequence = BigInt(firstSequence);
  const values = [];
  for (const milestone of pending) {
    values.push(userId, milestone.key, String(sequence++), milestone.family, milestone.display_name, milestone.goal,
      Number(progress[milestone.key]), milestone.reward, milestone.xp);
  }
  await query(`INSERT INTO User_Milestone_Unlocks
    (user_id, milestone_key, sequence, unlocked_at, family, display_name,
     goal_snapshot, progress_snapshot, reward_snapshot, xp_snapshot)
    VALUES ${pending.map(() => '(?, ?, ?, UTC_TIMESTAMP(6), ?, ?, ?, ?, ?, ?)').join(', ')}`, values);
  await query('UPDATE User_Milestone_State SET next_sequence = ? WHERE user_id = ?', [String(sequence), userId]);
  const awards = await query(`SELECT ${AWARDS} FROM User_Milestone_Unlocks
    WHERE user_id = ? AND sequence >= CAST(? AS UNSIGNED) ORDER BY User_Milestone_Unlocks.sequence`,
  [userId, firstSequence]);
  return { progress, unlocked: [...unlocked, ...awards], awards };
}

async function newMilestones(userId) {
  try {
    if (typeof db.getPool().getConnection !== 'function') return [];
    const { awards } = await transaction(query => evaluate(query, userId));
    return awards.map(award => ({
      ...award, description: DEFINITIONS.find(item => item.key === award.key).description,
    }));
  } catch {
    // The originating mutation already committed.
    return [];
  }
}

async function getMilestones(userId, limit, cursor) {
  return transaction(async query => {
    const { progress, unlocked } = await evaluate(query, userId);
    const byKey = new Map(unlocked.map(award => [award.key, award]));
    const total_xp = unlocked.reduce((sum, award) => sum + Number(award.xp_snapshot), 0);
    const xp = total_xp % 100;
    const definitions = DEFINITIONS.map(item => {
      const award = byKey.get(item.key);
      return {
        ...item, progress: Math.min(item.goal, Number(progress[item.key])), unlocked: Boolean(award),
        unlocked_at: award?.unlocked_at ?? null, sequence: award?.sequence ?? null,
      };
    });
    const rows = await query(`SELECT ${AWARDS} FROM User_Milestone_Unlocks
      WHERE user_id = ? ${cursor ? 'AND sequence < CAST(? AS UNSIGNED)' : ''}
      ORDER BY User_Milestone_Unlocks.sequence DESC LIMIT ?`, [userId, ...(cursor ? [cursor] : []), limit + 1]);
    const history = rows.slice(0, limit);
    return {
      level: { number: 1 + Math.floor(total_xp / 100), xp, total_xp, next_level_xp: 100 - xp, level_xp_span: 100 },
      definitions, history, next_cursor: rows.length > limit ? history.at(-1).sequence : null,
    };
  });
}

module.exports = { newMilestones, getMilestones };
