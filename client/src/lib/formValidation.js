export const MAX_EMAIL_LENGTH = 254;
export const MAX_PASSWORD_BYTES = 1024;
export const MAX_PLAYLIST_TITLE_LENGTH = 150;

function utf8ByteLength(value) {
  const str = String(value ?? '');
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).length;
  }
  return unescape(encodeURIComponent(str)).length;
}

// Matches src/backend/services/emailChange.js isValidEmail rules
export function isValidEmailAddress(email) {
  if (typeof email !== 'string') return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized || normalized.length > MAX_EMAIL_LENGTH) return false;
  const atIndex = normalized.indexOf('@');
  if (atIndex <= 0 || atIndex !== normalized.lastIndexOf('@')) return false;
  const local = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);
  if (local.length > 64 || domain.length > 253) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (domain.startsWith('.') || domain.endsWith('.') || domain.includes('..')) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(normalized);
}

export function normalizeSixDigitCode(value) {
  return String(value ?? '').replace(/\D+/g, '').slice(0, 6);
}

export function validateEmailChangeRequest({ email = '', currentPassword = '', currentEmail = '' } = {}) {
  const errors = {};
  const cleanEmail = String(email ?? '').trim();

  if (!cleanEmail) {
    errors.newEmail = 'Enter a new email address.';
  } else if (!isValidEmailAddress(cleanEmail)) {
    errors.newEmail = 'Enter a valid email address.';
  } else if (currentEmail && cleanEmail.toLowerCase() === String(currentEmail).trim().toLowerCase()) {
    errors.newEmail = 'Enter a different email address than your current one.';
  }

  if (!currentPassword) {
    errors.currentPassword = 'Enter your current password to continue.';
  } else if (utf8ByteLength(currentPassword) > MAX_PASSWORD_BYTES) {
    errors.currentPassword = 'Password is too long.';
  }

  return errors;
}

export function validateEmailChangeCode(code = '') {
  const clean = String(code ?? '').trim();
  if (!/^\d{6}$/.test(clean)) {
    return 'Enter the 6-digit verification code sent to your new email address.';
  }
  return '';
}

export function validatePlaylistTitle(title = '') {
  const clean = String(title ?? '').trim();
  if (!clean) {
    return 'Enter a playlist title.';
  }
  if (clean.length > MAX_PLAYLIST_TITLE_LENGTH) {
    return `Playlist title must be ${MAX_PLAYLIST_TITLE_LENGTH} characters or fewer.`;
  }
  return '';
}

export function clearCorrectedFieldError(errors, field, nextError) {
  if (!errors || !errors[field]) return errors;
  if (!nextError) {
    const next = { ...errors };
    delete next[field];
    return next;
  }
  return errors;
}

function defaultFormatBytes(bytes) {
  const value = Math.max(0, Number(bytes) || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function deriveUploadProgressState(
  {
    uploading = false,
    phase = 'uploading',
    loaded = 0,
    total = 0,
    percent = 0,
    lengthComputable = false,
  } = {},
  formatBytesFn = defaultFormatBytes
) {
  if (!uploading) {
    return {
      visible: false,
      indeterminate: false,
      value: undefined,
      max: undefined,
      phase: 'idle',
      ariaLabel: 'History upload progress',
      statusText: '',
    };
  }

  const safeLoaded = Math.max(0, Number(loaded) || 0);
  const safeTotal = Math.max(0, Number(total) || 0);
  const isProcessing = phase === 'processing' || (lengthComputable && safeTotal > 0 && safeLoaded >= safeTotal);

  if (isProcessing) {
    return {
      visible: true,
      indeterminate: true,
      value: undefined,
      max: undefined,
      phase: 'processing',
      ariaLabel: 'Processing uploaded Spotify history',
      statusText: 'Upload sent. Processing history on server…',
    };
  }

  if (phase === 'uploading' && lengthComputable && safeTotal > 0) {
    const computedPercent = Number.isFinite(Number(percent))
      ? Number(percent)
      : (safeLoaded / safeTotal) * 100;
    const clampedPercent = Math.max(0, Math.min(100, Math.round(computedPercent)));
    return {
      visible: true,
      indeterminate: false,
      value: clampedPercent,
      max: 100,
      phase: 'uploading',
      ariaLabel: 'History upload progress',
      statusText: `Uploading file… ${clampedPercent}% (${formatBytesFn(safeLoaded)} / ${formatBytesFn(safeTotal)})`,
    };
  }

  return {
    visible: true,
    indeterminate: true,
    value: undefined,
    max: undefined,
    phase: 'uploading',
    ariaLabel: 'History upload progress',
    statusText: 'Uploading file…',
  };
}
export function isSpotifyHistoryImportResult(result) {
  return Boolean(result && ['rows_received', 'accepted', 'inserted', 'duplicates', 'merged'].every(
    (key) => Number.isSafeInteger(result[key]) && result[key] >= 0
  ));
}

