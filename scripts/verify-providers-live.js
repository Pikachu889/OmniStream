require('dotenv').config();
const { ADAPTERS } = require('../src/backend/providers');

async function checkProvider(name, adapter) {
  if (!adapter.isSearchConfigured()) {
    return { provider: name, status: 'SKIPPED', reason: 'Credentials not configured in .env' };
  }
  try {
    const results = await adapter.searchTracks('Daft Punk', 2);
    if (!Array.isArray(results) || results.length === 0) {
      return { provider: name, status: 'WARN', reason: 'API reachable but returned 0 tracks' };
    }
    const first = results[0];
    const verified = await adapter.verifySource(first.external_id, first.canonical_url);
    return {
      provider: name,
      status: 'PASS',
      sample_id: first.external_id,
      canonical_url: first.canonical_url,
      embed_url: first.embed_url,
      playable: verified.playable,
    };
  } catch (err) {
    return {
      provider: name,
      status: 'FAIL',
      code: err.code || 'ERROR',
      reason: err.message,
    };
  }
}

async function main() {
  const reports = [];
  for (const [name, adapter] of Object.entries(ADAPTERS)) {
    reports.push(await checkProvider(name, adapter));
  }
  console.log(JSON.stringify({ checked_at: new Date().toISOString(), reports }, null, 2));
  const failed = reports.some((r) => r.status === 'FAIL');
  if (failed) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
