const db = require('../config/db');

async function requireAdmin(req, res, next) {
  try {
    const rows = await db.query(
      `SELECT role, account_status FROM Users WHERE user_id = ? LIMIT 1`,
      [req.user.user_id]
    );
    const user = rows[0];
    if (!user || user.account_status !== 'Active' || user.role !== 'Admin') {
      return res.status(403).json({ error: 'Administrator access required' });
    }
    req.adminUser = { user_id: req.user.user_id };
    return next();
  } catch (error) {
    return next(error);
  }
}

module.exports = { requireAdmin };
