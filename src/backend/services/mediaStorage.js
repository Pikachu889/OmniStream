const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');

const ALLOWED_MIME_TYPES = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/flac': '.flac',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
};

function getStorageBackend() {
  return (process.env.STORAGE_BACKEND || 'local').trim().toLowerCase();
}

function getMediaDir() {
  const configured = process.env.MEDIA_STORAGE_DIR || path.resolve(process.cwd(), 'storage', 'media');
  return path.resolve(configured);
}

function getS3Config() {
  const bucket = (process.env.S3_BUCKET || '').trim();
  const region = (process.env.S3_REGION || 'us-east-1').trim();
  const endpoint = (process.env.S3_ENDPOINT || '').trim().replace(/\/$/, '');
  const accessKeyId = (process.env.S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.S3_SECRET_ACCESS_KEY || '').trim();
  return { bucket, region, endpoint, accessKeyId, secretAccessKey };
}

function assertPersistentStorageConfigured() {
  const backend = getStorageBackend();
  if (process.env.VERCEL && backend !== 's3') {
    throw new Error(
      'Ephemeral serverless filesystem cannot persist local uploads; configure STORAGE_BACKEND=s3'
    );
  }
  if (backend === 's3') {
    const cfg = getS3Config();
    if (!cfg.bucket || !cfg.accessKeyId || !cfg.secretAccessKey) {
      throw new Error('S3 storage requires S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY');
    }
  }
}

function getMaxUploadBytes() {
  return Number(process.env.MAX_UPLOAD_BYTES || 26214400); // 25 MB
}

function getUserQuotaBytes() {
  return Number(process.env.USER_UPLOAD_QUOTA_BYTES || 104857600); // 100 MB
}

function isAllowedMimeType(mime) {
  const base = String(mime || '').split(';')[0].trim().toLowerCase();
  return Boolean(ALLOWED_MIME_TYPES[base]);
}

function resolveSafePath(storageKey) {
  const baseDir = getMediaDir();
  const safeName = path.basename(String(storageKey || ''));
  if (!safeName || safeName !== storageKey) {
    throw new Error('Invalid storage key');
  }
  return path.join(baseDir, safeName);
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function signS3Request({ method, url, headers = {}, payload = '' }) {
  const { region, accessKeyId, secretAccessKey } = getS3Config();
  const parsed = new URL(url);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(payload);

  const canonicalHeadersObj = { host: parsed.host };
  for (const [k, v] of Object.entries(headers)) {
    canonicalHeadersObj[k.toLowerCase()] = String(v ?? '').trim();
  }
  canonicalHeadersObj['x-amz-content-sha256'] = payloadHash;
  canonicalHeadersObj['x-amz-date'] = amzDate;
  const sortedKeys = Object.keys(canonicalHeadersObj).sort();
  const canonicalHeaders = sortedKeys
    .map((k) => `${k}:${canonicalHeadersObj[k]}\n`)
    .join('');
  const signedHeaders = sortedKeys.join(';');

  const canonicalRequest = [
    method.toUpperCase(),
    parsed.pathname,
    parsed.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return {
    ...headers,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function getS3ObjectUrl(storageKey) {
  const { bucket, region, endpoint } = getS3Config();
  const safeName = encodeURIComponent(path.basename(String(storageKey || '')));
  if (endpoint) {
    // S3-compatible services (MinIO, Cloudflare R2, etc.) commonly use path-style URLs
    return `${endpoint}/${encodeURIComponent(bucket)}/${safeName}`;
  }
  // AWS S3 requires virtual-hosted style for buckets created after Sep 2020
  return `https://${bucket}.s3.${region}.amazonaws.com/${safeName}`;
}

function getS3ListUrl(continuationToken = null) {
  const { bucket, region, endpoint } = getS3Config();
  const base = endpoint
    ? `${endpoint}/${encodeURIComponent(bucket)}`
    : `https://${bucket}.s3.${region}.amazonaws.com`;
  const params = new URLSearchParams({ 'list-type': '2', 'max-keys': '1000' });
  if (continuationToken) params.set('continuation-token', continuationToken);
  return `${base}?${params.toString()}`;
}

// Lists every object key in the bucket via S3 ListObjectsV2 (paginated).
async function listS3ObjectKeys() {
  const keys = [];
  let token = null;
  do {
    const url = getS3ListUrl(token);
    const headers = signS3Request({ method: 'GET', url });
    const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      throw new Error(`S3 list failed (${res.status})`);
    }
    const xml = await res.text();
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) {
      keys.push(m[1]);
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    const nextToken = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/);
    token = truncated && nextToken ? nextToken[1] : null;
  } while (token);
  return keys;
}

// Non-secret storage status for health checks and startup logs
function getStorageStatus() {
  const backend = getStorageBackend();
  if (backend === 's3') {
    const cfg = getS3Config();
    return {
      backend,
      configured: Boolean(cfg.bucket && cfg.accessKeyId && cfg.secretAccessKey),
      bucket: cfg.bucket || null,
      region: cfg.region,
      endpoint: cfg.endpoint || 'aws',
    };
  }
  return { backend, configured: true, dir: getMediaDir() };
}

async function ensureMediaDir() {
  assertPersistentStorageConfigured();
  if (getStorageBackend() === 'local') {
    await fs.promises.mkdir(getMediaDir(), { recursive: true });
  }
}

async function writeMediaFile(buffer, mimeType) {
  assertPersistentStorageConfigured();
  const baseMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const ext = ALLOWED_MIME_TYPES[baseMime];
  if (!ext) {
    throw new Error('Unsupported audio MIME type');
  }
  const storageKey = `${crypto.randomUUID()}${ext}`;

  if (getStorageBackend() === 's3') {
    const url = getS3ObjectUrl(storageKey);
    const headers = signS3Request({
      method: 'PUT',
      url,
      headers: { 'content-type': baseMime },
      payload: buffer,
    });
    const res = await fetch(url, {
      method: 'PUT',
      headers,
      body: buffer,
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`S3 upload failed (${res.status})`);
    }
    return { storageKey, mimeType: baseMime, sizeBytes: buffer.length };
  }

  await ensureMediaDir();
  const fullPath = resolveSafePath(storageKey);
  await fs.promises.writeFile(fullPath, buffer);
  return { storageKey, mimeType: baseMime, sizeBytes: buffer.length };
}

async function deleteMediaFile(storageKey) {
  assertPersistentStorageConfigured();
  if (getStorageBackend() === 's3') {
    const url = getS3ObjectUrl(storageKey);
    const headers = signS3Request({ method: 'DELETE', url });
    const res = await fetch(url, { method: 'DELETE', headers, signal: AbortSignal.timeout(8000) });
    return res.ok || res.status === 404;
  }

  try {
    const fullPath = resolveSafePath(storageKey);
    await fs.promises.unlink(fullPath);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

async function statMediaFile(storageKey) {
  assertPersistentStorageConfigured();
  if (getStorageBackend() === 's3') {
    const url = getS3ObjectUrl(storageKey);
    const headers = signS3Request({ method: 'HEAD', url });
    const res = await fetch(url, { method: 'HEAD', headers, signal: AbortSignal.timeout(8000) });
    if (!res.ok) {
      const err = new Error('S3 object not found');
      err.code = 'ENOENT';
      throw err;
    }
    return { size: Number(res.headers.get('content-length') || 0) };
  }

  const fullPath = resolveSafePath(storageKey);
  return fs.promises.stat(fullPath);
}

async function openMediaReadStream(storageKey, options = {}) {
  assertPersistentStorageConfigured();
  if (getStorageBackend() === 's3') {
    const url = getS3ObjectUrl(storageKey);
    const extra = {};
    if (options.start !== undefined && options.end !== undefined) {
      extra.range = `bytes=${options.start}-${options.end}`;
    }
    const headers = signS3Request({ method: 'GET', url, headers: extra });
    const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok || !res.body) {
      throw new Error(`S3 stream failed (${res.status})`);
    }
    return Readable.fromWeb(res.body);
  }

  const fullPath = resolveSafePath(storageKey);
  return fs.createReadStream(fullPath, options);
}

async function cleanupOrphanFiles(knownKeys) {
  assertPersistentStorageConfigured();
  if (getStorageBackend() === 's3') {
    const remoteKeys = await listS3ObjectKeys();
    let removed = 0;
    for (const key of remoteKeys) {
      if (!knownKeys.has(key)) {
        const ok = await deleteMediaFile(key);
        if (ok) removed += 1;
      }
    }
    return removed;
  }
  await ensureMediaDir();
  const files = await fs.promises.readdir(getMediaDir());
  let removed = 0;
  for (const file of files) {
    if (!knownKeys.has(file)) {
      await deleteMediaFile(file);
      removed += 1;
    }
  }
  return removed;
}

module.exports = {
  ALLOWED_MIME_TYPES,
  getMediaDir,
  getStorageBackend,
  assertPersistentStorageConfigured,
  getMaxUploadBytes,
  getUserQuotaBytes,
  isAllowedMimeType,
  writeMediaFile,
  deleteMediaFile,
  statMediaFile,
  openMediaReadStream,
  cleanupOrphanFiles,
  getStorageStatus,
};
