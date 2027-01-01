const express = require('express');
const cors = require('cors');
const db = require('./config/db');
const { buildConnectionOptions } = require('./config/db');
const { getStorageStatus } = require('./services/mediaStorage');
const { createRateLimiter } = require('./middleware/rateLimit');

const authRoutes = require('./routes/auth');
const trackRoutes = require('./routes/tracks');
const searchRoutes = require('./routes/search');
const playlistRoutes = require('./routes/playlists');
const syncRoutes = require('./routes/sync');
const catalogRoutes = require('./routes/catalog');
const uploadRoutes = require('./routes/uploads');
const historyRoutes = require('./routes/history');
const atlasRoutes = require('./routes/atlas');
const milestoneRoutes = require('./routes/milestones');
const adminRoutes = require('./routes/admin');
const userPreferenceRoutes = require('./routes/userPreferences');
const trackInformationRoutes = require('./routes/trackInformation');
const recommendationRoutes = require('./routes/recommendations');
const chartRoutes = require('./routes/charts');

const app = express();
app.set('trust proxy', 1);

function getAllowedOrigins() {
  const raw = process.env.ALLOWED_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173';
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const allowed = getAllowedOrigins();
      if (allowed.has(origin)) return callback(null, true);
      const err = new Error('Origin not allowed by CORS');
      err.statusCode = 403;
      return callback(err);
    },
    credentials: true,
  })
);

app.all([
  '/api/history/summary', '/api/history/listens', '/api/history/import/spotify',
  '/api/history/spotify-sync', '/api/history/imported',
  '/api/history/evidence/start', '/api/history/evidence/checkpoint', '/api/history/evidence/stop',
  '/api/tracks/playback/sources',
  '/api/atlas', '/api/milestones',
], require('./services/listeningHistoryService').privateResponse);
app.use(express.json({ limit: '1mb' }));
app.use('/api', createRateLimiter({ windowMs: 60_000, max: 120 }));

app.get('/api/health/live', (req, res) => {
  res.json({ status: 'ok', service: 'omnistream-api' });
});

app.get('/api/health', async (req, res) => {
  try {
    await db.query('SELECT 1 AS ok');
    const dbOpts = buildConnectionOptions();
    return res.json({
      status: 'ok',
      service: 'omnistream-api',
      db: 'connected',
      db_ssl: Boolean(dbOpts.ssl),
      storage: getStorageStatus(),
      uptime_seconds: Math.round(process.uptime()),
    });
  } catch {
    return res.status(503).json({
      status: 'degraded',
      service: 'omnistream-api',
      db: 'unreachable',
    });
  }
});

app.use('/api/auth', authRoutes);
app.use('/api/tracks', trackRoutes);
app.use('/api/search', searchRoutes);
app.use('/api/playlists', playlistRoutes);
app.use('/api/sync', syncRoutes);
app.use('/api/catalog', catalogRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api/history', historyRoutes);
app.use('/api/atlas', atlasRoutes);
app.use('/api/milestones', milestoneRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/users', userPreferenceRoutes);
app.use('/api/track-information', trackInformationRoutes);
app.use('/api/recommendations', recommendationRoutes);
app.use('/api/charts', chartRoutes);

app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// Safe error handler without leaking internal stack traces
app.use((err, req, res, _next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body is too large' });
  }
  if (err.name === 'ProviderError') {
    console.warn('[provider-error]', JSON.stringify({
      provider: err.provider,
      code: err.code,
      operation: err.operation || null,
      upstream_status: err.upstreamStatus ?? null,
      request_id: err.requestId || null,
      duration_ms: err.durationMs ?? null,
      status: err.statusCode,
      method: req.method,
      path: req.path,
    }));
    return res.status(err.statusCode).json({
      error: err.message,
      code: err.code,
      provider: err.provider,
      ...(err.retryAfterSeconds != null ? { retry_after_seconds: err.retryAfterSeconds } : {}),
      ...(err.recovery ? { recovery: err.recovery } : {}),
      ...(err.operation ? { operation: err.operation } : {}),
      ...(err.upstreamStatus != null ? { upstream_status: err.upstreamStatus } : {}),
      ...(err.requestId ? { request_id: err.requestId } : {}),
      ...(err.durationMs != null ? { duration_ms: err.durationMs } : {}),
    });
  }
  const status = err.statusCode || 500;
  res.status(status).json({
    error: status >= 500 ? 'Internal server error' : err.message,
  });
});

module.exports = app;
