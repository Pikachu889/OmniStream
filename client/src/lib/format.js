const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function displayArtists(value) {
  if (Array.isArray(value)) {
    const joined = value.filter(Boolean).join(', ');
    return joined || 'Unknown artist';
  }
  const text = String(value ?? '').trim();
  return text || 'Unknown artist';
}

export function formatDuration(seconds) {
  const total = Math.max(Math.round(Number(seconds) || 0), 0);
  const hours = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, '0');
  if (hours > 0) return `${hours}:${String(mins).padStart(2, '0')}:${secs}`;
  return `${mins}:${secs}`;
}

export function formatCatalogDuration(seconds, fallback = '') {
  if (seconds === null || seconds === undefined || seconds === '') return fallback;
  const numeric = Number(seconds);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return formatDuration(numeric);
}

export function formatCatalogMilliseconds(ms, fallback = '') {
  if (ms === null || ms === undefined || ms === '') return fallback;
  const numeric = Number(ms);
  if (!Number.isFinite(numeric) || numeric <= 0) return fallback;
  return formatDuration(Math.round(numeric / 1000));
}

export function formatLongDuration(seconds) {
  const total = Math.max(Math.round(Number(seconds) || 0), 0);
  if (total < 60) return 'under a minute';
  let hours = Math.floor(total / 3600);
  let mins = Math.round((total % 3600) / 60);
  if (mins === 60) {
    hours += 1;
    mins = 0;
  }
  if (hours > 0) return mins > 0 ? `${hours} hr ${mins} min` : `${hours} hr`;
  return `${mins} min`;
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatMilliseconds(ms) {
  return formatDuration(Math.round((Number(ms) || 0) / 1000));
}

export function isDbTrue(value) {
  return value === true || value === 1 || value === '1';
}

export function formatCount(value) {
  return new Intl.NumberFormat('en-US').format(Number(value) || 0);
}

export function playlistTypeLabel(playlist) {
  const type = String(playlist?.playlist_type || 'Playlist').replace(/_/g, ' ');
  const normalized = type.charAt(0).toUpperCase() + type.slice(1);
  if (playlist?.is_public) return `Public ${normalized.toLowerCase()}`;
  return normalized;
}

export { FOCUSABLE };
