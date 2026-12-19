function requireAdmin(req, res, next) {
  if (!req.user || req.user.account_status !== 'Active' || req.user.role !== 'Admin') {
    return res.status(403).json({ error: 'Administrator access required' });
  }
  req.adminUser = { user_id: req.user.user_id };
  return next();
}

module.exports = { requireAdmin };
