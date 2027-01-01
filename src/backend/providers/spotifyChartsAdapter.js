const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { normalizeProviderTrack, normalizeArtworkUrl } = require('./baseAdapter');

const PROVIDER = 'Spotify';
const SCRIPT_PATH = path.resolve(__dirname, '../../../scripts/spotify_charts.py');
const DOCKER_VENV_PYTHON = '/opt/spotify-counts-venv/bin/python';
const SPOTIFY_TRACK_ID_RE = /^[A-Za-z0-9]{22}$/;

const DEFAULT_TIMEOUT_MS = 12_000;
const MIN_TIMEOUT_MS = 2_000;
const MAX_TIMEOUT_MS = 25_000;
const MAX_STDIO_BYTES = 256 * 1024;
const MAX_CONCURRENT_SPAWNS = 2;
const RATE_LIMIT_COOLDOWN_MS = 120 * 1000;
const MAX_ITEMS = 50;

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

const SUPPORTED_SCOPES = {
  'US:current': {
    chartKey: 'top-50-usa',
    defaultTitle: 'Top 50 - USA',
    sourceUrl: 'https://open.spotify.com/playlist/37i9dQZEVXbLRQDuF5jeBp',
  },
  'GLOBAL:current': {
    chartKey: 'top-50-global',
    defaultTitle: 'Top 50 - Global',
    sourceUrl: 'https://open.spotify.com/playlist/37i9dQZEVXbMDoHDwVN2tF',
  },
  'GLOBAL:weekly': {
    chartKey: 'top-songs-global',
    defaultTitle: 'Top Songs - Global',
    sourceUrl: 'https://open.spotify.com/playlist/37i9dQZEVXbNG2KDcFcKOF',
  },
};

let cooldownUntil = 0;
let activeSpawns = 0;
const spawnWaitQueue = [];

function isConfigured() {
  return String(process.env.SPOTIFY_CHARTS_ENABLED || '').trim().toLowerCase() === 'true';
}

function resolveChartScope(region, timeframe) {
  const r = String(region || '').trim().toUpperCase();
  const tf = String(timeframe || '').trim().toLowerCase();
  return SUPPORTED_SCOPES[`${r}:${tf}`] || null;
}

function getTimeoutMs(overrideMs) {
  const candidate = overrideMs != null ? Number(overrideMs) : Number(process.env.SPOTIFY_CHARTS_TIMEOUT_MS);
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

function isSafeSpotifyUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const parsed = new URL(value.trim());
    return (
      parsed.protocol === 'https:'
      && (parsed.hostname === 'open.spotify.com' || parsed.hostname === 'charts.spotify.com')
      && !parsed.username
      && !parsed.password
    );
  } catch {
    return false;
  }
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

function runChartPython(chartKey, { timeoutMs, signal } = {}) {
  return new Promise((resolve) => {
    const pythonBin = resolvePythonBinary();
    const effectiveTimeout = getTimeoutMs(timeoutMs);
    let settled = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks = [];
    let overflowed = false;

    const fail = (errorCode = 'lookup_failed', rateLimited = false) => ({
      ok: false,
      rate_limited: rateLimited,
      error: errorCode,
      title: null,
      source_url: null,
      as_of: new Date().toISOString(),
      items: [],
    });

    let child;
    try {
      child = spawn(pythonBin, [SCRIPT_PATH, chartKey], {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildSanitizedEnv(),
        windowsHide: true,
      });
    } catch {
      resolve(fail('spawn_failed'));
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
      finish(fail('aborted'));
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      terminateChild(child);
      finish(fail('timeout'));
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
      finish(fail('spawn_failed'));
    });

    child.on('close', (code) => {
      if (overflowed || code !== 0) {
        finish(fail(overflowed ? 'output_limit_exceeded' : 'process_failed'));
        return;
      }
      const raw = Buffer.concat(stdoutChunks).toString('utf8').trim();
      if (!raw) {
        finish(fail('empty_response'));
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          finish(fail('invalid_response'));
          return;
        }
        const retryAfter = Number.isInteger(parsed.retry_after_seconds) && parsed.retry_after_seconds > 0
          ? parsed.retry_after_seconds
          : null;
        finish({
          ok: parsed.ok === true,
          rate_limited: parsed.rate_limited === true,
          error: typeof parsed.error === 'string' ? parsed.error : null,
          ...(retryAfter !== null ? { retry_after_seconds: retryAfter } : {}),
          title: typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : null,
          source_url: typeof parsed.source_url === 'string' && isSafeSpotifyUrl(parsed.source_url)
            ? parsed.source_url.trim()
            : null,
          as_of: typeof parsed.as_of === 'string' && parsed.as_of.trim()
            ? parsed.as_of.trim()
            : new Date().toISOString(),
          items: Array.isArray(parsed.items) ? parsed.items : [],
        });
      } catch {
        finish(fail('invalid_response'));
      }
    });
  });
}

async function fetchSpotifyChart(region, timeframe, options = {}) {
  const scope = resolveChartScope(region, timeframe);
  if (!scope) {
    return {
      ok: false,
      unsupported: true,
      error: 'unsupported_scope',
      title: null,
      sourceUrl: 'https://charts.spotify.com/',
      asOf: new Date().toISOString(),
      items: [],
    };
  }

  if (!isConfigured()) {
    return {
      ok: false,
      unconfigured: true,
      error: 'unconfigured',
      title: scope.defaultTitle,
      sourceUrl: scope.sourceUrl,
      asOf: new Date().toISOString(),
      items: [],
    };
  }

  if (Date.now() < cooldownUntil) {
    const remainingSec = Math.max(1, Math.ceil((cooldownUntil - Date.now()) / 1000));
    return {
      ok: false,
      rateLimited: true,
      error: 'rate_limited',
      retry_after_seconds: remainingSec,
      title: scope.defaultTitle,
      sourceUrl: scope.sourceUrl,
      asOf: new Date().toISOString(),
      items: [],
    };
  }

  let slotAcquired = false;
  try {
    await acquireSpawnSlot(options.signal);
    slotAcquired = true;
    const outcome = await runChartPython(scope.chartKey, options);
    if (outcome.rate_limited) {
      const cooldownMs = outcome.retry_after_seconds
        ? Math.min(Math.max(outcome.retry_after_seconds * 1000, 10_000), 10 * 60 * 1000)
        : RATE_LIMIT_COOLDOWN_MS;
      cooldownUntil = Date.now() + cooldownMs;
    }
    if (!outcome.ok) {
      return {
        ok: false,
        rateLimited: outcome.rate_limited,
        error: outcome.error || 'lookup_failed',
        ...(outcome.retry_after_seconds ? { retry_after_seconds: outcome.retry_after_seconds } : {}),
        title: outcome.title || scope.defaultTitle,
        sourceUrl: outcome.source_url || scope.sourceUrl,
        asOf: outcome.as_of,
        items: [],
      };
    }

    const rawItems = outcome.items.slice(0, MAX_ITEMS);
    const items = [];
    for (const raw of rawItems) {
      const extId = String(raw?.external_id || '').trim();
      const title = String(raw?.title || '').trim();
      if (!SPOTIFY_TRACK_ID_RE.test(extId) || !title) continue;

      const canonicalUrl = isSafeSpotifyUrl(raw?.canonical_url)
        ? raw.canonical_url.trim()
        : `https://open.spotify.com/track/${extId}`;

      const track = {
        _kind: 'live',
        ...normalizeProviderTrack({
          provider: PROVIDER,
          external_id: extId,
          title,
          artists: Array.isArray(raw?.artists) ? raw.artists.map((a) => String(a || '').trim()).filter(Boolean) : [],
          album_title: raw?.album_title ? String(raw.album_title).trim() : null,
          duration_ms: Number.isFinite(Number(raw?.duration_ms)) ? Math.max(0, Number(raw.duration_ms)) : 0,
          isrc: null,
          artwork_url: normalizeArtworkUrl(raw?.artwork_url),
          canonical_url: canonicalUrl,
          embed_url: `https://open.spotify.com/embed/track/${extId}`,
          playable: raw?.playable !== false,
          checked_at: outcome.as_of,
        }),
      };

      const parsePositiveRank = (val) => {
        if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
        const parsed = Number(val);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      };
      const rawRank = parsePositiveRank(raw?.rank);
      const rawPos = parsePositiveRank(raw?.position);
      const rank = rawRank ?? rawPos ?? null;

      const rawDeltaSource = raw?.rankDelta !== undefined ? raw.rankDelta : raw?.rank_delta;
      const hasPublishedDelta =
        rawDeltaSource !== undefined
        && rawDeltaSource !== null
        && rawDeltaSource !== ''
        && typeof rawDeltaSource !== 'boolean'
        && Number.isFinite(Number(rawDeltaSource));

      const item = {
        rank,
        ...(rawPos !== null ? { position: rawPos } : {}),
        ...(hasPublishedDelta ? { rankDelta: Number(rawDeltaSource) } : {}),
        track,
      };

      const rawCount = raw?.play_count;
      const countStr = typeof rawCount === 'string'
        ? rawCount.trim()
        : (typeof rawCount === 'number' && Number.isInteger(rawCount) && rawCount >= 0 ? String(rawCount) : '');
      if (countStr && /^\d+$/.test(countStr)) {
        item.counts = { streams: countStr };
      }

      items.push(item);
    }

    if (rawItems.length > 0 && items.length === 0) {
      return {
        ok: false,
        error: 'invalid_chart_rows',
        title: outcome.title || scope.defaultTitle,
        sourceUrl: outcome.source_url || scope.sourceUrl,
        asOf: outcome.as_of,
        items: [],
      };
    }

    return {
      ok: true,
      title: outcome.title || scope.defaultTitle,
      sourceUrl: outcome.source_url || scope.sourceUrl,
      asOf: outcome.as_of,
      items,
    };
  } catch {
    return {
      ok: false,
      error: 'lookup_failed',
      title: scope.defaultTitle,
      sourceUrl: scope.sourceUrl,
      asOf: new Date().toISOString(),
      items: [],
    };
  } finally {
    if (slotAcquired) releaseSpawnSlot();
  }
}

function resetSpotifyChartsState() {
  cooldownUntil = 0;
}

module.exports = {
  provider: PROVIDER,
  SUPPORTED_SCOPES,
  MAX_STDIO_BYTES,
  RATE_LIMIT_COOLDOWN_MS,
  isConfigured,
  resolveChartScope,
  resolvePythonBinary,
  buildSanitizedEnv,
  fetchSpotifyChart,
  resetSpotifyChartsState,
};
