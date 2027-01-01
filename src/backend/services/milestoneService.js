const db = require('../config/db');
const { ISO_FORMAT, genuineTrack, transaction, missingHistoryTable } = require('./listeningHistoryService');

const STUDIO_TITLES = [
  { minLevel: 1, title: 'Signal Listener' },
  { minLevel: 2, title: 'Tape Op' },
  { minLevel: 4, title: 'Patchbay Engineer' },
  { minLevel: 6, title: 'Broadcast Selector' },
  { minLevel: 8, title: 'Console Director' },
  { minLevel: 11, title: 'Mastering Archivist' },
  { minLevel: 14, title: 'Chief Signal Architect' },
];

function getStudioTitleInfo(levelNumber) {
  const level = Math.max(1, Number(levelNumber) || 1);
  let current = STUDIO_TITLES[0];
  let next = null;
  for (const tier of STUDIO_TITLES) {
    if (tier.minLevel <= level) {
      current = tier;
    } else if (!next) {
      next = tier;
    }
  }
  return {
    studio_title: current.title,
    next_studio_title: next ? next.title : null,
    next_studio_title_level: next ? next.minLevel : null,
  };
}

const DEFINITIONS = [
  // Phase 21 core library & platform milestones (8)
  [
    'first_steps', 'first_steps', 'First steps',
    'Save your first genuine track to your OmniStream library.',
    'Save any non-demo track to your library.',
    1, 25, 'Signal Tuner badge',
  ],
  [
    'artist_discovery', 'artist_discovery', 'Artist discovery',
    'Save tracks by five distinct catalog artists.',
    'Build variety across five unique artists in your saved library.',
    5, 50, 'Roster Compass frame',
  ],
  [
    'genre_exploration', 'genre_exploration', 'Genre exploration',
    'Save tracks across three classified genres.',
    'Save tracks spanning three distinct classified genres.',
    3, 50, 'Frequency Spectrum emblem',
  ],
  [
    'playlist_craft', 'playlist_craft', 'Playlist craft',
    'Add three distinct genuine tracks to one standard playlist you own.',
    'Curate a standard playlist with at least three unique tracks.',
    3, 75, 'Studio Selector crest',
  ],
  [
    'across_the_dial', 'across_the_dial', 'Across the dial',
    'Save a track available from two verified external providers.',
    'Save a cross-platform track verified on two external services.',
    1, 50, 'Crossfade Relay badge',
  ],
  [
    'library_in_transit', 'library_in_transit', 'Library in transit',
    'Complete a provider playlist import with at least one imported or matched track.',
    'Import a playlist from a connected music provider.',
    1, 50, 'Transit Beacon mark',
  ],
  [
    'shared_signal', 'shared_signal', 'Shared signal',
    'Add a genuine track as an editor to a shared playlist or to an owned playlist with an active collaborator.',
    'Collaborate on a playlist with another active listener.',
    1, 50, 'Shared Signal harmonic',
  ],
  [
    'local_signal', 'local_signal', 'Local signal',
    'Complete a local upload with confirmed rights.',
    'Upload a personal audio file with confirmed rights.',
    1, 50, 'Direct Line seal',
  ],

  // Phase 22 verified listening duration milestones (4)
  [
    'listening_time_30m', 'listening_time', 'Warmup Tape',
    'Accumulate 30 verified minutes of active in-app playback.',
    'Listen actively for 30 verified minutes inside OmniStream.',
    30, 50, 'Warmup Tape mark',
  ],
  [
    'listening_time_60m', 'listening_time', 'Session Reel',
    'Accumulate 60 verified minutes of active in-app playback.',
    'Reach one full hour of verified playback time.',
    60, 75, 'Session Reel badge',
  ],
  [
    'listening_time_300m', 'listening_time', 'Long-Play Spool',
    'Accumulate 300 verified minutes of active in-app playback.',
    'Log five hours of verified active listening.',
    300, 125, 'Long-Play Spool emblem',
  ],
  [
    'listening_time_1440m', 'listening_time', '24-Hour Broadcast',
    'Accumulate 1,440 verified minutes of active in-app playback.',
    'Complete a full 24 hours of verified active listening.',
    1440, 250, '24-Hour Broadcast crest',
  ],

  // Phase 22 play behavior & context milestones (11)
  [
    'after_hours_signal', 'late_night', 'After-hours signal',
    'Complete three verified listens during late-night hours (22:00–03:59 local time).',
    'Tune in for three qualified late-night sessions.',
    3, 50, 'Night Desk indicator',
  ],
  [
    'steady_frequency', 'listening_days', 'Steady frequency',
    'Log verified listens across five distinct calendar days.',
    'Listen on five separate days in your local timezone.',
    5, 75, 'Carrier Lock badge',
  ],
  [
    'weekly_signal', 'rolling_week_days', 'Weekly signal',
    'Log verified listens on four distinct days within a rolling 7-day window.',
    'Stay tuned across four different days in the past week.',
    4, 75, 'Seven-Day Pulse mark',
  ],
  [
    'weekly_spectrum', 'rolling_week_genres', 'Weekly spectrum',
    'Complete verified listens across three classified genres within a rolling 7-day window.',
    'Explore three classified genres over a 7-day span.',
    3, 75, 'Spectrum Analyzer crest',
  ],
  [
    'heavy_rotation', 'repeated_tracks', 'Heavy rotation',
    'Complete three verified listens of the same track.',
    'Spin a favorite track three qualified times.',
    3, 50, 'Turntable Groove badge',
  ],
  [
    'multi_band_listener', 'distinct_providers', 'Multi-band listener',
    'Complete verified listens across two distinct playback providers.',
    'Play qualified tracks from at least two different sources.',
    2, 75, 'Dual Receiver seal',
  ],
  [
    'full_play_devotee', 'full_completion', 'Full-play devotee',
    'Listen to at least 90% of three tracks with verified durations.',
    'Play three tracks all the way through to 90% completion.',
    3, 75, 'End-to-End Tape emblem',
  ],
  [
    'manual_dial_switch', 'manual_source_switch', 'Manual dial switch',
    'Manually switch playback to another provider and continue listening.',
    'Use the source switcher during playback and keep listening.',
    1, 50, 'Manual Patch badge',
  ],
  [
    'signal_rescue', 'fallback_rescue', 'Signal rescue',
    'Continue a qualified listen after automatic playback fallback rescues a track.',
    'Let automatic source failover recover playback and keep listening.',
    1, 50, 'Failover Relay seal',
  ],
  [
    'curated_discovery', 'recommendation_play', 'Curated discovery',
    'Complete a qualified listen started from a personalized recommendation.',
    'Play a track directly from your recommendation shelves.',
    1, 50, 'Curator Signal mark',
  ],
  [
    'chart_watcher', 'chart_play', 'Chart watcher',
    'Complete a qualified listen started from a music chart.',
    'Play a track directly from the Charts view.',
    1, 50, 'Broadcast Chart crest',
  ],

  // Phase 22 content & export milestones (3)
  [
    'liner_notes_reader', 'credits_viewed', 'Liner notes reader',
    'Inspect verified credits for three distinct tracks.',
    'Open track credits on three different songs.',
    3, 50, 'Sleeve Notes badge',
  ],
  [
    'lyric_follower', 'lyrics_viewed', 'Lyric follower',
    'View verified lyrics for three distinct tracks.',
    'Open available lyrics on three different songs.',
    3, 50, 'Lyric Sheet seal',
  ],
  [
    'outbound_broadcast', 'playlist_export', 'Outbound broadcast',
    'Successfully export an OmniStream playlist to an external provider.',
    'Export a playlist with at least one track to Spotify or YouTube.',
    1, 50, 'Outbound Patch mark',
  ],
].map(([key, family, display_name, description, hint, goal, xp, reward]) => ({
  key, family, display_name, description, hint, goal, reward, xp,
}));

const AWARDS = `milestone_key AS \`key\`, family, display_name, CAST(sequence AS CHAR) AS sequence,
  DATE_FORMAT(unlocked_at, '${ISO_FORMAT}') AS unlocked_at, goal_snapshot, progress_snapshot, reward_snapshot, xp_snapshot`;

function legacyEvidenceSql() {
  return `WITH viewer AS (SELECT CAST(? AS UNSIGNED) AS id),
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
        WHERE lu.rights_confirmed = TRUE AND ${genuineTrack('mt', 'v.id')}) AS local_signal`;
}

function fullEvidenceSql() {
  return `WITH viewer AS (SELECT CAST(? AS UNSIGNED) AS id),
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
    ), verified_activity AS (
      SELECT mpe.occurrence_id, mpe.provider, mpe.master_track_id, mpe.canonical_track_key,
             COALESCE(mpe.genre_id, mt.genre_id) AS effective_genre_id,
             mt.genre_source,
             mpe.trusted_duration_ms, mpe.credited_ms,
             mpe.first_event_at, mpe.local_date, mpe.is_late_night,
             mpe.qualified_listen, mpe.completed_90pct, mpe.manual_switch_verified, mpe.fallback_rescue_verified,
             mpe.recommendation_context_verified, mpe.chart_context_verified
      FROM viewer v
      JOIN User_Milestone_Play_Evidence mpe
        ON mpe.user_id = v.id AND mpe.credited_ms > 0
      LEFT JOIN Master_Tracks mt
        ON mt.master_track_id = mpe.master_track_id
      WHERE mpe.master_track_id IS NULL OR (mt.master_track_id IS NOT NULL AND ${genuineTrack('mt', 'v.id')})
    ), verified_plays AS (
      SELECT va.* FROM verified_activity va
      WHERE va.qualified_listen = TRUE
        AND EXISTS (SELECT 1 FROM Listening_History lh JOIN viewer v ON v.id = lh.user_id
          WHERE lh.occurrence_id = va.occurrence_id)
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
        WHERE lu.rights_confirmed = TRUE AND ${genuineTrack('mt', 'v.id')}) AS local_signal,
      FLOOR(COALESCE((SELECT SUM(credited_ms) FROM verified_activity), 0) / 60000) AS listening_time_30m,
      FLOOR(COALESCE((SELECT SUM(credited_ms) FROM verified_activity), 0) / 60000) AS listening_time_60m,
      FLOOR(COALESCE((SELECT SUM(credited_ms) FROM verified_activity), 0) / 60000) AS listening_time_300m,
      FLOOR(COALESCE((SELECT SUM(credited_ms) FROM verified_activity), 0) / 60000) AS listening_time_1440m,
      (SELECT COUNT(*) FROM verified_plays vp WHERE vp.is_late_night = TRUE) AS after_hours_signal,
      (SELECT COUNT(DISTINCT vp.local_date) FROM verified_plays vp) AS steady_frequency,
      (SELECT COUNT(DISTINCT CASE WHEN vp.first_event_at >= TIMESTAMPADD(DAY, -7, UTC_TIMESTAMP(6)) THEN vp.local_date END)
        FROM verified_plays vp) AS weekly_signal,
      (SELECT COUNT(DISTINCT vp.effective_genre_id)
        FROM verified_plays vp
        JOIN Genres g ON g.genre_id = vp.effective_genre_id
        WHERE vp.first_event_at >= TIMESTAMPADD(DAY, -7, UTC_TIMESTAMP(6))
          AND COALESCE(vp.genre_source, 'catalog') <> 'unknown'
          AND LOWER(g.genre_name) NOT IN ('unknown', 'unclassified')) AS weekly_spectrum,
      COALESCE((SELECT MAX(track_plays) FROM (
        SELECT COUNT(*) AS track_plays FROM verified_plays vp GROUP BY vp.canonical_track_key
      ) repeated), 0) AS heavy_rotation,
      (SELECT COUNT(DISTINCT vp.provider) FROM verified_plays vp) AS multi_band_listener,
      (SELECT COUNT(*) FROM verified_plays vp WHERE vp.completed_90pct = TRUE AND vp.trusted_duration_ms > 0) AS full_play_devotee,
      EXISTS (SELECT 1 FROM verified_plays vp WHERE vp.manual_switch_verified = TRUE) AS manual_dial_switch,
      EXISTS (SELECT 1 FROM verified_plays vp WHERE vp.fallback_rescue_verified = TRUE) AS signal_rescue,
      EXISTS (SELECT 1 FROM verified_plays vp WHERE vp.recommendation_context_verified = TRUE) AS curated_discovery,
      EXISTS (SELECT 1 FROM verified_plays vp WHERE vp.chart_context_verified = TRUE) AS chart_watcher,
      (SELECT COUNT(DISTINCT mcv.normalized_track_key) FROM viewer v
        JOIN User_Milestone_Content_Views mcv ON mcv.user_id = v.id
        WHERE mcv.content_kind = 'credits') AS liner_notes_reader,
      (SELECT COUNT(DISTINCT mcv.normalized_track_key) FROM viewer v
        JOIN User_Milestone_Content_Views mcv ON mcv.user_id = v.id
        WHERE mcv.content_kind = 'lyrics') AS lyric_follower,
      EXISTS (SELECT 1 FROM viewer v JOIN Sync_Logs sl ON sl.user_id = v.id
        WHERE sl.sync_direction = 'Export' AND sl.status = 'Success' AND sl.tracks_processed > 0) AS outbound_broadcast`;
}

async function evidence(query, userId) {
  try {
    return await query(fullEvidenceSql(), [userId]);
  } catch (err) {
    if (missingHistoryTable(err)) {
      return query(legacyEvidenceSql(), [userId]);
    }
    throw err;
  }
}

async function evaluate(query, userId) {
  await query('INSERT IGNORE INTO User_Milestone_State (user_id, next_sequence) VALUES (?, 1)', [userId]);
  const [state] = await query(`SELECT CAST(next_sequence AS CHAR) AS next_sequence
    FROM User_Milestone_State WHERE user_id = ? FOR UPDATE`, [userId]);
  const [progress] = await evidence(query, userId);
  if (!progress) throw new Error('Milestone evidence query returned no row');
  const unlocked = await query(`SELECT ${AWARDS} FROM User_Milestone_Unlocks WHERE user_id = ?`, [userId]);
  const existing = new Set(unlocked.map(award => award.key));
  const pending = DEFINITIONS.filter(item => !existing.has(item.key) && Number(progress[item.key] ?? 0) >= item.goal);
  if (!pending.length) return { progress, unlocked, awards: [] };

  const firstSequence = state.next_sequence;
  let sequence = BigInt(firstSequence);
  const values = [];
  for (const milestone of pending) {
    values.push(userId, milestone.key, String(sequence++), milestone.family, milestone.display_name, milestone.goal,
      Number(progress[milestone.key] ?? 0), milestone.reward, milestone.xp);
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
    return awards.map(award => {
      const def = DEFINITIONS.find(item => item.key === award.key);
      return {
        ...award,
        description: def?.description ?? '',
        ...(def?.hint ? { hint: def.hint } : {}),
      };
    });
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
    const number = 1 + Math.floor(total_xp / 100);
    const xp = total_xp % 100;
    const level_xp_span = 100;
    const { studio_title, next_studio_title, next_studio_title_level } = getStudioTitleInfo(number);

    const definitions = DEFINITIONS.map(item => {
      const award = byKey.get(item.key);
      const rawValue = Number(progress[item.key] ?? 0);
      return {
        ...item,
        progress: Math.min(item.goal, Number.isFinite(rawValue) ? rawValue : 0),
        unlocked: Boolean(award),
        unlocked_at: award?.unlocked_at ?? null,
        sequence: award?.sequence ?? null,
      };
    });
    const rows = await query(`SELECT ${AWARDS} FROM User_Milestone_Unlocks
      WHERE user_id = ? ${cursor ? 'AND sequence < CAST(? AS UNSIGNED)' : ''}
      ORDER BY User_Milestone_Unlocks.sequence DESC LIMIT ?`, [userId, ...(cursor ? [cursor] : []), limit + 1]);
    const history = rows.slice(0, limit);
    return {
      level: {
        number,
        xp,
        total_xp,
        next_level_xp: level_xp_span - xp,
        level_xp_span,
        level_start_xp: (number - 1) * level_xp_span,
        next_level_total_xp: number * level_xp_span,
        progress_percent: Math.round((xp / level_xp_span) * 100),
        title: studio_title,
        studio_title,
        next_studio_title,
        next_studio_title_level,
      },
      summary: {
        earned_count: unlocked.length,
        total_count: DEFINITIONS.length,
        total_xp,
        studio_title,
      },
      definitions,
      history,
      next_cursor: rows.length > limit ? history.at(-1).sequence : null,
    };
  });
}

module.exports = {
  DEFINITIONS,
  STUDIO_TITLES,
  getStudioTitleInfo,
  newMilestones,
  getMilestones,
};
