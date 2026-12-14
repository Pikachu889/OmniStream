const express = require('express');
const crypto = require('crypto');
const db = require('../config/db');
const {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  requireAuth,
} = require('../middleware/auth');
const { encryptToken, decryptToken } = require('../services/tokenCrypto');
const { deleteMediaFile } = require('../services/mediaStorage');
const {
  getProviderAdapter,
  getProviderStatusSummary,
} = require('../providers');

const router = express.Router();
const pkceStore = new Map(); // nonce -> { codeVerifier, expiresAt }

function storePkceVerifier(nonce, codeVerifier, ttlMs = 600_000) {
  const now = Date.now();
  for (const [k, v] of pkceStore.entries()) {
    if (now >= v.expiresAt) pkceStore.delete(k);
  }
  pkceStore.set(nonce, { codeVerifier, expiresAt: now + ttlMs });
}

function consumePkceVerifier(nonce) {
  const entry = pkceStore.get(nonce);
  pkceStore.delete(nonce);
  if (!entry || Date.now() >= entry.expiresAt) return null;
  return entry.codeVerifier;
}

router.post('/register', async (req, res, next) => {
  try {
    const { username, email, password, role = 'Listener' } = req.body || {};
    if (!username || !email || !password || String(password).length < 6) {
      return res.status(400).json({
        error: 'username, email, and password (min 6 chars) are required',
      });
    }
    const allowedRoles = ['Listener', 'Creator'];
    const safeRole = allowedRoles.includes(role) ? role : 'Listener';
    const passwordHash = hashPassword(String(password));

    const result = await db.query(
      `INSERT INTO Users (username, email, password_hash, role)
       VALUES (?, ?, ?, ?)`,
      [String(username).trim(), String(email).trim().toLowerCase(), passwordHash, safeRole]
    );

    const userId = result.insertId;
    const token = signToken({ user_id: userId, username: String(username).trim(), role: safeRole });
    return res.status(201).json({
      user: {
        user_id: userId,
        username: String(username).trim(),
        email: String(email).trim().toLowerCase(),
        role: safeRole,
      },
      token,
    });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Username or email already exists' });
    }
    next(err);
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'email and password are required' });
    }
    const rows = await db.query(
      `SELECT user_id, username, email, password_hash, role, account_status
       FROM Users
       WHERE email = ?
       LIMIT 1`,
      [String(email).trim().toLowerCase()]
    );

    const user = rows[0];
    if (!user || !verifyPassword(String(password), user.password_hash)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    if (user.account_status !== 'Active') {
      return res.status(403).json({ error: `Account is ${user.account_status}` });
    }

    const token = signToken({
      user_id: user.user_id,
      username: user.username,
      role: user.role,
    });

    return res.json({
      user: {
        user_id: user.user_id,
        username: user.username,
        email: user.email,
        role: user.role,
      },
      token,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/providers/status', (req, res) => {
  return res.json({ providers: getProviderStatusSummary() });
});

router.get('/connections/me', requireAuth, async (req, res, next) => {
  try {
    const rows = await db.query(
      `SELECT connection_id, platform_name, external_user_id, token_expires_at, last_synced_at
       FROM Connected_Accounts
       WHERE user_id = ?
       ORDER BY platform_name ASC`,
      [req.user.user_id]
    );
    return res.json({ connections: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/:platform', requireAuth, (req, res, next) => {
  try {
    const { platform } = req.params;
    const action = req.query.action === 'export' ? 'export' : 'import';
    const adapter = getProviderAdapter(platform);
    if (!adapter) {
      return res.status(400).json({ error: 'Unsupported OAuth platform' });
    }
    adapter.assertConfigured();

    const nonce = crypto.randomBytes(16).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    // Keep code_verifier server-side only; state carries only the opaque nonce
    storePkceVerifier(nonce, codeVerifier, 600_000);

    const state = signToken(
      {
        purpose: 'oauth_state',
        user_id: req.user.user_id,
        platform,
        action,
        nonce,
        frontend_origin: getAllowedFrontendOrigin(req.query.frontend_origin),
      },
      600
    );

    return res.json({
      platform,
      action,
      configured: true,
      authorization_url: adapter.getAuthorizationUrl(state, {
        action,
        codeChallenge,
      }),
      state,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:platform/callback', async (req, res, next) => {
  try {
    const { platform } = req.params;
    const { code, state } = req.query;

    const adapter = getProviderAdapter(platform);
    if (!adapter) {
      return res.status(400).json({ error: 'Unsupported OAuth platform' });
    }
    adapter.assertConfigured();

    if (!code || !state) {
      return res.status(400).json({ error: 'Missing OAuth code or state' });
    }

    const decodedState = verifyToken(String(state));
    if (
      !decodedState ||
      decodedState.purpose !== 'oauth_state' ||
      decodedState.platform !== platform
    ) {
      return res.status(401).json({ error: 'Invalid or expired OAuth state' });
    }

    const codeVerifier = consumePkceVerifier(decodedState.nonce);
    if (!codeVerifier) {
      return res.status(401).json({ error: 'PKCE verifier expired or already consumed' });
    }

    const tokenData = await adapter.exchangeCode(String(code), {
      codeVerifier,
    });
    const profile = await adapter.fetchUserProfile(tokenData.access_token);

    const encAccess = encryptToken(tokenData.access_token);
    const encRefresh = tokenData.refresh_token ? encryptToken(tokenData.refresh_token) : null;
    const expiresIn = Math.max(Number(tokenData.expires_in) || 3600, 60);

    await db.query(
      `INSERT INTO Connected_Accounts
         (user_id, platform_name, external_user_id, access_token, refresh_token, token_expires_at)
       VALUES (?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND))
       ON DUPLICATE KEY UPDATE
         external_user_id = VALUES(external_user_id),
         access_token = VALUES(access_token),
         refresh_token = COALESCE(VALUES(refresh_token), refresh_token),
         token_expires_at = VALUES(token_expires_at)`,
      [decodedState.user_id, platform, profile.external_user_id, encAccess, encRefresh, expiresIn]
    );

    const frontendOrigin = decodedState.frontend_origin;
    if (frontendOrigin) {
      res.set('Content-Type', 'text/html; charset=utf-8');
      res.set('Cache-Control', 'no-store');
      return res.send(`<!doctype html><html><head><meta charset="utf-8"><title>Connected</title></head><body><p>${platform} connected. You can close this window.</p><script>if(window.opener){window.opener.postMessage({type:'omnistream:provider-connected',platform:${JSON.stringify(platform)}},${JSON.stringify(frontendOrigin)});}window.close();</script></body></html>`);
    }
    return res.json({
      connected: true,
      platform,
      user_id: decodedState.user_id,
      external_user_id: profile.external_user_id,
    });
  } catch (err) {
    next(err);
  }
});

function getAllowedFrontendOrigin(candidate) {
  if (typeof candidate !== 'string') return null;
  try {
    const url = new URL(candidate);
    if (url.origin !== candidate || !['https:', 'http:'].includes(url.protocol)) return null;
    const allowed = new Set(
      (process.env.ALLOWED_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173')
        .split(',').map((origin) => origin.trim()).filter(Boolean)
    );
    return allowed.has(url.origin) ? url.origin : null;
  } catch {
    return null;
  }
}

router.post('/:platform/refresh', requireAuth, async (req, res, next) => {
  try {
    const { platform } = req.params;
    const adapter = getProviderAdapter(platform);
    if (!adapter) {
      return res.status(400).json({ error: 'Unsupported OAuth platform' });
    }
    adapter.assertConfigured();

    const rows = await db.query(
      `SELECT connection_id, refresh_token
       FROM Connected_Accounts
       WHERE user_id = ? AND platform_name = ?
       LIMIT 1`,
      [req.user.user_id, platform]
    );

    const conn = rows[0];
    if (!conn || !conn.refresh_token) {
      return res.status(404).json({ error: `No refreshable ${platform} connection found` });
    }

    const plainRefresh = decryptToken(conn.refresh_token);
    const refreshed = await adapter.refreshAccessToken(plainRefresh);

    const encAccess = encryptToken(refreshed.access_token);
    const encRefresh = refreshed.refresh_token ? encryptToken(refreshed.refresh_token) : conn.refresh_token;
    const expiresIn = Math.max(Number(refreshed.expires_in) || 3600, 60);

    await db.query(
      `UPDATE Connected_Accounts
       SET access_token = ?, refresh_token = ?, token_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND)
       WHERE connection_id = ? AND user_id = ?`,
      [encAccess, encRefresh, expiresIn, conn.connection_id, req.user.user_id]
    );

    return res.json({ refreshed: true, platform, expires_in: expiresIn });
  } catch (err) {
    next(err);
  }
});

router.delete('/me/imported-data', requireAuth, async (req, res, next) => {
  let connection;
  try {
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'Explicit confirmation is required' });
    const userId = req.user.user_id;
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();

    const [savedResult] = await connection.execute(
      `DELETE ust FROM User_Saved_Tracks ust
       INNER JOIN User_Import_Entries entry
         ON entry.user_id = ust.user_id AND entry.master_track_id = ust.master_track_id
       WHERE ust.user_id = ?`,
      [userId]
    );
    const [playlistResult] = await connection.execute(
      `DELETE FROM Playlists WHERE owner_id = ? AND playlist_type = 'Imported'`,
      [userId]
    );
    const [entriesResult] = await connection.execute(`DELETE FROM User_Import_Entries WHERE user_id = ?`, [userId]);
    const [reviewsResult] = await connection.execute(`DELETE FROM Match_Review_Queue WHERE user_id = ?`, [userId]);
    const [jobsResult] = await connection.execute(`DELETE FROM Import_Jobs WHERE user_id = ?`, [userId]);
    const [provenanceResult] = await connection.execute(`DELETE FROM Source_Provenance WHERE imported_by_user_id = ?`, [userId]);
    await connection.execute(`DELETE FROM Sync_Logs WHERE user_id = ? AND sync_direction = 'Import'`, [userId]);
    await connection.commit();
    return res.json({
      removed: true,
      saved_tracks_removed: savedResult.affectedRows,
      imported_playlists_removed: playlistResult.affectedRows,
      source_entries_removed: entriesResult.affectedRows,
      reviews_removed: reviewsResult.affectedRows,
      import_jobs_removed: jobsResult.affectedRows,
      provenance_rows_removed: provenanceResult.affectedRows,
    });
  } catch (err) {
    if (connection) await connection.rollback().catch(() => {});
    next(err);
  } finally {
    if (connection) connection.release();
  }
});

router.delete('/me', requireAuth, async (req, res, next) => {
  let connection;
  try {
    if (req.body?.confirm !== true) return res.status(400).json({ error: 'Explicit confirmation is required' });
    const userId = req.user.user_id;
    connection = await db.getPool().getConnection();
    await connection.beginTransaction();

    const [uploads] = await connection.execute(
      `SELECT upload_id, source_id, storage_key FROM Local_Uploads WHERE owner_id = ?`,
      [userId]
    );
    const sourceIds = uploads.map((upload) => Number(upload.source_id)).filter((id) => id > 0);
    await connection.execute(`DELETE FROM Playlist_Tracks WHERE added_by_user_id = ?`, [userId]);
    await connection.execute(`DELETE FROM Match_Review_Queue WHERE user_id = ?`, [userId]);
    await connection.execute(`DELETE FROM Import_Jobs WHERE user_id = ?`, [userId]);
    await connection.execute(`DELETE FROM Sync_Logs WHERE user_id = ?`, [userId]);
    await connection.execute(`DELETE FROM Local_Uploads WHERE owner_id = ?`, [userId]);
    if (sourceIds.length) {
      const placeholders = sourceIds.map(() => '?').join(', ');
      await connection.execute(
        `DELETE FROM Platform_Sources WHERE platform = 'Local_Upload' AND source_id IN (${placeholders})`,
        sourceIds
      );
    }
    await connection.execute(`DELETE FROM Source_Provenance WHERE imported_by_user_id = ?`, [userId]);
    const [deleted] = await connection.execute(`DELETE FROM Users WHERE user_id = ?`, [userId]);
    if (!deleted.affectedRows) {
      await connection.rollback();
      return res.status(404).json({ error: 'Account not found' });
    }
    await connection.commit();

    const fileCleanup = await Promise.allSettled(uploads.map((upload) => deleteMediaFile(upload.storage_key)));
    const cleanupFailures = fileCleanup.filter((result) => result.status === 'rejected').length;
    return res.json({ account_deleted: true, uploads_removed: uploads.length, storage_cleanup_failures: cleanupFailures });
  } catch (err) {
    if (connection) await connection.rollback().catch(() => {});
    next(err);
  } finally {
    if (connection) connection.release();
  }
});

router.delete('/:platform', requireAuth, async (req, res, next) => {
  try {
    const { platform } = req.params;
    const adapter = getProviderAdapter(platform);
    if (!adapter) {
      return res.status(400).json({ error: 'Unsupported OAuth platform' });
    }

    const rows = await db.query(
      `SELECT connection_id, access_token
       FROM Connected_Accounts
       WHERE user_id = ? AND platform_name = ?
       LIMIT 1`,
      [req.user.user_id, platform]
    );

    const conn = rows[0];
    if (!conn) {
      return res.status(404).json({ error: `No ${platform} connection found` });
    }

    try {
      const plainAccess = decryptToken(conn.access_token);
      await adapter.revokeToken(plainAccess);
    } catch {
      // Proceed with local disconnect even if remote revoke fails
    }

    await db.query(
      `DELETE FROM Connected_Accounts WHERE connection_id = ? AND user_id = ?`,
      [conn.connection_id, req.user.user_id]
    );

    return res.json({ disconnected: true, platform });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
