const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { buildConnectionOptions } = require('../src/backend/config/db');

const MIGRATIONS = [
  'db/04_provenance_and_matching.sql',
  'db/05_curated_cc_seed.sql',
  'db/06_local_uploads.sql',
  'db/07_jobs_idempotency_audit.sql',
  'db/08_user_import_sources.sql',
  'db/09_account_features.sql',
  'db/10_track_artwork.sql',
  'db/11_oauth_pkce_states.sql',
  'db/12_security_interests_metadata.sql',
  'db/13_login_otp.sql',
  'db/14_track_genre_backfill.sql',
  'db/15_profile_password_recovery.sql',
  'db/16_email_change.sql',
  'db/17_playback_likes_sync.sql',
  'db/18_listening_history_lookup.sql',
  'db/19_playback_feedback.sql',
  'db/20_listening_atlas_milestones.sql',
  'db/21_track_genre_provider.sql',
  'db/22_milestone_play_evidence.sql',
];

async function main() {
  require('dotenv').config();
  const conn = await mysql.createConnection({
    ...buildConnectionOptions(),
    multipleStatements: true,
  });

  try {
    await conn.query(`
      CREATE TABLE IF NOT EXISTS Schema_Migrations (
        migration_name VARCHAR(255) PRIMARY KEY,
        applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    const [appliedRows] = await conn.query('SELECT migration_name FROM Schema_Migrations');
    const applied = new Set(appliedRows.map((r) => r.migration_name));

    for (const relPath of MIGRATIONS) {
      if (applied.has(relPath)) {
        console.log(`Skipping already-applied migration: ${relPath}`);
        continue;
      }
      const sql = fs.readFileSync(path.resolve(__dirname, '..', relPath), 'utf8');
      console.log(`Applying migration: ${relPath}...`);
      await conn.query(sql);
      await conn.query('INSERT INTO Schema_Migrations (migration_name) VALUES (?)', [relPath]);
    }
    console.log('Migrations up to date.');
  } finally {
    await conn.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Migration failed:', err.message);
    process.exitCode = 1;
  });
}
