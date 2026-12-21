function setMockPoolWithActiveUsers(db, pool) {
  const execute = typeof pool.execute === 'function' ? pool.execute.bind(pool) : null;
  pool.execute = async (sql, params = []) => {
    const normalized = String(sql).replace(/\s+/g, ' ').trim();
    if (normalized.startsWith('SELECT user_id, role, account_status, auth_version FROM Users WHERE user_id = ? LIMIT 1')) {
      const userId = Number(params[0]);
      return [[{
        user_id: userId,
        role: userId === 5 ? 'Admin' : 'Listener',
        account_status: 'Active',
        auth_version: 0,
      }], []];
    }
    if (!execute) throw new Error('This mock pool does not support the requested SQL query');
    return execute(sql, params);
  };
  db.setPool(pool);
}

module.exports = { setMockPoolWithActiveUsers };
