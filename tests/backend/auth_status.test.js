const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

const db = require('../../src/backend/config/db');
const { requireAuth, optionalAuth, signToken } = require('../../src/backend/middleware/auth');
const uploadRoutes = require('../../src/backend/routes/uploads');

function setAccountPool(account) {
  db.setPool({
    execute: async (sql, params = []) => {
      assert.match(sql, /SELECT user_id, role, account_status, auth_version FROM Users WHERE user_id = \? LIMIT 1/);
      assert.equal(params[0], 42);
      return [account ? [account] : [], []];
    },
  });
}

async function startAuthServer(account, middleware = requireAuth) {
  setAccountPool(account);
  const app = express();
  app.get('/protected', middleware, (req, res) => res.json({ user: req.user || null }));
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    url: `http://127.0.0.1:${server.address().port}/protected`,
  };
}

test('requireAuth checks current account status and role instead of trusting an old token', async () => {
  const { server, url } = await startAuthServer({
    user_id: 42,
    role: 'Listener',
    account_status: 'Suspended',
  });
  try {
    const token = signToken({ user_id: 42, username: 'listener', role: 'Admin' });
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'Account is Suspended' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('optional auth treats suspended accounts as anonymous and media tickets recheck account status', async () => {
  const account = { user_id: 42, role: 'Listener', account_status: 'Suspended' };
  const optional = await startAuthServer(account, optionalAuth);
  try {
    const token = signToken({ user_id: 42, username: 'listener', role: 'Listener' });
    const response = await fetch(optional.url, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { user: null });
  } finally {
    await new Promise((resolve) => optional.server.close(resolve));
  }

  setAccountPool(account);
  const app = express();
  app.use('/api/uploads', uploadRoutes);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const ticket = signToken({ purpose: 'media_stream', upload_id: 8, user_id: 42 }, 60);
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/uploads/8/stream?ticket=${encodeURIComponent(ticket)}`
    );
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'Account is Suspended' });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('requireAuth rejects tokens for deleted accounts and refreshes the current role for active accounts', async () => {
  const missing = await startAuthServer(null);
  try {
    const token = signToken({ user_id: 42, username: 'deleted', role: 'Admin' });
    const response = await fetch(missing.url, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 401);
  } finally {
    await new Promise((resolve) => missing.server.close(resolve));
  }

  const active = await startAuthServer({
    user_id: 42,
    role: 'Listener',
    account_status: 'Active',
  });
  try {
    const token = signToken({ user_id: 42, username: 'listener', role: 'Admin' });
    const response = await fetch(active.url, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.user.role, 'Listener');
    assert.equal(body.user.account_status, 'Active');
  } finally {
    await new Promise((resolve) => active.server.close(resolve));
  }
});

test('requireAuth invalidates tokens issued before a password reset', async () => {
  const active = await startAuthServer({
    user_id: 42,
    role: 'Listener',
    account_status: 'Active',
    auth_version: 1,
  });
  try {
    const token = signToken({ user_id: 42, username: 'listener', role: 'Listener', auth_version: 0 });
    const response = await fetch(active.url, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(response.status, 401);
  } finally {
    await new Promise((resolve) => active.server.close(resolve));
  }
});

test('media stream tickets issued before a password reset are rejected', async () => {
  setAccountPool({
    user_id: 42,
    role: 'Listener',
    account_status: 'Active',
    auth_version: 1,
  });
  const app = express();
  app.use('/api/uploads', uploadRoutes);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const ticket = signToken({
      purpose: 'media_stream',
      upload_id: 8,
      user_id: 42,
      auth_version: 0,
    }, 60);
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/uploads/8/stream?ticket=${encodeURIComponent(ticket)}`
    );
    assert.equal(response.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
