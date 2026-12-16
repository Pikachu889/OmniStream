export function providerMessageOrigins(apiBaseUrl, frontendOrigin) {
  const origins = new Set();
  const addOrigin = (value) => {
    if (!value) return;
    try {
      origins.add(new URL(value, frontendOrigin || undefined).origin);
    } catch {
      // Ignore malformed origins
    }
  };
  addOrigin(frontendOrigin);
  addOrigin(apiBaseUrl);
  return origins;
}

export function isProviderOAuthMessage(event, origins) {
  if (!event || typeof event.origin !== 'string' || !origins?.has(event.origin)) return false;
  const data = event.data;
  if (!data || typeof data !== 'object') return false;
  if (
    data.type !== 'omnistream:provider-connected' &&
    data.type !== 'omnistream:provider-error'
  ) {
    return false;
  }
  return ['Spotify', 'YouTube', 'SoundCloud'].includes(data.platform);
}

export function apiErrorText(error, fallback = 'Something went wrong.') {
  const primary = error?.message || error?.payload?.error || fallback;
  const recovery = error?.recovery || error?.payload?.recovery || '';
  if (recovery && !String(primary).includes(recovery)) {
    return `${primary} ${recovery}`;
  }
  return primary;
}
