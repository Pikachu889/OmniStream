const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const read = (relPath) => fs.readFileSync(path.join(root, relPath), 'utf8');

test('Phase 20: .env.example documents new lyrics, credits, and charts configuration without real values', () => {
  const env = read('.env.example');
  const requiredKeys = [
    'MUSICBRAINZ_CONTACT',
    'LRCLIB_APP_ID',
    'LRCLIB_API_KEY',
    'GENIUS_CLIENT_ACCESS_TOKEN',
    'GENIUS_CLIENT_SECRET',
    'GENIUS_LYRICS_ENABLED',
    'SPOTIFY_CHARTS_ENABLED',
    'SPOTIFY_SCRAPER_PYTHON',
  ];
  for (const key of requiredKeys) {
    assert.match(env, new RegExp(`^${key}=`, 'm'), `${key} must be documented`);
  }
  assert.match(env, /^MUSICBRAINZ_CONTACT=you@example\.com/m);
  assert.match(env, /^GENIUS_LYRICS_ENABLED=false/m);
  assert.match(env, /^SPOTIFY_CHARTS_ENABLED=false/m);
  assert.match(env, /^# SPOTIFY_CHARTS_TIMEOUT_MS=12000/m);
  assert.match(env, /# Optional OAuth-reserved Genius secret[^\r\n]*\r?\nGENIUS_CLIENT_SECRET=\r?\n/);
  assert.doesNotMatch(env, /GENIUS_CLIENT_ACCESS_TOKEN=[A-Za-z0-9]{20,}/);
  assert.doesNotMatch(env, /LRCLIB_API_KEY=[A-Za-z0-9]{20,}/);
});

test('Phase 20: deployment docs explain opt-in gates, credential hygiene, migration, and Render pre-deploy', () => {
  const docs = read('docs/DEPLOYMENT.md');
  for (const phrase of [
    'GENIUS_LYRICS_ENABLED',
    'GENIUS_CLIENT_SECRET',
    'LRCLIB_APP_ID',
    'SPOTIFY_CHARTS_ENABLED',
    'SPOTIFY_CHARTS_TIMEOUT_MS',
    'db/19_playback_feedback.sql',
    'Pre-Deploy Command',
    'INTERVAL 90 DAY',
    'Never expose any provider credential in `VITE_*`',
  ]) {
    assert.ok(docs.includes(phrase), `deployment docs must mention ${phrase}`);
  }
  assert.match(docs, /link_only/);
  assert.match(docs, /Full lyrics text is never persisted/);
});

test('Phase 20: migration 19 is registered and defines idempotent, bounded feedback storage', () => {
  const migrations = read('scripts/migrate-db.js');
  assert.match(migrations, /'db\/19_playback_feedback\.sql'/);
  assert.match(migrations, /CREATE TABLE IF NOT EXISTS Schema_Migrations/i);

  const sql = read('db/19_playback_feedback.sql');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS Playback_Feedback/i);
  assert.match(sql, /outcome ENUM\('skipped', 'completed'\) NOT NULL/i);
  assert.match(sql, /UNIQUE KEY uq_feedback_user_occurrence \(user_id, occurrence_id\)/i);
  assert.match(sql, /FOREIGN KEY \(user_id\) REFERENCES Users\(user_id\)[\s\S]*?ON DELETE CASCADE/i);
  assert.match(sql, /FOREIGN KEY \(master_track_id\) REFERENCES Master_Tracks\(master_track_id\)[\s\S]*?ON DELETE SET NULL/i);
  assert.match(sql, /CHECK \(measured_seconds <= 86400\)/i);
  assert.match(sql, /CHECK \(duration_seconds <= 86400\)/i);
  assert.match(sql, /INDEX idx_feedback_user_created/i);
});

test('Phase 20: package.json keeps genius-lyrics pinned and registers all Phase 20 suites', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.dependencies['genius-lyrics'], '4.4.7', 'genius-lyrics must remain exact-version pinned');
  assert.equal(pkg.overrides?.['genius-lyrics'], undefined, 'no fake override may mask a non-pinned dependency');

  const backendSuites = [
    'tests/backend/phase20_credits.test.js',
    'tests/backend/phase20_lyrics.test.js',
    'tests/backend/phase20_feedback_recommendations.test.js',
    'tests/backend/phase20_charts.test.js',
    'tests/backend/phase20_deployment_config.test.js',
  ];
  const clientSuites = [
    'client/tests/phase20_queue.test.mjs',
    'client/tests/phase20_feedback.test.mjs',
    'client/tests/phase20_playback_ownership.test.mjs',
    'client/tests/phase20_track_identity.test.mjs',
  ];
  for (const suite of backendSuites) {
    assert.ok(pkg.scripts.test.includes(suite), `test must include ${suite}`);
    assert.ok(pkg.scripts['test:api'].includes(suite), `test:api must include ${suite}`);
    assert.ok(!pkg.scripts['test:client'].includes(suite), `test:client must not include ${suite}`);
  }
  for (const suite of clientSuites) {
    assert.ok(pkg.scripts.test.includes(suite), `test must include ${suite}`);
    assert.ok(pkg.scripts['test:client'].includes(suite), `test:client must include ${suite}`);
    assert.ok(!pkg.scripts['test:api'].includes(suite), `test:api must not include ${suite}`);
  }
});
