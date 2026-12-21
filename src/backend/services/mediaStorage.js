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
const AVATAR_IMAGE_TYPES = {
  'image/jpeg': { ext: '.jpg', signature: validJpeg },
  'image/png': { ext: '.png', signature: validPng },
  'image/webp': { ext: '.webp', signature: validWebp },
};
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const MAX_AVATAR_DIMENSION = 8192;
const MAX_AVATAR_PIXELS = 16_777_216;

function validAvatarDimensions(width, height) {
  return width > 0 && height > 0 &&
    width <= MAX_AVATAR_DIMENSION &&
    height <= MAX_AVATAR_DIMENSION &&
    width * height <= MAX_AVATAR_PIXELS;
}

function validPng(buffer) {
  if (
    buffer.length < 45 ||
    !buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    buffer.readUInt32BE(8) !== 13 ||
    buffer.toString('ascii', 12, 16) !== 'IHDR' ||
    buffer.toString('ascii', buffer.length - 8, buffer.length - 4) !== 'IEND' ||
    buffer.readUInt32BE(buffer.length - 12) !== 0
  ) return false;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return validAvatarDimensions(width, height);
}

function validJpeg(buffer) {
  if (buffer.length < 16 || buffer[0] !== 0xff || buffer[1] !== 0xd8 || buffer.at(-2) !== 0xff || buffer.at(-1) !== 0xd9) {
    return false;
  }
  let offset = 2;
  while (offset + 4 < buffer.length - 2) {
    if (buffer[offset] !== 0xff) return false;
    while (buffer[offset] === 0xff) offset += 1;
    const marker = buffer[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buffer.length) return false;
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > buffer.length) return false;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (segmentLength < 7) return false;
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      return validAvatarDimensions(width, height);
    }
    offset += segmentLength;
  }
  return false;
}

function validWebp(buffer) {
  if (
    buffer.length < 25 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.readUInt32LE(4) !== buffer.length - 8 ||
    buffer.toString('ascii', 8, 12) !== 'WEBP'
  ) return false;
  const chunk = buffer.toString('ascii', 12, 16);
  const chunkLength = buffer.readUInt32LE(16);
  if (chunkLength > buffer.length - 20) return false;
  let width;
  let height;
  if (chunk === 'VP8X' && chunkLength >= 10) {
    width = 1 + buffer.readUIntLE(24, 3);
    height = 1 + buffer.readUIntLE(27, 3);
  } else if (chunk === 'VP8 ' && chunkLength >= 10 && buffer.toString('hex', 23, 26) === '9d012a') {
    width = buffer.readUInt16LE(26) & 0x3fff;
    height = buffer.readUInt16LE(28) & 0x3fff;
  } else if (chunk === 'VP8L' && chunkLength >= 5 && buffer[20] === 0x2f) {
    width = 1 + (((buffer[22] & 0x3f) << 8) | buffer[21]);
    height = 1 + (((buffer[24] & 0x0f) << 10) | (buffer[23] << 2) | ((buffer[22] & 0xc0) >> 6));
  } else {
    return false;
  }
  return validAvatarDimensions(width, height);
}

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
  const key = getSafeStorageKey(storageKey);
  const fullPath = path.resolve(baseDir, ...key.split('/'));
  const relative = path.relative(baseDir, fullPath);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error('Invalid storage key');
  }
  return fullPath;
}

function getSafeStorageKey(storageKey) {
  const key = String(storageKey || '');
  const segments = key.split('/');
  if (!segments.length || segments.some((segment) => !/^[A-Za-z0-9._-]+$/.test(segment) || segment === '.' || segment === '..')) {
    throw new Error('Invalid storage key');
  }
  return segments.join('/');
}

function detectAvatarMimeType(buffer, declaredMimeType) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_AVATAR_BYTES) return null;
  const declared = String(declaredMimeType || '').split(';')[0].trim().toLowerCase();
  const detected = Object.entries(AVATAR_IMAGE_TYPES)
    .find(([, imageType]) => imageType.signature(buffer))?.[0];
  return detected && declared === detected ? detected : null;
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
  const safeName = getSafeStorageKey(storageKey).split('/').map(encodeURIComponent).join('/');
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
  await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.promises.writeFile(fullPath, buffer);
  return { storageKey, mimeType: baseMime, sizeBytes: buffer.length };
}

async function writeAvatarFile(buffer, mimeType, userId) {
  const baseMime = detectAvatarMimeType(buffer, mimeType);
  if (!baseMime) throw new Error('Unsupported or invalid profile image');
  const ownerId = Number(userId);
  if (!Number.isSafeInteger(ownerId) || ownerId < 1) throw new Error('Invalid profile image owner');
  const { ext } = AVATAR_IMAGE_TYPES[baseMime];
  const storageKey = `avatars/${ownerId}/${crypto.randomUUID()}${ext}`;
  assertPersistentStorageConfigured();

  try {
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
      if (!res.ok) throw new Error(`S3 profile image upload failed (${res.status})`);
    } else {
      await ensureMediaDir();
      const fullPath = resolveSafePath(storageKey);
      await fs.promises.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.promises.writeFile(fullPath, buffer);
    }
  } catch (error) {
    try {
      const deleted = await deleteMediaFile(storageKey);
      if (!deleted && getStorageBackend() === 's3') throw new Error('Stored object cleanup failed');
    } catch {
      console.warn('[avatar-upload-cleanup-failed]');
    }
    throw error;
  }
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
  AVATAR_IMAGE_TYPES,
  MAX_AVATAR_BYTES,
  getMediaDir,
  getStorageBackend,
  assertPersistentStorageConfigured,
  getMaxUploadBytes,
  getUserQuotaBytes,
  isAllowedMimeType,
  detectAvatarMimeType,
  writeMediaFile,
  writeAvatarFile,
  deleteMediaFile,
  statMediaFile,
  openMediaReadStream,
  cleanupOrphanFiles,
  getStorageStatus,
};
