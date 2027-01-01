const express = require('express');
const db = require('../config/db');
const { BlendGraph, SmartShuffleHeap } = require('../../dsa');
const { optionalAuth, requireAuth } = require('../middleware/auth');
const { recordAuditLog } = require('../services/operationalSafety');

const { newMilestones } = require('../services/milestoneService');

const router = express.Router();

const MAX_BLEND_MEMBERS = 8;

function normalizeBlendMember(row) {
  if (!row || typeof row !== 'object') return null;
  const rawId = row.user_id;
  if (typeof rawId !== 'number' && (typeof rawId !== 'string' || rawId.trim() === '')) {
    return null;
  }
  const userId = Number(rawId);
  if (!Number.isInteger(userId) || userId <= 0) return null;
  if (typeof row.username !== 'string') return null;
  const username = row.username.trim();
  if (!username) return null;
  return { user_id: userId, username };
}

function buildBlendMembers(rows, limit = MAX_BLEND_MEMBERS) {
  if (!Array.isArray(rows) || limit <= 0) return [];
  const seen = new Set();
  const members = [];
  for (const row of rows) {
    if (members.length >= limit) break;
    const member = normalizeBlendMember(row);
    if (!member || seen.has(member.user_id)) continue;
    seen.add(member.user_id);
    members.push(member);
  }
  return members;
}

async function resolvePlaylistAccess(playlist, userId) {
  if (userId && Number(playlist.owner_id) === Number(userId)) {
    return { canAccess: true, userPermission: 'Owner' };
  }
  if (userId) {
    const collab = await db.query(
      `SELECT permission_level FROM Playlist_Collaborators
       WHERE playlist_id = ? AND user_id = ? LIMIT 1`,
      [playlist.playlist_id, userId]
    );
    if (collab.length > 0) {
      return {
        canAccess: true,
        userPermission: collab[0].permission_level === 'Editor' ? 'Editor' : 'Viewer',
      };
    }
  }
  return { canAccess: Boolean(playlist.is_public), userPermission: 'Viewer' };
}

async function canAccessPlaylist(playlist, userId) {
  const { canAccess } = await resolvePlaylistAccess(playlist, userId);
  return canAccess;
}

router.get('/users', async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT user_id, username, role, avatar_url
       FROM Users
       WHERE account_status = 'Active'
       ORDER BY user_id ASC`
    );
    return res.json({ users: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/', optionalAuth, async (req, res, next) => {
  try {
    const userId = req.user?.user_id || 0;
    const rows = await db.query(
      `SELECT DISTINCT p.playlist_id, p.owner_id, u.username AS owner_username,
              CASE WHEN p.owner_id = ? THEN 'Owner'
                   WHEN pc.permission_level = 'Editor' THEN 'Editor'
                   ELSE 'Viewer' END AS user_permission,
              p.title, p.description, p.playlist_type, p.is_public,
              p.track_count, p.total_duration_seconds, p.last_exported_at,
              (
                SELECT COALESCE(al.cover_art_url, mt.artwork_url)
                FROM Playlist_Tracks pt
                INNER JOIN Master_Tracks mt ON mt.master_track_id = pt.master_track_id
                LEFT JOIN Albums al ON al.album_id = mt.album_id
                WHERE pt.playlist_id = p.playlist_id
                  AND COALESCE(al.cover_art_url, mt.artwork_url) IS NOT NULL
                ORDER BY pt.order_index ASC
                LIMIT 1
              ) AS cover_art_url
       FROM Playlists p
       INNER JOIN Users u ON u.user_id = p.owner_id
       LEFT JOIN Playlist_Collaborators pc ON pc.playlist_id = p.playlist_id AND pc.user_id = ?
       WHERE p.is_public = TRUE OR p.owner_id = ? OR pc.user_id IS NOT NULL
       ORDER BY p.playlist_id ASC`,
      [userId, userId, userId]
    );

    const blendIds = [];
    const seenBlendIds = new Set();
    for (const row of rows) {
      if (row?.playlist_type !== 'Blend') continue;
      const playlistId = Number(row.playlist_id);
      if (!Number.isInteger(playlistId) || playlistId <= 0 || seenBlendIds.has(playlistId)) continue;
      seenBlendIds.add(playlistId);
      blendIds.push(playlistId);
    }

    if (blendIds.length === 0) {
      return res.json({ playlists: rows });
    }

    const placeholders = blendIds.map(() => '?').join(', ');
    const collabRows = await db.query(
      `SELECT pc.playlist_id, u.user_id, u.username
       FROM Playlist_Collaborators pc
       INNER JOIN Users u ON u.user_id = pc.user_id
       WHERE pc.playlist_id IN (${placeholders})
       ORDER BY pc.playlist_id ASC, pc.joined_at ASC, u.user_id ASC`,
      blendIds
    );

    const collaboratorsByPlaylist = new Map();
    if (Array.isArray(collabRows)) {
      for (const collab of collabRows) {
        const playlistId = Number(collab?.playlist_id);
        if (!Number.isInteger(playlistId) || playlistId <= 0) continue;
        if (!collaboratorsByPlaylist.has(playlistId)) {
          collaboratorsByPlaylist.set(playlistId, []);
        }
        collaboratorsByPlaylist.get(playlistId).push(collab);
      }
    }

    const playlists = rows.map((row) => {
      if (row?.playlist_type !== 'Blend') return row;
      const playlistId = Number(row.playlist_id);
      const collabs = collaboratorsByPlaylist.get(playlistId) || [];
      const blendMembers = buildBlendMembers(
        [{ user_id: row.owner_id, username: row.owner_username }, ...collabs],
        MAX_BLEND_MEMBERS
      );
      return {
        ...row,
        blend_members: blendMembers,
      };
    });

    return res.json({ playlists });
  } catch (err) {
    next(err);
  }
});

router.post('/', requireAuth, async (req, res, next) => {
  try {
    const rawTitle = req.body?.title;
    if (typeof rawTitle !== 'string') {
      return res.status(400).json({ error: 'Playlist title is required' });
    }
    const cleanTitle = rawTitle.trim();
    if (!cleanTitle || cleanTitle.length > 150) {
      return res.status(400).json({ error: 'Playlist title must be between 1 and 150 characters' });
    }

    const rawDescription = req.body?.description;
    let cleanDescription = null;
    if (rawDescription !== undefined && rawDescription !== null) {
      if (typeof rawDescription !== 'string') {
        return res.status(400).json({ error: 'Playlist description must be a string' });
      }
      const trimmedDescription = rawDescription.trim();
      if (trimmedDescription.length > 2000) {
        return res.status(400).json({ error: 'Playlist description must be 2000 characters or fewer' });
      }
      cleanDescription = trimmedDescription || null;
    }

    const rawIsPublic = req.body?.is_public;
    if (rawIsPublic !== undefined && typeof rawIsPublic !== 'boolean') {
      return res.status(400).json({ error: 'is_public must be a boolean' });
    }
    const isPublic = rawIsPublic === undefined ? true : rawIsPublic;

    const ownerRows = await db.query(
      `SELECT username FROM Users WHERE user_id = ? LIMIT 1`,
      [req.user.user_id]
    );
    const ownerUsername = ownerRows[0]?.username || req.user.username || '';

    const result = await db.query(
      `INSERT INTO Playlists (owner_id, title, description, playlist_type, is_public)
       VALUES (?, ?, ?, 'Standard', ?)`,
      [req.user.user_id, cleanTitle, cleanDescription, isPublic]
    );

    await recordAuditLog({
      userId: req.user.user_id,
      action: 'create_playlist',
      resourceType: 'Playlists',
      resourceId: result.insertId,
      outcome: 'Success',
    });

    return res.status(201).json({
      playlist: {
        playlist_id: result.insertId,
        owner_id: req.user.user_id,
        owner_username: ownerUsername,
        user_permission: 'Owner',
        title: cleanTitle,
        description: cleanDescription,
        playlist_type: 'Standard',
        is_public: isPublic,
        track_count: 0,
        total_duration_seconds: 0,
        last_exported_at: null,
        cover_art_url: null,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', optionalAuth, async (req, res, next) => {
  try {
    const playlistId = Number(req.params.id);
    if (!Number.isInteger(playlistId) || playlistId <= 0) {
      return res.status(400).json({ error: 'Invalid playlist id' });
    }

    const playlists = await db.query(
      `SELECT playlist_id, owner_id, title, description, playlist_type,
              is_public, track_count, total_duration_seconds, last_exported_at
       FROM Playlists
       WHERE playlist_id = ?
       LIMIT 1`,
      [playlistId]
    );
    if (!playlists.length) {
      return res.status(404).json({ error: 'Playlist not found' });
    }

    const { canAccess, userPermission } = await resolvePlaylistAccess(playlists[0], req.user?.user_id);
    if (!canAccess) {
      await recordAuditLog({
        userId: req.user?.user_id || null,
        action: 'read_private_playlist',
        resourceType: 'Playlists',
        resourceId: playlistId,
        outcome: 'Denied',
      });
      return res.status(403).json({ error: 'Forbidden: private playlist' });
    }

    let blendMembers = null;
    if (playlists[0].playlist_type === 'Blend') {
      const memberRows = await db.query(
        `SELECT member.user_id, member.username
         FROM (
           SELECT u.user_id, u.username, 0 AS is_collab, NULL AS joined_at
           FROM Users u
           WHERE u.user_id = ?
           UNION ALL
           SELECT u.user_id, u.username, 1 AS is_collab, pc.joined_at
           FROM Playlist_Collaborators pc
           INNER JOIN Users u ON u.user_id = pc.user_id
           WHERE pc.playlist_id = ?
         ) AS member
         ORDER BY member.is_collab ASC, member.joined_at ASC, member.user_id ASC
         LIMIT 16`,
        [playlists[0].owner_id, playlistId]
      );
      blendMembers = buildBlendMembers(memberRows, MAX_BLEND_MEMBERS);
    }

    const tracks = await db.query(
      `SELECT pt.order_index, mt.master_track_id, mt.title, mt.duration_seconds,
              g.genre_name, al.title AS album_title,
              COALESCE(MAX(al.cover_art_url), MAX(mt.artwork_url)) AS cover_art_url,
              COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.image_url END), MAX(a.image_url)) AS artist_image_url,
              COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.name END), MAX(a.name)) AS primary_artist_name,
              GROUP_CONCAT(DISTINCT a.name ORDER BY a.name SEPARATOR ', ') AS artists
       FROM Playlist_Tracks pt
       INNER JOIN Master_Tracks mt ON mt.master_track_id = pt.master_track_id
       INNER JOIN Genres g ON g.genre_id = mt.genre_id
       LEFT JOIN Albums al ON al.album_id = mt.album_id
       LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
       LEFT JOIN Artists a ON a.artist_id = ta.artist_id
       WHERE pt.playlist_id = ?
       GROUP BY pt.order_index, mt.master_track_id, mt.title, mt.duration_seconds, g.genre_name, al.title
       ORDER BY pt.order_index ASC`,
      [playlistId]
    );

    const coverArtUrl =
      tracks.find((track) => track.cover_art_url)?.cover_art_url ||
      tracks.find((track) => track.artist_image_url)?.artist_image_url ||
      null;

    return res.json({
      ...playlists[0],
      user_permission: userPermission,
      cover_art_url: coverArtUrl,
      ...(playlists[0].playlist_type === 'Blend' ? { blend_members: blendMembers } : {}),
      tracks,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/tracks', requireAuth, async (req, res, next) => {
  let connection;
  try {
    const playlistId = Number(req.params.id);
    const masterTrackId = Number(req.body?.master_track_id);
    if (!Number.isInteger(playlistId) || playlistId <= 0 || !Number.isInteger(masterTrackId) || masterTrackId <= 0) {
      return res.status(400).json({ error: 'Valid playlist and master track IDs are required' });
    }

    connection = await db.getPool().getConnection();
    await connection.beginTransaction();

    const [playlists] = await connection.execute(
      `SELECT playlist_id, owner_id FROM Playlists WHERE playlist_id = ? FOR UPDATE`,
      [playlistId]
    );
    const playlist = playlists[0];
    if (!playlist) {
      await connection.rollback();
      return res.status(404).json({ error: 'Playlist not found' });
    }

    let canEdit = playlist.owner_id === req.user.user_id;
    if (!canEdit) {
      const [collaborators] = await connection.execute(
        `SELECT 1 FROM Playlist_Collaborators
         WHERE playlist_id = ? AND user_id = ? AND permission_level = 'Editor' LIMIT 1`,
        [playlistId, req.user.user_id]
      );
      canEdit = collaborators.length > 0;
    }
    if (!canEdit) {
      await connection.rollback();
      await recordAuditLog({
        userId: req.user.user_id,
        action: 'add_track_to_playlist',
        resourceType: 'Playlists',
        resourceId: playlistId,
        outcome: 'Denied',
      });
      return res.status(403).json({ error: 'You do not have permission to edit this playlist' });
    }

    const [tracks] = await connection.execute(
      `SELECT master_track_id FROM Master_Tracks WHERE master_track_id = ? AND status = 'Active' LIMIT 1`,
      [masterTrackId]
    );
    if (!tracks.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'Track not found' });
    }

    const [existing] = await connection.execute(
      `SELECT 1 FROM Playlist_Tracks WHERE playlist_id = ? AND master_track_id = ? LIMIT 1`,
      [playlistId, masterTrackId]
    );
    if (existing.length) {
      await connection.commit();
      connection.release();
      connection = null;
      return res.json({
        playlist_id: playlistId, master_track_id: masterTrackId, already_added: true,
        new_milestones: await newMilestones(req.user.user_id),
      });
    }

    const [orderRows] = await connection.execute(
      `SELECT COALESCE(MAX(order_index), 0) AS max_order FROM Playlist_Tracks WHERE playlist_id = ?`,
      [playlistId]
    );
    const orderIndex = Number(orderRows[0]?.max_order || 0) + 1;
    await connection.execute(
      `INSERT INTO Playlist_Tracks (playlist_id, master_track_id, added_by_user_id, order_index)
       VALUES (?, ?, ?, ?)`,
      [playlistId, masterTrackId, req.user.user_id, orderIndex]
    );
    await connection.commit();

    await recordAuditLog({
      userId: req.user.user_id,
      action: 'add_track_to_playlist',
      resourceType: 'Playlists',
      resourceId: playlistId,
      outcome: 'Success',
    });
    connection.release();
    connection = null;
    return res.status(201).json({
      playlist_id: playlistId, master_track_id: masterTrackId, already_added: false,
      new_milestones: await newMilestones(req.user.user_id),
    });
  } catch (err) {
    if (connection) await connection.rollback().catch(() => {});
    next(err);
  } finally {
    if (connection) connection.release();
  }
});

router.post('/:id/tracks/batch', requireAuth, async (req, res, next) => {
  let connection;
  try {
    const playlistId = Number(req.params.id);
    const rawIds = req.body?.master_track_ids;
    if (!Number.isInteger(playlistId) || playlistId <= 0 || !Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > 100) {
      return res.status(400).json({ error: 'Provide a valid playlist ID and 1–100 master_track_ids' });
    }
    const ids = [...new Set(rawIds.map(Number))];
    if (ids.some((id) => !Number.isInteger(id) || id <= 0)) {
      return res.status(400).json({ error: 'Every master_track_id must be a positive integer' });
    }

    connection = await db.getPool().getConnection();
    await connection.beginTransaction();
    const [playlists] = await connection.execute(
      `SELECT playlist_id, owner_id FROM Playlists WHERE playlist_id = ? FOR UPDATE`,
      [playlistId]
    );
    const playlist = playlists[0];
    if (!playlist) {
      await connection.rollback();
      return res.status(404).json({ error: 'Playlist not found' });
    }
    let canEdit = playlist.owner_id === req.user.user_id;
    if (!canEdit) {
      const [collaborators] = await connection.execute(
        `SELECT 1 FROM Playlist_Collaborators
         WHERE playlist_id = ? AND user_id = ? AND permission_level = 'Editor' LIMIT 1`,
        [playlistId, req.user.user_id]
      );
      canEdit = collaborators.length > 0;
    }
    if (!canEdit) {
      await connection.rollback();
      return res.status(403).json({ error: 'You do not have permission to edit this playlist' });
    }

    const placeholders = ids.map(() => '?').join(', ');
    const [validTracks] = await connection.execute(
      `SELECT master_track_id FROM Master_Tracks
       WHERE status = 'Active' AND master_track_id IN (${placeholders})`,
      ids
    );
    if (validTracks.length !== ids.length) {
      await connection.rollback();
      return res.status(404).json({ error: 'One or more tracks were not found' });
    }
    const [existingRows] = await connection.execute(
      `SELECT master_track_id FROM Playlist_Tracks
       WHERE playlist_id = ? AND master_track_id IN (${placeholders})`,
      [playlistId, ...ids]
    );
    const existing = new Set(existingRows.map((row) => Number(row.master_track_id)));
    const additions = ids.filter((id) => !existing.has(id));
    const [orderRows] = await connection.execute(
      `SELECT COALESCE(MAX(order_index), 0) AS max_order FROM Playlist_Tracks WHERE playlist_id = ?`,
      [playlistId]
    );
    let order = Number(orderRows[0]?.max_order || 0);
    for (const id of additions) {
      order += 1;
      await connection.execute(
        `INSERT INTO Playlist_Tracks (playlist_id, master_track_id, added_by_user_id, order_index)
         VALUES (?, ?, ?, ?)`,
        [playlistId, id, req.user.user_id, order]
      );
    }
    await connection.commit();
    connection.release();
    connection = null;
    return res.status(201).json({
      playlist_id: playlistId,
      added_count: additions.length,
      duplicate_count: ids.length - additions.length,
      master_track_ids: ids,
      new_milestones: await newMilestones(req.user.user_id),
    });
  } catch (err) {
    if (connection) await connection.rollback().catch(() => {});
    next(err);
  } finally {
    if (connection) connection.release();
  }
});

router.delete('/:id/tracks/:trackId', requireAuth, async (req, res, next) => {
  let connection;
  try {
    const playlistId = Number(req.params.id);
    const masterTrackId = Number(req.params.trackId);
    if (!Number.isInteger(playlistId) || playlistId <= 0 || !Number.isInteger(masterTrackId) || masterTrackId <= 0) {
      return res.status(400).json({ error: 'Valid playlist and master track IDs are required' });
    }

    connection = await db.getPool().getConnection();
    await connection.beginTransaction();

    const [playlists] = await connection.execute(
      `SELECT playlist_id, owner_id, track_count, total_duration_seconds
       FROM Playlists
       WHERE playlist_id = ?
       FOR UPDATE`,
      [playlistId]
    );
    const playlist = playlists[0];
    if (!playlist) {
      await connection.rollback();
      return res.status(404).json({ error: 'Playlist not found' });
    }

    let canEdit = Number(playlist.owner_id) === Number(req.user.user_id);
    if (!canEdit) {
      const [collaborators] = await connection.execute(
        `SELECT 1 FROM Playlist_Collaborators
         WHERE playlist_id = ? AND user_id = ? AND permission_level = 'Editor' LIMIT 1`,
        [playlistId, req.user.user_id]
      );
      canEdit = collaborators.length > 0;
    }
    if (!canEdit) {
      await connection.rollback();
      await recordAuditLog({
        userId: req.user.user_id,
        action: 'remove_track_from_playlist',
        resourceType: 'Playlists',
        resourceId: playlistId,
        outcome: 'Denied',
      });
      return res.status(403).json({ error: 'You do not have permission to edit this playlist' });
    }

    // Preserve order_index gaps; DB AFTER DELETE trigger updates track_count and total_duration_seconds.
    const [deleteResult] = await connection.execute(
      `DELETE FROM Playlist_Tracks WHERE playlist_id = ? AND master_track_id = ?`,
      [playlistId, masterTrackId]
    );
    const removed = Number(deleteResult?.affectedRows || 0) > 0;

    const [updatedRows] = await connection.execute(
      `SELECT track_count, total_duration_seconds FROM Playlists WHERE playlist_id = ? LIMIT 1`,
      [playlistId]
    );
    const updated = updatedRows[0] || playlist;

    await connection.commit();

    if (removed) {
      await recordAuditLog({
        userId: req.user.user_id,
        action: 'remove_track_from_playlist',
        resourceType: 'Playlists',
        resourceId: playlistId,
        outcome: 'Success',
      });
    }

    return res.json({
      playlist_id: playlistId,
      master_track_id: masterTrackId,
      removed,
      track_count: Number(updated?.track_count ?? 0),
      total_duration_seconds: Number(updated?.total_duration_seconds ?? 0),
    });
  } catch (err) {
    if (connection) await connection.rollback().catch(() => {});
    next(err);
  } finally {
    if (connection) connection.release();
  }
});

router.get('/:id/shuffle', optionalAuth, async (req, res, next) => {
  try {
    const playlistId = Number(req.params.id);
    if (!Number.isInteger(playlistId) || playlistId <= 0) {
      return res.status(400).json({ error: 'Invalid playlist id' });
    }

    const playlists = await db.query(
      `SELECT playlist_id, owner_id, is_public FROM Playlists WHERE playlist_id = ? LIMIT 1`,
      [playlistId]
    );
    if (playlists.length && !(await canAccessPlaylist(playlists[0], req.user?.user_id))) {
      return res.status(403).json({ error: 'Forbidden: private playlist' });
    }

    // Personalize only with the authenticated listener's own history. A query
    // parameter here would let callers request another user's taste profile.
    const userId = req.user?.user_id || null;
    const rows = await db.query(
      `SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.total_plays,
              COALESCE(SUM(CASE WHEN lh.user_id = ? THEN 1 ELSE 0 END), 0) AS user_plays,
              COALESCE(TIMESTAMPDIFF(HOUR, MAX(CASE WHEN lh.user_id = ? THEN lh.played_at ELSE NULL END), NOW()), 48) AS recency_hours
       FROM Playlist_Tracks pt
       INNER JOIN Master_Tracks mt ON mt.master_track_id = pt.master_track_id
       LEFT JOIN Listening_History lh ON lh.master_track_id = mt.master_track_id
       WHERE pt.playlist_id = ? AND mt.status = 'Active'
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.total_plays`,
      [userId || 0, userId || 0, playlistId]
    );

    const heap = new SmartShuffleHeap();
    for (const row of rows) {
      const affinity = Math.min((Number(row.user_plays) + 1) / 5, 1);
      const preferenceWeight = SmartShuffleHeap.computeWeight({
        skipRate: 0,
        recencyHours: Number(row.recency_hours) || 24,
        affinity,
      });
      // Keep listening-taste bias, but add fresh per-request entropy so equal
      // or near-equal tracks do not fall back to their original playlist order.
      const shuffleWeight = preferenceWeight * 0.4 + Math.random() * 6;
      heap.push(
        {
          master_track_id: row.master_track_id,
          title: row.title,
          duration_seconds: row.duration_seconds,
        },
        shuffleWeight
      );
    }

    const ordered = [];
    while (heap.size > 0) {
      const nextItem = heap.pop();
      ordered.push({ ...nextItem.item, shuffle_weight: nextItem.weight });
    }

    return res.json({ playlist_id: playlistId, tracks: ordered });
  } catch (err) {
    next(err);
  }
});

router.post('/blend', requireAuth, async (req, res, next) => {
  let connection;
  try {
    const { userIds, title, limit = 15 } = req.body || {};
    if (!Array.isArray(userIds) || userIds.length !== 2) {
      return res.status(400).json({ error: 'userIds must be an array of 2 user IDs' });
    }
    const userA = Number(userIds[0]);
    const userB = Number(userIds[1]);
    if (!Number.isInteger(userA) || !Number.isInteger(userB) || userA <= 0 || userB <= 0 || userA === userB) {
      return res.status(400).json({ error: 'Two distinct valid userIds are required' });
    }
    if (req.user.user_id !== userA && req.user.user_id !== userB) {
      return res.status(403).json({ error: 'Forbidden: authenticated user must be part of the Blend' });
    }
    const maxTracks = Math.min(Math.max(Number(limit) || 15, 1), 50);

    const users = await db.query(
      `SELECT user_id, username
       FROM Users
       WHERE user_id IN (?, ?) AND account_status = 'Active'`,
      [userA, userB]
    );
    if (users.length !== 2) {
      return res.status(404).json({ error: 'Both users must exist and be Active' });
    }

    const historyRows = await db.query(
      `SELECT user_id, master_track_id AS trackId, 2 AS weight
       FROM Listening_History
       WHERE user_id IN (?, ?)
       UNION ALL
       SELECT user_id, master_track_id AS trackId, 3 AS weight
       FROM User_Saved_Tracks
       WHERE user_id IN (?, ?)`,
      [userA, userB, userA, userB]
    );

    const trackGenreRows = await db.query(
      `SELECT mt.master_track_id AS trackId, mt.genre_id AS genreId
       FROM Master_Tracks mt
       WHERE mt.status = 'Active'
         AND EXISTS (
           SELECT 1 FROM Platform_Sources ps
           WHERE ps.master_track_id = mt.master_track_id AND ps.is_available = TRUE
         )`
    );

    const activeTrackIds = new Set(trackGenreRows.map((r) => r.trackId));
    const graph = new BlendGraph();
    graph.build({
      userTracks: historyRows
        .filter((r) => activeTrackIds.has(r.trackId))
        .map((r) => ({ userId: r.user_id, trackId: r.trackId, weight: Number(r.weight) })),
      trackGenres: trackGenreRows,
    });

    const blended = graph.findBlend(userA, userB, maxTracks);
    if (blended.length === 0) {
      return res.status(422).json({ error: 'Insufficient listening data to generate a Blend' });
    }

    const userMap = new Map(users.map((u) => [u.user_id, u.username]));
    const blendTitle =
      typeof title === 'string' && title.trim()
        ? title.trim().slice(0, 150)
        : `${userMap.get(userA)} x ${userMap.get(userB)} Blend`;

    connection = await db.getPool().getConnection();
    await connection.beginTransaction();

    const [plResult] = await connection.execute(
      `INSERT INTO Playlists (owner_id, title, description, playlist_type, is_public)
       VALUES (?, ?, ?, 'Blend', FALSE)`,
      [userA, blendTitle, `Algorithmic Blend between ${userMap.get(userA)} and ${userMap.get(userB)}`]
    );
    const playlistId = plResult.insertId;

    await connection.execute(
      `INSERT INTO Playlist_Collaborators (playlist_id, user_id, permission_level)
       VALUES (?, ?, 'Editor')`,
      [playlistId, userB]
    );

    for (let i = 0; i < blended.length; i++) {
      await connection.execute(
        `INSERT INTO Playlist_Tracks (playlist_id, master_track_id, added_by_user_id, order_index)
         VALUES (?, ?, ?, ?)`,
        [playlistId, blended[i].trackId, userA, i + 1]
      );
    }

    await connection.commit();

    const [trackDetails] = await connection.execute(
      `SELECT pt.order_index, mt.master_track_id, mt.title, mt.duration_seconds
       FROM Playlist_Tracks pt
       INNER JOIN Master_Tracks mt ON mt.master_track_id = pt.master_track_id
       WHERE pt.playlist_id = ?
       ORDER BY pt.order_index ASC`,
      [playlistId]
    );

    const blendMembers = buildBlendMembers(
      [
        { user_id: userA, username: userMap.get(userA) },
        { user_id: userB, username: userMap.get(userB) },
      ],
      MAX_BLEND_MEMBERS
    );

    connection.release();
    connection = null;
    return res.status(201).json({
      playlist_id: playlistId,
      title: blendTitle,
      playlist_type: 'Blend',
      blend_members: blendMembers,
      tracks: trackDetails,
      new_milestones: await newMilestones(req.user.user_id),
    });
  } catch (err) {
    if (connection) {
      await connection.rollback().catch(() => {});
    }
    next(err);
  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;
