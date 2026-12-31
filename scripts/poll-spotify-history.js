const db = require('../src/backend/config/db');
const { runSpotifyHistoryPoller } = require('../src/backend/services/spotifyHistoryPoller');

async function main() {
  require('dotenv').config();
  if (process.env.SPOTIFY_HISTORY_POLLING_ENABLED !== 'true') {
    console.log('Spotify history polling is disabled');
    return;
  }
  try {
    const { processed, failed } = await runSpotifyHistoryPoller();
    console.log(`Spotify history polling finished (${processed} processed, ${failed} failed)`);
    if (failed) process.exitCode = 1;
  } finally {
    await db.getPool().end();
  }
}

if (require.main === module) {
  main().catch(() => {
    console.error('Spotify history polling run failed');
    process.exitCode = 1;
  });
}
