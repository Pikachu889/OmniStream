require('dotenv').config();
const app = require('./app');
const db = require('./config/db');
const { getStorageStatus } = require('./services/mediaStorage');

const { startSpotifyHistoryScheduler } = require('./services/spotifyHistoryPoller');

const port = Number(process.env.PORT || 3001);

app.listen(port, async () => {
  console.log(`OmniStream API listening on http://localhost:${port}`);
  startSpotifyHistoryScheduler();

  // Startup diagnostics: report connectivity without logging secrets
  try {
    const info = await db.diagnose();
    console.log(
      `DB connected: ${info.database}@${info.host}:${info.port} ` +
        `(MySQL ${info.version}, TLS=${info.ssl ? (info.ssl_verified ? 'verified' : 'unverified') : 'off'})`
    );
  } catch (err) {
    console.warn(`DB unreachable at startup: ${err.message}`);
  }
  try {
    const storage = getStorageStatus();
    console.log(`Media storage backend: ${storage.backend} (configured=${storage.configured})`);
  } catch (err) {
    console.warn(`Media storage misconfigured: ${err.message}`);
  }
});
