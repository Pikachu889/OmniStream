require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const { buildConnectionOptions } = require('../src/backend/config/db');

const SQL_FILES = [
  'db/01_schema.sql',
  'db/02_triggers_procedures.sql',
  'db/03_seed.sql',
  'db/04_provenance_and_matching.sql',
  'db/05_curated_cc_seed.sql',
  'db/06_local_uploads.sql',
  'db/07_jobs_idempotency_audit.sql',
  'db/08_user_import_sources.sql',
  'db/09_account_features.sql',
  'db/10_track_artwork.sql',
  'db/11_oauth_pkce_states.sql',
];

function splitDelimiterStatements(sqlText) {
  const lines = sqlText.split(/\r?\n/);
  let delimiter = ';';
  let buffer = [];
  const statements = [];

  for (const line of lines) {
    const trimmed = line.trim();
    const delimMatch = trimmed.match(/^DELIMITER\s+(\S+)$/i);
    if (delimMatch) {
      if (buffer.length > 0) {
        const joined = buffer.join('\n').trim();
        if (joined) statements.push(joined);
        buffer = [];
      }
      delimiter = delimMatch[1];
      continue;
    }

    buffer.push(line);
    if (trimmed.endsWith(delimiter)) {
      const joined = buffer.join('\n').trim();
      const withoutDelim = joined.slice(0, joined.length - delimiter.length).trim();
      if (withoutDelim) statements.push(withoutDelim);
      buffer = [];
    }
  }

  const remainder = buffer.join('\n').trim();
  if (remainder) statements.push(remainder);
  return statements;
}

async function main() {
  const conn = await mysql.createConnection({
    ...buildConnectionOptions(),
    multipleStatements: true,
  });

  try {
    for (const relPath of SQL_FILES) {
      const fullPath = path.resolve(__dirname, '..', relPath);
      const rawSql = fs.readFileSync(fullPath, 'utf8');
      const stmts = splitDelimiterStatements(rawSql);
      console.log(`Executing ${relPath} (${stmts.length} statement blocks)...`);
      for (const stmt of stmts) {
        await conn.query(stmt);
      }
    }
    console.log('OmniStream database reset and reseed complete.');
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error('Reseed failed:', err.message);
  process.exit(1);
});
