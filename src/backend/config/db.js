const mysql = require('mysql2/promise');

let pool = null;

// Builds mysql2 connection options from environment variables.
// TLS modes:
//   DB_SSL=true                     -> TLS with full certificate verification (default for managed MySQL)
//   DB_SSL_CA=/path/to/ca.pem       -> TLS verifying against a managed-CA bundle (e.g. AWS RDS, Aiven)
//   DB_SSL_REJECT_UNAUTHORIZED=false -> disables cert verification (dev/self-signed only, never production)
function buildConnectionOptions(env = process.env) {
  const useSsl = String(env.DB_SSL || '').toLowerCase() === 'true';
  const sslCaPath = String(env.DB_SSL_CA || '').trim();
  const rejectUnauthorized = String(env.DB_SSL_REJECT_UNAUTHORIZED || 'true').toLowerCase() !== 'false';

  const options = {
    host: env.DB_HOST || 'localhost',
    port: Number(env.DB_PORT || 3306),
    user: env.DB_USER || 'root',
    password: env.DB_PASSWORD || '',
    database: env.DB_NAME || 'omnistream',
  };

  if (useSsl || sslCaPath) {
    options.ssl = { rejectUnauthorized };
    if (sslCaPath) {
      // Lazy require so tests can exercise config building without fs side effects
      options.ssl.ca = require('fs').readFileSync(sslCaPath);
    }
  }
  return options;
}

function getPool() {
  if (!pool) {
    pool = mysql.createPool({
      ...buildConnectionOptions(),
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
      namedPlaceholders: false,
    });
  }
  return pool;
}

function setPool(customPool) {
  pool = customPool;
}

async function query(sql, params = []) {
  const [rows] = await getPool().execute(sql, params);
  return rows;
}

// Connectivity diagnostics for /api/health and startup logs. Never returns secrets.
async function diagnose() {
  const [rows] = await getPool().query('SELECT VERSION() AS version');
  const opts = buildConnectionOptions();
  return {
    connected: true,
    version: rows[0]?.version || null,
    host: opts.host,
    port: opts.port,
    database: opts.database,
    ssl: Boolean(opts.ssl),
    ssl_verified: opts.ssl ? opts.ssl.rejectUnauthorized !== false : false,
  };
}

module.exports = { getPool, setPool, query, diagnose, buildConnectionOptions };
