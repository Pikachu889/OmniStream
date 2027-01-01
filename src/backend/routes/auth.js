const express = require('express');
const crypto = require('crypto');
const db = require('../config/db');
const {
  verifyPassword,
  isValidPassword,
  signToken,
  verifyToken,
  requireAuth,
} = require('../middleware/auth');
const { verifyTurnstile } = require('../services/turnstileService');
const {
  startRegistration,
  startLoginCode,
  resendRegistrationCode,
  resendLoginCode,
  verifyRegistrationCode,
  verifyLoginCode,
} = require('../services/registrationOtp');
const { encryptToken, decryptToken } = require('../services/tokenCrypto');
const { deleteMediaFile, getStorageBackend } = require('../services/mediaStorage');
const { requestPasswordReset, resetPassword } = require('../services/passwordReset');
const {
  storePkceVerifier,
  consumePkceVerifier,
} = require('../services/oauthStateStore');
const {
  getProviderAdapter,
  getProviderStatusSummary,
} = require('../providers');

const listening = require('../services/listeningHistoryService');

const router = express.Router();

async function saveConnectedAccount(userId, platform, externalUserId, encAccess, encRefresh, expiresIn, grantedScopes) {
  const params = [userId, platform, externalUserId, encAccess, encRefresh, expiresIn, grantedScopes];
  const upsert = (query, withGeneration = true) => query(`INSERT INTO Connected_Accounts
    (user_id, platform_name, external_user_id, access_token, refresh_token, token_expires_at, granted_scopes)
    VALUES (?, ?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL ? SECOND), ?)
    ON DUPLICATE KEY UPDATE
      ${withGeneration ? 'subject_generation = IF(BINARY external_user_id = BINARY VALUES(external_user_id), subject_generation, subject_generation + 1),' : ''}
      refresh_token = IF(BINARY external_user_id = BINARY VALUES(external_user_id),
        COALESCE(VALUES(refresh_token), refresh_token), VALUES(refresh_token)),
      external_user_id = VALUES(external_user_id),
      access_token = VALUES(access_token),
      token_expires_at = VALUES(token_expires_at),
      granted_scopes = VALUES(granted_scopes)`, params);
  if (platform !== 'Spotify') return upsert(db.query, false);
  if (typeof db.getPool().getConnection !== 'function') return upsert(db.query);

  try {
    return await listening.transaction(async query => {
      await listening.lockUser(query, userId);
      const [prior] = await query(`SELECT external_user_id FROM Connected_Accounts
        WHERE user_id = ? AND platform_name = 'Spotify' FOR UPDATE`, [userId]);
      await upsert(query);
      if (prior && prior.external_user_id !== externalUserId) {
        await listening.purgeObservations(query, userId, 'spotify_recent');
        await query(`UPDATE Spotify_History_Sync s JOIN Connected_Accounts ca ON ca.connection_id = s.connection_id
          SET s.external_user_id = ca.external_user_id, s.subject_generation = ca.subject_generation
          WHERE s.user_id = ?`, [userId]);
      } else if (prior && !listening.hasSpotifyScope(grantedScopes)) {
        await query(`UPDATE Spotify_History_Sync SET enabled = FALSE, status = 'reconnect_required',
          lease_owner = NULL, lease_expires_at = NULL, next_poll_at = NULL, last_error = NULL
          WHERE user_id = ?`, [userId]);
      }
    });
  } catch (error) {
    if (!listening.missingHistoryTable(error)) throw error;
    // Support installations that have yet to apply the listening history migration.
    return upsert(db.query, false);
  }
}

router.post('/password-reset/request', async (req, res, next) => {
  try {
    const response = await requestPasswordReset({ email: req.body?.email, ip: req.ip });
    return res.status(202).json(response);
  } catch (error) {
    if (error.statusCode === 429) {
      return res.status(429).json({ error: 'Too many password reset requests. Please try again later.' });
    }
    if (error.code === 'MAIL_CONFIG_MISSING' || error.code === 'PASSWORD_RESET_ORIGIN_MISSING') {
      return res.status(503).json({ error: 'Password reset email is temporarily unavailable. Please try again later.' });
    }
    next(error);
  }
});

router.post('/password-reset/confirm', async (req, res, next) => {
  try {
    const result = await resetPassword({ token: req.body?.token, password: req.body?.password });
    return res.json(result);
  } catch (error) {
    if (error.statusCode) return res.status(error.statusCode).json({ error: error.message });
    next(error);
  }
});

router.post('/register', async (req, res, next) => {
  try {
    const { username, email, password, turnstile_token } = req.body || {};
    const cleanUsername = String(username || '').trim();
    const normalizedEmail = String(email || '').trim().toLowerCase();
    if (!cleanUsername || cleanUsername.length > 50 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || !isValidPassword(password)) {
      return res.status(400).json({ error: 'Enter a valid username, email, and password (minimum 6 characters, maximum 1024 UTF-8 bytes).' });
    }
    await verifyTurnstile(turnstile_token, { action: 'register', remoteIp: req.ip });
    const result = await startRegistration({
      username: cleanUsername,
      email: normalizedEmail,
      password,
      ip: req.ip,
    });
    return res.status(202).json({
      verification_required: true,
      challenge_id: result.challenge_id,
      message: 'If this address can be registered, a verification code has been sent.',
    });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(202).json({
        verification_required: true,
        message: 'If this address can be registered, a verification code has been sent.',
      });
    }
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.retryAfterSeconds ? { retry_after_seconds: err.retryAfterSeconds } : {}) });
    next(err);
  }
});

router.post('/register/verify', listening.privateResponse, async (req, res, next) => {
  try {
    const result = await verifyRegistrationCode({
      challengeId: req.body?.challenge_id,
      code: req.body?.code,
      ip: req.ip,
    });
    return res.status(201).json(result);
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

router.post('/register/resend', async (req, res, next) => {
  try {
    const result = await resendRegistrationCode({ challengeId: req.body?.challenge_id, ip: req.ip });
    return res.json({ ...result, message: 'If the registration request is active, a new code has been sent.' });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.retryAfterSeconds ? { retry_after_seconds: err.retryAfterSeconds } : {}) });
    next(err);
  }
});

router.post('/login/verify', listening.privateResponse, async (req, res, next) => {
  try {
    const result = await verifyLoginCode({
      challengeId: req.body?.challenge_id,
      code: req.body?.code,
      ip: req.ip,
    });
    return res.json(result);
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

router.post('/login/resend', async (req, res, next) => {
  try {
    const result = await resendLoginCode({ challengeId: req.body?.challenge_id, ip: req.ip });
    return res.json({ ...result, message: 'If the sign-in request is active, a new code has been sent.' });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, ...(err.retryAfterSeconds ? { retry_after_seconds: err.retryAfterSeconds } : {}) });
    next(err);
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const { email, password, turnstile_token } = req.body || {};
    if (!email || typeof password !== 'string') {
      return res.status(400).json({ error: 'email and password are required' });
    }
    if (Buffer.byteLength(password, 'utf8') > 1024) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    await verifyTurnstile(turnstile_token, { action: 'login', remoteIp: req.ip });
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

    const result = await startLoginCode({ user, ip: req.ip });
    return res.status(202).json({
      verification_required: true,
      challenge_id: result.challenge_id,
      message: 'If your sign-in is active, a verification code has been sent.',
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

router.get('/providers/status', (req, res) => {
  return res.json({ providers: getProviderStatusSummary() });
});

router.get('/connections/me', listening.privateResponse, requireAuth, async (req, res, next) => {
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

router.get('/:platform', listening.privateResponse, requireAuth, async (req, res, next) => {
  try {
    const { platform } = req.params;
    const action = req.query.action === 'export' ? 'export' : 'import';
    const adapter = getProviderAdapter(platform);
    if (!adapter) {
      return res.status(400).json({ error: 'Unsupported OAuth platform' });
    }
    adapter.assertConfigured();

    const rawFrontendOrigin = req.query.frontend_origin;
    const frontendOrigin = getAllowedFrontendOrigin(rawFrontendOrigin);
    if (rawFrontendOrigin && !frontendOrigin) {
      return res.status(400).json({ error: 'frontend_origin is not allowed by ALLOWED_ORIGINS' });
    }

    const nonce = crypto.randomBytes(16).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto
      .createHash('sha256')
      .update(codeVerifier)
      .digest('base64url');

    // Keep code_verifier server-side only; persist encrypted so it survives restarts/multi-instance.
    await storePkceVerifier({
      nonce,
      userId: req.user.user_id,
      platform,
      action,
      codeVerifier,
      ttlMs: 600_000,
    });

    const state = signToken(
      {
        purpose: 'oauth_state',
        user_id: req.user.user_id,
        platform,
        action,
        nonce,
        frontend_origin: frontendOrigin,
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

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function publicOAuthError(err, platform) {
  if (err?.name === 'ProviderError') {
    return {
      statusCode: err.statusCode || 502,
      code: err.code || 'OAUTH_ERROR',
      message: err.message,
      recovery: err.recovery || `Return to OmniStream and try connecting ${platform} again.`,
      operation: err.operation || null,
      upstreamStatus: err.upstreamStatus || null,
      requestId: err.requestId || null,
      durationMs: err.durationMs ?? null,
    };
  }
  return {
    statusCode: 502,
    code: 'OAUTH_ERROR',
    message: `${platform} connection could not be completed.`,
    recovery: `Return to OmniStream and try connecting ${platform} again. If it persists, check the provider configuration.`,
    operation: null,
    upstreamStatus: null,
    requestId: null,
    durationMs: null,
  };
}

function sendOAuthCallbackResult(res, {
  success,
  platform,
  frontendOrigin,
  externalUserId = null,
  userId = null,
  error = null,
}) {
  if (success && !frontendOrigin) {
    return res.json({
      connected: true,
      platform,
      user_id: userId,
      external_user_id: externalUserId,
    });
  }

  const safePlatform = escapeHtml(platform);
  const statusCode = success ? 200 : (error?.statusCode || 400);
  if (!frontendOrigin) {
    const heading = success ? `${safePlatform} connected` : `${safePlatform} connection failed`;
    const message = success
      ? 'Your account is connected. You can close this window.'
      : escapeHtml(error?.message || `${platform} connection failed.`);
    const recovery = !success && error?.recovery
      ? `<p>${escapeHtml(error.recovery)}</p>`
      : '';
    res.status(statusCode);
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    return res.send(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(heading)}</title></head><body><h1>${escapeHtml(heading)}</h1><p>${message}</p>${recovery}</body></html>`);
  }

  const payload = success
    ? { type: 'omnistream:provider-connected', platform }
    : {
      type: 'omnistream:provider-error',
      platform,
      code: error?.code || 'OAUTH_ERROR',
      message: error?.message || `${platform} connection failed.`,
      recovery: error?.recovery || 'Return to OmniStream and try again.',
      ...(error?.operation ? { operation: error.operation } : {}),
      ...(error?.requestId ? { request_id: error.requestId } : {}),
    };
  const safePayload = JSON.stringify(payload).replace(/</g, '\\u003c');
  const safeOrigin = JSON.stringify(frontendOrigin).replace(/</g, '\\u003c');
  const heading = success ? `${safePlatform} connected` : `${safePlatform} connection failed`;
  const message = success
    ? `Your ${safePlatform} account is connected. You can close this window.`
    : escapeHtml(payload.message);
  const recovery = !success && payload.recovery
    ? `<p>${escapeHtml(payload.recovery)}</p>`
    : '';
  const script = `<script>(function(){var message=${safePayload};if(window.opener){window.opener.postMessage(message,${safeOrigin});setTimeout(function(){window.close();},250);}})();</script>`;
  res.status(statusCode);
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.set('Cache-Control', 'no-store');
  return res.send(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(heading)}</title></head><body><h1>${escapeHtml(heading)}</h1><p>${message}</p>${recovery}<p><a href="${escapeHtml(frontendOrigin)}">Return to OmniStream</a></p>${script}</body></html>`);
}

router.get('/:platform/callback', async (req, res) => {
  const { platform } = req.params;
  const { code, state, error: providerError } = req.query;
  const adapter = getProviderAdapter(platform);
  if (!adapter) {
    return sendOAuthCallbackResult(res, {
      success: false,
      platform: String(platform || 'Provider'),
      frontendOrigin: null,
      error: {
        statusCode: 400,
        code: 'UNSUPPORTED_PLATFORM',
        message: 'Unsupported OAuth platform.',
        recovery: 'Return to OmniStream and choose a supported provider.',
      },
    });
  }

  const decodedState = typeof state === 'string' && state ? verifyToken(state) : null;
  const isValidState = Boolean(
    decodedState &&
    decodedState.purpose === 'oauth_state' &&
    decodedState.platform === platform
  );
  const verifiedState = isValidState ? decodedState : null;
  const frontendOrigin = verifiedState
    ? getAllowedFrontendOrigin(verifiedState.frontend_origin)
    : null;

  if (providerError) {
    const safeProviderError = String(providerError).replace(/[^a-z0-9_]/gi, '').slice(0, 60) || 'access_denied';
    return sendOAuthCallbackResult(res, {
      success: false,
      platform,
      frontendOrigin,
      error: {
        statusCode: 400,
        code: 'OAUTH_DENIED',
        message: `${platform} sign-in was cancelled or denied (${safeProviderError}).`,
        recovery: `Start the ${platform} connection again from OmniStream and approve the requested permissions.`,
      },
    });
  }

  if (!code || !state) {
    return sendOAuthCallbackResult(res, {
      success: false,
      platform,
      frontendOrigin,
      error: {
        statusCode: 400,
        code: 'INVALID_CALLBACK',
        message: 'Missing OAuth code or state.',
        recovery: `Start the ${platform} connection again from OmniStream.`,
      },
    });
  }

  if (!verifiedState) {
    return sendOAuthCallbackResult(res, {
      success: false,
      platform,
      frontendOrigin: null,
      error: {
        statusCode: 401,
        code: 'INVALID_STATE',
        message: 'Invalid or expired OAuth state.',
        recovery: `Start the ${platform} connection again from OmniStream.`,
      },
    });
  }

  try {
    adapter.assertConfigured();
    const codeVerifier = await consumePkceVerifier({
      nonce: verifiedState.nonce,
      userId: verifiedState.user_id,
      platform,
      action: verifiedState.action,
    });
    if (!codeVerifier) {
      return sendOAuthCallbackResult(res, {
        success: false,
        platform,
        frontendOrigin,
        error: {
          statusCode: 401,
          code: 'PKCE_EXPIRED',
          message: 'PKCE verifier expired or was already consumed.',
          recovery: `Start the ${platform} connection again from OmniStream.`,
        },
      });
    }

    const tokenData = await adapter.exchangeCode(String(code), {
      codeVerifier,
    });
    const profile = await adapter.fetchUserProfile(tokenData.access_token);

    const encAccess = encryptToken(tokenData.access_token);
    const encRefresh = tokenData.refresh_token ? encryptToken(tokenData.refresh_token) : null;
    const expiresIn = Math.max(Number(tokenData.expires_in) || 3600, 60);
    const grantedScopes = typeof tokenData.scope === 'string' && tokenData.scope.trim()
      ? tokenData.scope.trim().slice(0, 512)
      : null;

    await saveConnectedAccount(
      verifiedState.user_id, platform, profile.external_user_id, encAccess, encRefresh, expiresIn, grantedScopes
    );

    return sendOAuthCallbackResult(res, {
      success: true,
      platform,
      frontendOrigin,
      userId: verifiedState.user_id,
      externalUserId: profile.external_user_id,
    });
  } catch (err) {
    const publicError = publicOAuthError(err, platform);
    if (err?.name === 'ProviderError') {
      console.warn('[oauth-callback-error]', JSON.stringify({
        provider: platform,
        code: publicError.code,
        operation: publicError.operation,
        upstream_status: publicError.upstreamStatus,
        request_id: publicError.requestId,
        duration_ms: publicError.durationMs,
        status: publicError.statusCode,
      }));
    }
    return sendOAuthCallbackResult(res, {
      success: false,
      platform,
      frontendOrigin,
      error: publicError,
    });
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

    const result = await db.query(
      `UPDATE Connected_Accounts
       SET access_token = ?, refresh_token = ?, token_expires_at = DATE_ADD(NOW(), INTERVAL ? SECOND),
           granted_scopes = COALESCE(?, granted_scopes)
       WHERE connection_id = ? AND user_id = ?${platform === 'Spotify' ? ' AND BINARY refresh_token = BINARY ?' : ''}`,
      [encAccess, encRefresh, expiresIn, refreshed.scope || null, conn.connection_id, req.user.user_id,
        ...(platform === 'Spotify' ? [conn.refresh_token] : [])]
    );
    if (platform === 'Spotify' && result.affectedRows === 0) {
      return res.status(409).json({ error: 'Spotify connection changed during refresh' });
    }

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

    const [userRows] = await connection.execute(
      'SELECT avatar_storage_key FROM Users WHERE user_id = ? FOR UPDATE',
      [userId]
    );
    const avatarStorageKey = userRows[0]?.avatar_storage_key || null;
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

    const cleanupTasks = uploads.map((upload) => deleteMediaFile(upload.storage_key));
    if (avatarStorageKey) {
      cleanupTasks.push((async () => {
        const refs = await db.query(
          'SELECT COUNT(*) AS uses_count FROM Users WHERE avatar_storage_key = ?',
          [avatarStorageKey]
        );
        if (Number(refs[0]?.uses_count || 0) === 0) {
          const deletedAvatar = await deleteMediaFile(avatarStorageKey);
          if (!deletedAvatar && getStorageBackend() === 's3') {
            throw new Error('Stored profile image could not be removed');
          }
        }
      })());
    }
    const fileCleanup = await Promise.allSettled(cleanupTasks);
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

    const userId = req.user.user_id;
    if (platform === 'Spotify' && typeof db.getPool().getConnection === 'function') {
      try {
        const disconnected = await listening.transaction(async query => {
          await listening.lockUser(query, userId);
          const [current] = await query(`SELECT connection_id FROM Connected_Accounts
            WHERE user_id = ? AND platform_name = 'Spotify' FOR UPDATE`, [userId]);
          if (!current) return false;
          await listening.purgeObservations(query, userId, 'spotify_recent');
          await query('DELETE FROM Connected_Accounts WHERE connection_id = ? AND user_id = ?', [current.connection_id, userId]);
          return true;
        });
        return disconnected ? res.json({ disconnected: true, platform })
          : res.status(404).json({ error: 'No Spotify connection found' });
      } catch (error) {
        if (!listening.missingHistoryTable(error)) throw error;
      }
    }

    const rows = await db.query(
      `SELECT connection_id, access_token
       FROM Connected_Accounts
       WHERE user_id = ? AND platform_name = ?
       LIMIT 1`,
      [userId, platform]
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
      'DELETE FROM Connected_Accounts WHERE connection_id = ? AND user_id = ?', [conn.connection_id, userId]
    );

    return res.json({ disconnected: true, platform });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
