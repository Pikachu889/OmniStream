const API_BASE = (import.meta.env.VITE_API_BASE_URL || '').replace(/\/$/, '');

export function resolveApiUrl(path) {
  return path.startsWith('http') ? path : `${API_BASE}${path}`;
}

async function request(url, options = {}) {
  const targetUrl = resolveApiUrl(url);
  const res = await fetch(targetUrl, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || data.error_message || `Request failed (${res.status})`);
    err.status = res.status;
    err.payload = data;
    err.code = data.code || '';
    err.recovery = data.recovery || '';
    err.provider = data.provider || '';
    err.operation = data.operation || '';
    err.requestId = data.request_id || '';
    err.upstreamStatus = data.upstream_status;
    err.durationMs = data.duration_ms;
    throw err;
  }
  return data;
}

export function loginUser(credentials) {
  return request('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify(credentials),
  });
}

export function registerUser(payload) {
  return request('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function verifyRegistrationCode(challengeId, code) {
  return request('/api/auth/register/verify', {
    method: 'POST',
    body: JSON.stringify({ challenge_id: challengeId, code }),
  });
}

export function resendRegistrationCode(challengeId) {
  return request('/api/auth/register/resend', {
    method: 'POST',
    body: JSON.stringify({ challenge_id: challengeId }),
  });
}

export function verifyLoginCode(challengeId, code) {
  return request('/api/auth/login/verify', {
    method: 'POST',
    body: JSON.stringify({ challenge_id: challengeId, code }),
  });
}

export function resendLoginCode(challengeId) {
  return request('/api/auth/login/resend', {
    method: 'POST',
    body: JSON.stringify({ challenge_id: challengeId }),
  });
}

export function requestPasswordReset(email) {
  return request('/api/auth/password-reset/request', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
}

export function confirmPasswordReset(token, password) {
  return request('/api/auth/password-reset/confirm', {
    method: 'POST',
    body: JSON.stringify({ token, password }),
  });
}

export function fetchMyProfile(token) {
  return request('/api/users/me/profile', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function updateMyProfile(username, token) {
  return request('/api/users/me/profile', {
    method: 'PATCH',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ username }),
  });
}

export function requestEmailChange(email, currentPassword, token) {
  return request('/api/users/me/email-change/request', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ email, current_password: currentPassword }),
  });
}

export function confirmEmailChange(challengeId, code, token) {
  return request('/api/users/me/email-change/confirm', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ challenge_id: challengeId, code }),
  });
}

export async function uploadMyAvatar(file, token) {
  const res = await fetch(resolveApiUrl('/api/users/me/avatar'), {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': file.type,
    },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(data.error || `Profile image upload failed (${res.status})`);
    error.status = res.status;
    throw error;
  }
  return data;
}

export async function deleteMyAvatar(token) {
  return request('/api/users/me/avatar', {
    method: 'DELETE',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export async function fetchMyAvatar(token) {
  const res = await fetch(resolveApiUrl('/api/users/me/avatar'), {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const error = new Error(data.error || `Profile image could not be loaded (${res.status})`);
    error.status = res.status;
    throw error;
  }
  return res.blob();
}

export async function fetchUserAvatar(userId, token) {
  const res = await fetch(resolveApiUrl(`/api/users/${encodeURIComponent(userId)}/avatar`), {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const error = new Error(data.error || `Profile image could not be loaded (${res.status})`);
    error.status = res.status;
    throw error;
  }
  return res.blob();
}

export function fetchArtists(query = '', limit = 30, options = {}) {
  return request(`/api/catalog/artists?q=${encodeURIComponent(query)}&limit=${limit}`, options);
}

export function fetchArtistSuggestions(artistIds) {
  return request(`/api/catalog/artist-suggestions?artist_ids=${encodeURIComponent(artistIds.join(','))}`);
}

export function fetchUserArtistInterests(token) {
  return request('/api/users/me/artist-interests', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function addUserArtistInterests(artistIds, token) {
  return request('/api/users/me/artist-interests', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ artist_ids: artistIds }),
  });
}

function adminRequest(path, token, options = {}) {
  return request(`/api/admin${path}`, {
    ...options,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) },
  });
}

export function fetchAdminOverview(token) { return adminRequest('/overview', token); }
export function fetchAdminUsers(token, query = '') { return adminRequest(`/users?q=${encodeURIComponent(query)}`, token); }
export function updateAdminUserStatus(userId, accountStatus, token) {
  return adminRequest(`/users/${encodeURIComponent(userId)}/status`, token, { method: 'PATCH', body: JSON.stringify({ account_status: accountStatus }) });
}
export function fetchAdminSources(token, status = 'unverified') { return adminRequest(`/catalog/sources?status=${encodeURIComponent(status)}`, token); }
export function verifyAdminSource(sourceId, token) {
  return adminRequest(`/catalog/sources/${encodeURIComponent(sourceId)}/verify`, token, { method: 'POST', body: JSON.stringify({}) });
}
export function fetchAdminReviews(token, status = 'Pending') { return adminRequest(`/match-reviews?status=${encodeURIComponent(status)}`, token); }
export function resolveAdminReview(reviewId, action, token) {
  return adminRequest(`/match-reviews/${encodeURIComponent(reviewId)}/resolve`, token, { method: 'POST', body: JSON.stringify({ action }) });
}
export function fetchAdminImports(token) { return adminRequest('/imports', token); }
export function fetchAdminUploads(token) { return adminRequest('/uploads', token); }
export function deleteAdminUpload(uploadId, token) {
  return adminRequest(`/uploads/${encodeURIComponent(uploadId)}`, token, { method: 'DELETE' });
}
export function fetchAdminAudit(token) { return adminRequest('/audit', token); }

export function fetchTracks(limit = 50, token) {
  return request(`/api/tracks?limit=${limit}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function fetchSavedTracks(token, scope = 'saved', limit = 200) {
  return request(`/api/tracks/saved?scope=${encodeURIComponent(scope)}&limit=${limit}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function removeSavedTrack(trackId, token) {
  return request(`/api/tracks/saved/${encodeURIComponent(trackId)}`, {
    method: 'DELETE',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function fetchTrackSources(trackId, token) {
  return request(`/api/tracks/${encodeURIComponent(trackId)}/sources`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function addTracksToPlaylistBatch(playlistId, trackIds, token) {
  return request(`/api/playlists/${encodeURIComponent(playlistId)}/tracks/batch`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ master_track_ids: trackIds }),
  });
}

export function fetchTrackStream(trackId, platform = '', signal, options = {}) {
  const params = new URLSearchParams();
  if (platform) params.set('platform', platform);
  if (options?.strict) params.set('strict', '1');
  const qs = params.toString() ? `?${params.toString()}` : '';
  const headers = options?.token ? { Authorization: `Bearer ${options.token}` } : undefined;
  return request(`/api/tracks/${trackId}/stream${qs}`, {
    ...(signal ? { signal } : {}),
    ...(headers ? { headers } : {}),
  });
}

export function resolveStrictPlayback(payload, token, signal) {
  return request('/api/tracks/playback/resolve', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
}

export function resolvePlaybackFallback(payload, token, signal) {
  return request('/api/tracks/playback/fallback', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
}

export function searchTracks(query, signal) {
  return request(`/api/search?q=${encodeURIComponent(query)}&limit=8`, { signal });
}

export function searchCatalog(query, signal, token, providers, options = {}) {
  const params = new URLSearchParams({
    q: query,
    limit: String(options?.limit || 5),
  });
  if (Array.isArray(providers) && providers.length) {
    params.set('providers', providers.join(','));
  }
  if (options?.pageToken) {
    params.set('page_token', options.pageToken);
  }
  if (options?.includeEntities) {
    params.set('include_entities', '1');
  }
  return request(`/api/catalog/search?${params.toString()}`, {
    signal,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function fetchCatalogEntityTracks(provider, kind, id, { limit = 20, cursor = '' } = {}, token = '', signal) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor) params.set('cursor', cursor);
  return request(
    `/api/catalog/entities/${encodeURIComponent(provider)}/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/tracks?${params.toString()}`,
    {
      ...(signal ? { signal } : {}),
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }
  );
}

export function fetchSearchSuggestions(query, limit = 8, signal, token = '') {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  return request(`/api/search/suggestions?${params.toString()}`, {
    ...(signal ? { signal } : {}),
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function fetchUsers() {
  return request('/api/playlists/users');
}

export function fetchPlaylists(token) {
  return request('/api/playlists', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function fetchPlaylistDetail(playlistId, token) {
  return request(`/api/playlists/${playlistId}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function createPlaylist({ title, description, is_public = true }, token) {
  return request('/api/playlists', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({
      title,
      ...(description !== undefined ? { description } : {}),
      is_public: Boolean(is_public),
    }),
  });
}

export function addTrackToPlaylist(playlistId, trackId, token) {
  return request(`/api/playlists/${playlistId}/tracks`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ master_track_id: trackId }),
  });
}

export function removeTrackFromPlaylist(playlistId, trackId, token) {
  return request(
    `/api/playlists/${encodeURIComponent(playlistId)}/tracks/${encodeURIComponent(trackId)}`,
    {
      method: 'DELETE',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }
  );
}

export function saveCatalogTrack(item, token) {
  return request('/api/catalog/save', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(item),
  });
}

export function fetchSmartShuffle(playlistId, token) {
  return request(`/api/playlists/${playlistId}/shuffle`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function createBlendPlaylist(userIds, title = '', token) {
  return request('/api/playlists/blend', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ userIds, title: title || undefined, limit: 15 }),
  });
}

export function syncImport(payload) {
  return request('/api/sync/import', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function syncExport(payload) {
  return request('/api/sync/export', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function fetchProviderStatus() {
  return request('/api/auth/providers/status');
}

export function fetchMyConnections(token) {
  return request('/api/auth/connections/me', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function startProviderOAuth(platform, action, token) {
  const params = new URLSearchParams({
    action,
    frontend_origin: window.location.origin,
  });
  return request(`/api/auth/${encodeURIComponent(platform)}?${params.toString()}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function fetchProviderPlaylists(platform, token, cursor = '') {
  const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
  return request(`/api/sync/${encodeURIComponent(platform)}/playlists${qs}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function previewProviderPlaylist(platform, playlistId, token, cursor = '') {
  return request(`/api/sync/${encodeURIComponent(platform)}/preview`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ playlist_id: playlistId, cursor: cursor || undefined }),
  });
}

export function importProviderPlaylistPage(platform, playlistId, title, token, cursor = '', limit = 25, idempotencyKey = '') {
  return request(`/api/sync/${encodeURIComponent(platform)}/import-page`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({
      playlist_id: playlistId,
      title: title || undefined,
      cursor: cursor || undefined,
      limit,
      idempotency_key: idempotencyKey || undefined,
    }),
  });
}

export function fetchImportJobs(token) {
  return request('/api/sync/jobs?limit=30', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function resumeImportJob(jobId, token) {
  return request(`/api/sync/jobs/${encodeURIComponent(jobId)}/resume`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({}),
  });
}

export function exportProviderPlaylist(platform, playlistId, approved, token) {
  return request(`/api/sync/${encodeURIComponent(platform)}/export-playlist`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ playlist_id: Number(playlistId), approved: approved === true }),
  });
}

export async function uploadAudioFile(file, { title, durationSeconds }, token) {
  const res = await fetch(resolveApiUrl('/api/uploads'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': file.type || 'audio/mpeg',
      'X-Track-Title': title || file.name,
      'X-Original-Filename': file.name,
      'X-Duration-Seconds': String(durationSeconds || 1),
      'X-Rights-Confirmed': 'true',
    },
    body: file,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Upload failed (${res.status})`);
  }
  return data;
}

export function recordListeningHistory(payload, token, options = {}) {
  return request('/api/history', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(payload),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.keepalive ? { keepalive: true } : {}),
  });
}

export function fetchListeningHistory(token, limit = 30) {
  return request(`/api/history/recent?limit=${limit}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function fetchListeningCounts(tracks, token = '', signal, options = {}) {
  const includeReported = options?.includeReported !== false;
  return request('/api/history/counts', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({
      tracks: (tracks || []).slice(0, 50),
      include_reported: includeReported,
    }),
    ...(signal ? { signal } : {}),
  });
}

export function fetchLikedTracks(token, { limit = 50, cursor = '' } = {}, signal) {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor) params.set('cursor', cursor);
  return request(`/api/users/me/likes?${params.toString()}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal ? { signal } : {}),
  });
}

export function fetchLikedStates(tracks, token, signal) {
  return request('/api/users/me/likes/state', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ tracks: (tracks || []).slice(0, 100) }),
    ...(signal ? { signal } : {}),
  });
}

export function setTrackLiked(payload, token, signal) {
  return request('/api/users/me/likes', {
    method: 'PUT',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
}

export function fetchPlaylistDrift(token, signal) {
  return request('/api/sync/playlist-drift', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal ? { signal } : {}),
  });
}

export function suppressPlaylistDrift(linkId, payload, token, signal) {
  return request(`/api/sync/playlist-drift/${encodeURIComponent(linkId)}`, {
    method: 'PATCH',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
}

export function resolvePlaylistDrift(linkId, payload, token, signal) {
  return request(`/api/sync/playlist-drift/${encodeURIComponent(linkId)}/resolve`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
}

export function fetchMatchReviewQueue(token) {
  return request('/api/catalog/review-queue', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function resolveMatchReview(reviewId, action, token, masterTrackId) {
  return request(`/api/catalog/review-queue/${encodeURIComponent(reviewId)}/resolve`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ action, master_track_id: masterTrackId }),
  });
}

export function deleteImportedAccountData(token) {
  return request('/api/auth/me/imported-data', {
    method: 'DELETE',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ confirm: true }),
  });
}

export function deleteAccount(token) {
  return request('/api/auth/me', {
    method: 'DELETE',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ confirm: true }),
  });
}

export function disconnectProvider(platform, token) {
  return request(`/api/auth/${encodeURIComponent(platform)}`, {
    method: 'DELETE',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function createStreamTicket(uploadId, token) {
  return request(`/api/uploads/${encodeURIComponent(uploadId)}/stream-ticket`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

export function fetchTrackCredits(kind, id, token = '', signal) {
  return request(
    `/api/track-information/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/credits`,
    {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(signal ? { signal } : {}),
    }
  );
}

export function fetchTrackLyrics(kind, id, token = '', signal) {
  return request(
    `/api/track-information/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/lyrics`,
    {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(signal ? { signal } : {}),
    }
  );
}

export function recordPlaybackFeedback(payload, token, options = {}) {
  return request('/api/history/feedback', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(payload),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.keepalive ? { keepalive: true } : {}),
  });
}

export function fetchRecommendations(limit = 12, token = '', signal) {
  const safeLimit = Math.min(Math.max(Number(limit) || 12, 1), 30);
  return request(`/api/recommendations?limit=${encodeURIComponent(safeLimit)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal ? { signal } : {}),
  });
}

export function fetchCharts({ region = 'US', timeframe = 'current' } = {}, token = '', signal) {
  const params = new URLSearchParams({
    region: String(region || 'US'),
    timeframe: String(timeframe || 'current'),
  });
  return request(`/api/charts?${params.toString()}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal ? { signal } : {}),
  });
}
