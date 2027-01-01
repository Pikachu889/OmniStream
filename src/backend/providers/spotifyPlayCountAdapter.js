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
const POSITIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 2 * 60 * 1000;
const TRANSIENT_BACKOFF_BASE_MS = 30 * 1000;
const TRANSIENT_BACKOFF_JITTER_MS = 5 * 1000;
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

function attachPlayCountMeta(map, meta) {
  Object.defineProperty(map, 'meta', {
    value: meta,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return map;
}

function addCooldownJitter(baseMs) {
  const maxJitter = Math.min(10_000, Math.max(1_000, Math.floor(baseMs * 0.1)));
  return baseMs + Math.floor(Math.random() * maxJitter);
}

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

function getCacheRecord(trackId) {
  return playCountCache.get(trackId) || null;
}

function putCacheRecord(trackId, record) {
  playCountCache.put(trackId, record);
}

function resetSpotifyPlayCountCache() {
  playCountCache.clear();
  inFlightById.clear();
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

    const failOutcome = () => ({
      ok: false,
      rate_limited: false,
      retry_after_seconds: null,
      counts: {},
      errors: {},
      as_of: new Date(Date.now()).toISOString(),
    });

    let child;
    try {
      child = spawn(pythonBin, [SCRIPT_PATH, ...trackIds], {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildSanitizedEnv(),
        windowsHide: true,
      });
    } catch {
      resolve(failOutcome());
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
      finish(failOutcome());
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      terminateChild(child);
      finish(failOutcome());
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
      finish(failOutcome());
    });

    child.on('close', (code) => {
      if (overflowed || code !== 0) {
        finish(failOutcome());
        return;
      }
      const raw = Buffer.concat(stdoutChunks).toString('utf8').trim();
      if (!raw) {
        finish(failOutcome());
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish(failOutcome());
          return;
        }
        const asOf = typeof parsed.as_of === 'string' && parsed.as_of.trim()
          ? parsed.as_of.trim()
          : new Date(Date.now()).toISOString();
        const counts = parsed.counts && typeof parsed.counts === 'object' && !Array.isArray(parsed.counts)
          ? parsed.counts
          : {};
        const errors = parsed.errors && typeof parsed.errors === 'object' && !Array.isArray(parsed.errors)
          ? parsed.errors
          : {};
        const rawRetryAfter = parsed.retry_after_seconds;
        const retryAfterSeconds =
          rawRetryAfter !== undefined && rawRetryAfter !== null && typeof rawRetryAfter !== 'boolean'
          && Number.isFinite(Number(rawRetryAfter)) && Number(rawRetryAfter) > 0
            ? Math.ceil(Number(rawRetryAfter))
            : null;
        finish({
          ok: true,
          rate_limited: parsed.rate_limited === true,
          retry_after_seconds: retryAfterSeconds,
          counts,
          errors,
          as_of: asOf,
        });
      } catch {
        finish(failOutcome());
      }
    });
  });
}

async function fetchTrackPlayCounts(trackIds = [], options = {}) {
  const results = new Map();
  const missingIds = new Set();
  const failedIds = new Set();
  const rateLimitedIds = new Set();
  const statuses = new Map();

  if (!isConfigured()) {
    return attachPlayCountMeta(results, {
      ok: false,
      unconfigured: true,
      rateLimited: false,
      retryAfterSeconds: null,
      missingIds,
      failedIds,
      rateLimitedIds,
      statuses,
    });
  }

  const uniqueValidIds = [];
  const seen = new Set();
  for (const raw of Array.isArray(trackIds) ? trackIds : []) {
    const id = String(raw || '').trim();
    if (!SPOTIFY_TRACK_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    uniqueValidIds.push(id);
  }
  if (uniqueValidIds.length === 0) {
    return attachPlayCountMeta(results, {
      ok: true,
      rateLimited: false,
      retryAfterSeconds: null,
      missingIds,
      failedIds,
      rateLimitedIds,
      statuses,
    });
  }

  const now = Date.now();
  const waitPromises = [];
  const idsToSpawn = [];
  const priorLastGoodById = new Map();
  let batchRateLimited = false;
  let batchRetryAfterSeconds = null;
  let batchOk = true;

  for (const id of uniqueValidIds) {
    const record = getCacheRecord(id);
    if (record && now < record.expiresAt) {
      if (record.lastGood) {
        results.set(id, record.lastGood);
      }
      const effectiveStatus = record.status === 'fresh' ? 'cached' : record.status;
      const statusObj = {
        status: effectiveStatus,
        as_of: record.lastGood?.as_of || null,
        next_check_at: new Date(record.nextCheckAt).toISOString(),
      };
      if (effectiveStatus === 'rate_limited') {
        const remSec = Math.max(1, Math.ceil((record.nextCheckAt - now) / 1000));
        statusObj.retry_after_seconds = remSec;
        rateLimitedIds.add(id);
        batchRateLimited = true;
        batchRetryAfterSeconds = Math.max(batchRetryAfterSeconds || 0, remSec);
      } else if (effectiveStatus === 'unavailable') {
        missingIds.add(id);
      } else if (effectiveStatus === 'stale') {
        failedIds.add(id);
      }
      statuses.set(id, statusObj);
      continue;
    }

    const priorLastGood = record?.lastGood || null;

    if (inFlightById.has(id)) {
      waitPromises.push(
        inFlightById.get(id).then((resolved) => {
          if (resolved?.entry) results.set(id, resolved.entry);
          if (resolved?.statusObj) statuses.set(id, resolved.statusObj);
          if (resolved?.kind === 'missing') missingIds.add(id);
          else if (resolved?.kind === 'failed') {
            failedIds.add(id);
            batchOk = false;
          } else if (resolved?.kind === 'rate_limited') {
            rateLimitedIds.add(id);
            batchRateLimited = true;
            batchOk = false;
            if (resolved.statusObj?.retry_after_seconds) {
              batchRetryAfterSeconds = Math.max(batchRetryAfterSeconds || 0, resolved.statusObj.retry_after_seconds);
            }
          }
        })
      );
      continue;
    }

    if (now < cooldownUntil) {
      const remSec = Math.max(1, Math.ceil((cooldownUntil - now) / 1000));
      batchRateLimited = true;
      batchOk = false;
      batchRetryAfterSeconds = Math.max(batchRetryAfterSeconds || 0, remSec);
      rateLimitedIds.add(id);
      if (priorLastGood) results.set(id, priorLastGood);
      putCacheRecord(id, {
        lastGood: priorLastGood,
        status: 'rate_limited',
        expiresAt: cooldownUntil,
        nextCheckAt: cooldownUntil,
        retryAfterSeconds: remSec,
      });
      statuses.set(id, {
        status: 'rate_limited',
        as_of: priorLastGood?.as_of || null,
        next_check_at: new Date(cooldownUntil).toISOString(),
        retry_after_seconds: remSec,
      });
      continue;
    }

    if (idsToSpawn.length < MAX_BATCH_SIZE) {
      idsToSpawn.push(id);
      priorLastGoodById.set(id, priorLastGood);
    } else {
      const nextCheck = now + TRANSIENT_BACKOFF_BASE_MS;
      if (priorLastGood) results.set(id, priorLastGood);
      statuses.set(id, {
        status: priorLastGood ? 'stale' : 'unavailable',
        as_of: priorLastGood?.as_of || null,
        next_check_at: new Date(nextCheck).toISOString(),
      });
      failedIds.add(id);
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
        promise.then((resolved) => {
          if (resolved?.entry) results.set(id, resolved.entry);
          if (resolved?.statusObj) statuses.set(id, resolved.statusObj);
        })
      );
    }

    const batchWork = (async () => {
      let slotAcquired = false;
      try {
        await acquireSpawnSlot(options.signal);
        slotAcquired = true;
        const outcome = await runPythonBatch(idsToSpawn, options);
        const completedAt = Date.now();
        const errors = outcome.errors || {};
        const hasGlobalRuntimeFailure = Boolean(errors._runtime || errors._client);

        let batchCooldownEnd = cooldownUntil;
        let retryAfterSec = null;
        if (outcome.rate_limited) {
          const baseCooldownMs = outcome.retry_after_seconds != null
            ? Math.max(1, outcome.retry_after_seconds) * 1000
            : RATE_LIMIT_COOLDOWN_MS;
          const jitteredMs = addCooldownJitter(baseCooldownMs);
          batchCooldownEnd = Math.max(cooldownUntil, completedAt + jitteredMs);
          cooldownUntil = batchCooldownEnd;
          retryAfterSec = Math.max(1, Math.ceil((batchCooldownEnd - completedAt) / 1000));
          batchRateLimited = true;
          batchOk = false;
          batchRetryAfterSeconds = Math.max(batchRetryAfterSeconds || 0, retryAfterSec);
        }

        if (!outcome.ok || hasGlobalRuntimeFailure) {
          batchOk = false;
        }

        for (const id of idsToSpawn) {
          const priorLastGood = priorLastGoodById.get(id) || null;
          const rawVal = outcome.counts?.[id];
          const valStr = typeof rawVal === 'string'
            ? rawVal.trim()
            : (typeof rawVal === 'number' && Number.isInteger(rawVal) && rawVal >= 0 ? String(rawVal) : '');

          if (outcome.ok && valStr && /^\d+$/.test(valStr)) {
            const entry = {
              provider: PROVIDER,
              external_id: id,
              kind: 'plays',
              value: valStr,
              as_of: outcome.as_of,
            };
            const expiresAt = completedAt + POSITIVE_CACHE_TTL_MS;
            putCacheRecord(id, {
              lastGood: entry,
              status: 'fresh',
              expiresAt,
              nextCheckAt: expiresAt,
              retryAfterSeconds: null,
            });
            resolvers.get(id)({
              entry,
              kind: 'fresh',
              statusObj: {
                status: 'fresh',
                as_of: entry.as_of,
                next_check_at: new Date(expiresAt).toISOString(),
              },
            });
            continue;
          }

          const errCode = typeof errors[id] === 'string' ? errors[id] : null;
          if (outcome.rate_limited || errCode === 'rate_limited') {
            if (!retryAfterSec) {
              const jitteredMs = addCooldownJitter(RATE_LIMIT_COOLDOWN_MS);
              batchCooldownEnd = Math.max(cooldownUntil, completedAt + jitteredMs);
              cooldownUntil = batchCooldownEnd;
              retryAfterSec = Math.max(1, Math.ceil((batchCooldownEnd - completedAt) / 1000));
              batchRateLimited = true;
              batchOk = false;
              batchRetryAfterSeconds = Math.max(batchRetryAfterSeconds || 0, retryAfterSec);
            }
            rateLimitedIds.add(id);
            putCacheRecord(id, {
              lastGood: priorLastGood,
              status: 'rate_limited',
              expiresAt: batchCooldownEnd,
              nextCheckAt: batchCooldownEnd,
              retryAfterSeconds: retryAfterSec,
            });
            resolvers.get(id)({
              entry: priorLastGood,
              kind: 'rate_limited',
              statusObj: {
                status: 'rate_limited',
                as_of: priorLastGood?.as_of || null,
                next_check_at: new Date(batchCooldownEnd).toISOString(),
                retry_after_seconds: retryAfterSec,
              },
            });
            continue;
          }

          const isDeliberateMiss =
            outcome.ok
            && !hasGlobalRuntimeFailure
            && (errCode === 'not_found' || !errCode);

          if (isDeliberateMiss) {
            missingIds.add(id);
            const expiresAt = completedAt + NEGATIVE_CACHE_TTL_MS;
            putCacheRecord(id, {
              lastGood: null,
              status: 'unavailable',
              expiresAt,
              nextCheckAt: expiresAt,
              retryAfterSeconds: null,
            });
            resolvers.get(id)({
              entry: null,
              kind: 'missing',
              statusObj: {
                status: 'unavailable',
                as_of: null,
                next_check_at: new Date(expiresAt).toISOString(),
              },
            });
            continue;
          }

          // Transient failure: network_error, lookup_failed, timeout, non-zero exit, runtime/client error
          batchOk = false;
          failedIds.add(id);
          const backoffMs = TRANSIENT_BACKOFF_BASE_MS + Math.floor(Math.random() * TRANSIENT_BACKOFF_JITTER_MS);
          const nextCheckAt = completedAt + backoffMs;
          const status = priorLastGood ? 'stale' : 'unavailable';
          putCacheRecord(id, {
            lastGood: priorLastGood,
            status,
            expiresAt: nextCheckAt,
            nextCheckAt,
            retryAfterSeconds: null,
          });
          resolvers.get(id)({
            entry: priorLastGood,
            kind: 'failed',
            statusObj: {
              status,
              as_of: priorLastGood?.as_of || null,
              next_check_at: new Date(nextCheckAt).toISOString(),
            },
          });
        }
      } catch {
        batchOk = false;
        const failedAt = Date.now();
        const backoffMs = TRANSIENT_BACKOFF_BASE_MS + Math.floor(Math.random() * TRANSIENT_BACKOFF_JITTER_MS);
        const nextCheckAt = failedAt + backoffMs;
        for (const id of idsToSpawn) {
          const priorLastGood = priorLastGoodById.get(id) || null;
          failedIds.add(id);
          const status = priorLastGood ? 'stale' : 'unavailable';
          putCacheRecord(id, {
            lastGood: priorLastGood,
            status,
            expiresAt: nextCheckAt,
            nextCheckAt,
            retryAfterSeconds: null,
          });
          resolvers.get(id)({
            entry: priorLastGood,
            kind: 'failed',
            statusObj: {
              status,
              as_of: priorLastGood?.as_of || null,
              next_check_at: new Date(nextCheckAt).toISOString(),
            },
          });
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

  return attachPlayCountMeta(results, {
    ok: batchOk,
    rateLimited: batchRateLimited,
    retryAfterSeconds: batchRetryAfterSeconds,
    missingIds,
    failedIds,
    rateLimitedIds,
    statuses,
  });
}

module.exports = {
  provider: PROVIDER,
  MAX_BATCH_SIZE,
  MAX_CONCURRENT_SPAWNS,
  POSITIVE_CACHE_TTL_MS,
  NEGATIVE_CACHE_TTL_MS,
  TRANSIENT_BACKOFF_BASE_MS,
  RATE_LIMIT_COOLDOWN_MS,
  isConfigured,
  resolvePythonBinary,
  buildSanitizedEnv,
  fetchTrackPlayCounts,
  resetSpotifyPlayCountCache,
};
