const db = require('../config/db');
const { encryptToken, decryptToken } = require('./tokenCrypto');

async function storePkceVerifier({
  nonce,
  userId,
  platform,
  action,
  codeVerifier,
  ttlMs = 600_000,
}) {
  const expiresAt = new Date(Date.now() + ttlMs);
  const encryptedVerifier = encryptToken(codeVerifier);
  await db.query(`DELETE FROM OAuth_PKCE_States WHERE expires_at < NOW()`).catch(() => {});
  await db.query(
    `INSERT INTO OAuth_PKCE_States
       (nonce, user_id, platform_name, action, code_verifier_encrypted, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [nonce, userId, platform, action, encryptedVerifier, expiresAt]
  );
}

async function consumePkceVerifier({ nonce, userId, platform, action }) {
  const claim = await db.query(
    `UPDATE OAuth_PKCE_States
     SET consumed_at = NOW()
     WHERE nonce = ? AND user_id = ? AND platform_name = ? AND action = ?
       AND consumed_at IS NULL AND expires_at > NOW()`,
    [nonce, userId, platform, action]
  );

  if (!claim || Number(claim.affectedRows) !== 1) {
    return null;
  }

  const rows = await db.query(
    `SELECT code_verifier_encrypted
     FROM OAuth_PKCE_States
     WHERE nonce = ? AND user_id = ? AND platform_name = ? AND action = ?
     LIMIT 1`,
    [nonce, userId, platform, action]
  );
  await db.query(`DELETE FROM OAuth_PKCE_States WHERE nonce = ?`, [nonce]).catch(() => {});

  if (!rows?.length || !rows[0].code_verifier_encrypted) return null;
  try {
    return decryptToken(rows[0].code_verifier_encrypted);
  } catch {
    return null;
  }
}

module.exports = {
  storePkceVerifier,
  consumePkceVerifier,
};
