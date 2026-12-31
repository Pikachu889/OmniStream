const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { LRUCache } = require('../../dsa');

const PROVIDER = 'Spotify';
const SCRIPT_PATH = path.resolve(__dirname, '../../../scripts/spotify_play_counts.py');
const DOCKER_VENV_PYTHON = '/opt/spotify-counts-venv/bin/python';
const SPOTIFY_TRACK_ID_RE = /^[A-Za-z0-9]{22}$/;

const DEFAULT_TIMEOUT_MS = 8_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 20_000;
const MAX_BATCH_SIZE = 15;
const MAX_STDIO_BYTES = 64 * 1024;
const MAX_CONCURRENT_SPAWNS = 2;
const POSITIVE_CACHE_TTL_MS = 15 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 2 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 120 * 1000;

const ALLOWED_ENV_KEYS = [
  'PATH',
  'SystemRoot',
  'WINDIR',
  'TEMP',
  'TMP',
  'HOME',
  'LANG',
  'LC_ALL',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
];

const playCountCache = new LRUCache(500);
const inFlightById = new Map();
let cooldownUntil = 0;
let activeSpawns = 0;
const spawnWaitQueue = [];

function isConfigured() {
  const raw = String(process.env.SPOTIFY_SCRAPER_ENABLED || '').trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

function getTimeoutMs(overrideMs) {
  const candidate = overrideMs != null ? Number(overrideMs) : Number(process.env.SPOTIFY_SCRAPER_TIMEOUT_MS);
  if (!Number.isFinite(candidate) || candidate <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(candidate), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
}

function resolvePythonBinary() {
  const explicit = String(process.env.SPOTIFY_SCRAPER_PYTHON || '').trim();
  if (explicit) return explicit;

  if (process.platform !== 'win32' && fs.existsSync(DOCKER_VENV_PYTHON)) {
    return DOCKER_VENV_PYTHON;
  }

  const localVenvPython = process.platform === 'win32'
    ? path.resolve(__dirname, '../../../.venv-spotify-counts/Scripts/python.exe')
    : path.resolve(__dirname, '../../../.venv-spotify-counts/bin/python');
  if (fs.existsSync(localVenvPython)) {
    return localVenvPython;
  }

  return process.platform === 'win32' ? 'python' : 'python3';
}

function buildSanitizedEnv(sourceEnv = process.env) {
  const env = {
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
  };
  for (const key of ALLOWED_ENV_KEYS) {
    const value = sourceEnv[key];
    if (typeof value === 'string' && value.length > 0) {
      env[key] = value;
    }
  }
  return env;
}

function getCachedEntry(trackId) {
  const entry = playCountCache.get(trackId);
  if (!entry) return undefined;
  if (Date.now() >= entry.expiresAt) {
    playCountCache.delete(trackId);
    return undefined;
  }
  return entry.value;
}

function putCachedEntry(trackId, value, ttlMs) {
  playCountCache.put(trackId, {
    value: value || null,
    expiresAt: Date.now() + ttlMs,
  });
}

function resetSpotifyPlayCountCache() {
  playCountCache.clear();
  cooldownUntil = 0;
}

function acquireSpawnSlot(signal) {
  if (activeSpawns < MAX_CONCURRENT_SPAWNS) {
    activeSpawns += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const waiter = {
      resolve: () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      },
    };
    const onAbort = () => {
      const idx = spawnWaitQueue.indexOf(waiter);
      if (idx !== -1) spawnWaitQueue.splice(idx, 1);
      reject(new Error('aborted'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    spawnWaitQueue.push(waiter);
  });
}

function releaseSpawnSlot() {
  if (spawnWaitQueue.length > 0) {
    const next = spawnWaitQueue.shift();
    next.resolve();
  } else {
    activeSpawns = Math.max(0, activeSpawns - 1);
  }
}

function terminateChild(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore kill race
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill race
      }
    }
  }, 500);
  if (typeof killTimer.unref === 'function') killTimer.unref();
}

function runPythonBatch(trackIds, { timeoutMs, signal } = {}) {
  return new Promise((resolve) => {
    const pythonBin = resolvePythonBinary();
    const effectiveTimeout = getTimeoutMs(timeoutMs);
    let settled = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks = [];
    let overflowed = false;

    let child;
    try {
      child = spawn(pythonBin, [SCRIPT_PATH, ...trackIds], {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildSanitizedEnv(),
        windowsHide: true,
      });
    } catch {
      resolve({ ok: false, rate_limited: false, counts: {}, as_of: new Date().toISOString() });
      return;
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      terminateChild(child);
      finish({ ok: false, rate_limited: false, counts: {}, as_of: new Date().toISOString() });
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      terminateChild(child);
      finish({ ok: false, rate_limited: false, counts: {}, as_of: new Date().toISOString() });
    }, effectiveTimeout);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDIO_BYTES) {
        overflowed = true;
        terminateChild(child);
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_STDIO_BYTES) {
        overflowed = true;
        terminateChild(child);
      }
    });

    child.on('error', () => {
      finish({ ok: false, rate_limited: false, counts: {}, as_of: new Date().toISOString() });
    });

    child.on('close', (code) => {
      if (overflowed || code !== 0) {
        finish({ ok: false, rate_limited: false, counts: {}, as_of: new Date().toISOString() });
        return;
      }
      const raw = Buffer.concat(stdoutChunks).toString('utf8').trim();
      if (!raw) {
        finish({ ok: false, rate_limited: false, counts: {}, as_of: new Date().toISOString() });
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish({ ok: false, rate_limited: false, counts: {}, as_of: new Date().toISOString() });
          return;
        }
        const asOf = typeof parsed.as_of === 'string' && parsed.as_of.trim()
          ? parsed.as_of.trim()
          : new Date().toISOString();
        const counts = parsed.counts && typeof parsed.counts === 'object' && !Array.isArray(parsed.counts)
          ? parsed.counts
          : {};
        finish({
          ok: true,
          rate_limited: parsed.rate_limited === true,
          counts,
          as_of: asOf,
        });
      } catch {
        finish({ ok: false, rate_limited: false, counts: {}, as_of: new Date().toISOString() });
      }
    });
  });
}

async function fetchTrackPlayCounts(trackIds = [], options = {}) {
  const results = new Map();
  if (!isConfigured()) return results;

  const uniqueValidIds = [];
  const seen = new Set();
  for (const raw of Array.isArray(trackIds) ? trackIds : []) {
    const id = String(raw || '').trim();
    if (!SPOTIFY_TRACK_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    uniqueValidIds.push(id);
  }
  if (uniqueValidIds.length === 0) return results;

  const waitPromises = [];
  const idsToSpawn = [];

  for (const id of uniqueValidIds) {
    const cached = getCachedEntry(id);
    if (cached !== undefined) {
      if (cached) results.set(id, cached);
      continue;
    }
    if (inFlightById.has(id)) {
      waitPromises.push(
        inFlightById.get(id).then((entry) => {
          if (entry) results.set(id, entry);
        })
      );
      continue;
    }
    if (Date.now() < cooldownUntil) {
      continue;
    }
    if (idsToSpawn.length < MAX_BATCH_SIZE) {
      idsToSpawn.push(id);
    }
  }

  if (idsToSpawn.length > 0) {
    const resolvers = new Map();
    for (const id of idsToSpawn) {
      let resolveEntry;
      const promise = new Promise((resolve) => {
        resolveEntry = resolve;
      });
      inFlightById.set(id, promise);
      resolvers.set(id, resolveEntry);
      waitPromises.push(
        promise.then((entry) => {
          if (entry) results.set(id, entry);
        })
      );
    }

    const batchWork = (async () => {
      let slotAcquired = false;
      try {
        await acquireSpawnSlot(options.signal);
        slotAcquired = true;
        const outcome = await runPythonBatch(idsToSpawn, options);
        if (outcome.rate_limited) {
          cooldownUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS;
        }
        for (const id of idsToSpawn) {
          const rawVal = outcome.counts?.[id];
          const valStr = typeof rawVal === 'string'
            ? rawVal.trim()
            : (typeof rawVal === 'number' && Number.isInteger(rawVal) && rawVal >= 0 ? String(rawVal) : '');
          if (valStr && /^\d+$/.test(valStr)) {
            const entry = {
              provider: PROVIDER,
              external_id: id,
              kind: 'plays',
              value: valStr,
              as_of: outcome.as_of,
            };
            putCachedEntry(id, entry, POSITIVE_CACHE_TTL_MS);
            resolvers.get(id)(entry);
          } else {
            if (!outcome.rate_limited) {
              putCachedEntry(id, null, NEGATIVE_CACHE_TTL_MS);
            }
            resolvers.get(id)(null);
          }
        }
      } catch {
        for (const id of idsToSpawn) {
          resolvers.get(id)(null);
        }
      } finally {
        for (const id of idsToSpawn) {
          inFlightById.delete(id);
        }
        if (slotAcquired) releaseSpawnSlot();
      }
    })();

    waitPromises.push(batchWork);
  }

  if (waitPromises.length > 0) {
    await Promise.allSettled(waitPromises);
  }

  return results;
}

module.exports = {
  provider: PROVIDER,
  MAX_BATCH_SIZE,
  POSITIVE_CACHE_TTL_MS,
  NEGATIVE_CACHE_TTL_MS,
  RATE_LIMIT_COOLDOWN_MS,
  isConfigured,
  resolvePythonBinary,
  buildSanitizedEnv,
  fetchTrackPlayCounts,
  resetSpotifyPlayCountCache,
};
