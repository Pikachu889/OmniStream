import { isSpotifyHistoryImportResult } from './lib/formValidation';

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
  if (options?.occurrenceId) params.set('occurrence_id', String(options.occurrenceId));
  if (options?.fromPlatform) params.set('from_platform', String(options.fromPlatform));
  const qs = params.toString() ? `?${params.toString()}` : '';
  const headers = options?.token ? { Authorization: `Bearer ${options.token}` } : undefined;
  return request(`/api/tracks/${trackId}/stream${qs}`, {
    ...(signal ? { signal } : {}),
    ...(headers ? { headers } : {}),
  });
}

export function discoverPlaybackSources(payload, token = '', signal) {
  return request('/api/tracks/playback/sources', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
}

export function resolveStrictPlayback(payload, token, signal) {
  const body = { ...(payload || {}) };
  if (body.occurrence_id == null) delete body.occurrence_id;
  if (!body.from_platform) delete body.from_platform;
  return request('/api/tracks/playback/resolve', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

export function resolvePlaybackFallback(payload, token, signal) {
  const body = { ...(payload || {}) };
  if (body.occurrence_id == null) delete body.occurrence_id;
  return request('/api/tracks/playback/fallback', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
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

export function resolveCatalogArtist({ name = '', trackId = null, provider = '', externalId = '' } = {}, token = '', signal) {
  const params = new URLSearchParams();
  if (name) params.set('name', String(name));
  if (trackId != null && String(trackId).trim() !== '') params.set('track_id', String(trackId));
  if (provider) params.set('provider', String(provider));
  if (externalId) params.set('external_id', String(externalId));
  return request(`/api/catalog/artists/resolve?${params.toString()}`, {
    ...(signal ? { signal } : {}),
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

export function startPlaybackEvidence(payload, token, options = {}) {
  return request('/api/history/evidence/start', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(payload),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.keepalive ? { keepalive: true } : {}),
  });
}

export function checkpointPlaybackEvidence(payload, token, options = {}) {
  return request('/api/history/evidence/checkpoint', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(payload),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.keepalive ? { keepalive: true } : {}),
  });
}

export function stopPlaybackEvidence(payload, token, options = {}) {
  return request('/api/history/evidence/stop', {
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

export function fetchImportDurationRepairs(afterId, token, signal) {
  return request(`/api/sync/import-duration-repair?after_id=${encodeURIComponent(afterId)}`, {
    headers: { Authorization: `Bearer ${token}` }, signal,
  });
}

export function applyImportDurationRepairs(trackIds, token, signal) {
  return request('/api/sync/import-duration-repair', {
    method: 'POST', headers: { Authorization: `Bearer ${token}` }, signal,
    body: JSON.stringify({ confirm: true, track_ids: trackIds }),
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

export function fetchTrackCredits(kind, id, token = '', signal, options = {}) {
  const qs = options?.recordView === true ? '?record_view=1' : '';
  return request(
    `/api/track-information/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/credits${qs}`,
    {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(signal ? { signal } : {}),
    }
  );
}

export function fetchTrackLyrics(kind, id, token = '', signal, options = {}) {
  const qs = options?.recordView === true ? '?record_view=1' : '';
  return request(
    `/api/track-information/${encodeURIComponent(kind)}/${encodeURIComponent(id)}/lyrics${qs}`,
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

export function refreshRecommendations(payload = {}, token = '', signal) {
  const safeLimit = Math.min(Math.max(Math.round(Number(payload.limit) || 12), 1), 30);
  const safeRotation = Math.max(0, Math.round(Number(payload.rotation) || 0));
  const rawPage = Number(payload.page);
  const safePage = Number.isFinite(rawPage) ? Math.min(Math.max(Math.round(rawPage), 0), 50) : 0;
  const body = {
    limit: safeLimit,
    rotation: safeRotation,
    page: safePage,
  };
  if (Array.isArray(payload.exclude) && payload.exclude.length > 0) {
    body.exclude = payload.exclude.slice(0, 100);
  }
  return request('/api/recommendations/refresh', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

export function fetchContextualSuggestions(payload = {}, token = '', signal) {
  const safeLimit = Math.min(Math.max(Math.round(Number(payload.limit) || 12), 1), 24);
  const body = {
    surface: typeof payload.surface === 'string' && payload.surface ? payload.surface : 'home',
    limit: safeLimit,
    rotation: Math.max(0, Math.round(Number(payload.rotation) || 0)),
  };
  if (payload.forceRefresh === true) {
    body.forceRefresh = true;
  }
  if (payload.page != null && Number.isFinite(Number(payload.page))) {
    body.page = Math.min(Math.max(Math.round(Number(payload.page)), 0), 50);
  }
  if (payload.seed && typeof payload.seed === 'object') {
    body.seed = payload.seed;
  }
  if (typeof payload.query === 'string' && payload.query.trim()) {
    body.query = payload.query.trim().slice(0, 120);
  }
  if (payload.playlist_id != null && Number.isInteger(Number(payload.playlist_id)) && Number(payload.playlist_id) > 0) {
    body.playlist_id = Number(payload.playlist_id);
  }
  if (Array.isArray(payload.exclude) && payload.exclude.length > 0) {
    body.exclude = payload.exclude.slice(0, 100);
  }
  return request('/api/recommendations/suggestions', {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify(body),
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

export const SPOTIFY_HISTORY_MAX_BYTES = 10 * 1024 * 1024;

export async function validateSpotifyHistoryFile(file) {
  if (!file || typeof file.size !== 'number') {
    throw new Error('Choose a Spotify Extended Streaming History .json file.');
  }
  const name = typeof file.name === 'string' ? file.name : '';
  if (name && !name.toLowerCase().endsWith('.json')) {
    if (name.toLowerCase().endsWith('.zip')) {
      throw new Error('Extract the .zip archive first and select an individual Streaming_History_Audio_*.json file.');
    }
    throw new Error('Only .json files are supported for Spotify Extended Streaming History imports.');
  }
  if (file.size <= 0) {
    throw new Error('The selected file is empty.');
  }
  if (file.size > SPOTIFY_HISTORY_MAX_BYTES) {
    throw new Error('File exceeds the 10 MiB limit. Split large archives or choose a single JSON shard.');
  }
  if (typeof file.slice === 'function') {
    const header = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    const isZipMagic =
      header.length >= 4 &&
      header[0] === 0x50 &&
      header[1] === 0x4b &&
      ((header[2] === 0x03 && header[3] === 0x04) ||
        (header[2] === 0x05 && header[3] === 0x06) ||
        (header[2] === 0x07 && header[3] === 0x08));
    if (isZipMagic) {
      throw new Error('This file is a ZIP archive. Extract it first and upload the .json file inside.');
    }
  }
}

export function fetchListeningSummary(token, signal) {
  return request('/api/history/summary', {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal ? { signal } : {}),
  });
}

export function fetchCanonicalListens(token, { limit, cursor, provider, provenance } = {}, signal) {
  const params = new URLSearchParams();
  if (limit != null) params.set('limit', String(limit));
  if (cursor) params.set('cursor', String(cursor));
  if (provider) params.set('provider', String(provider));
  if (provenance) params.set('provenance', String(provenance));
  const qs = params.toString() ? `?${params.toString()}` : '';
  return request(`/api/history/listens${qs}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal ? { signal } : {}),
  });
}

export async function importSpotifyExtendedHistory(file, token, { signal, onProgress } = {}) {
  await validateSpotifyHistoryFile(file);

  const makeAbortError = () => {
    try {
      return new DOMException('Upload cancelled.', 'AbortError');
    } catch {
      const err = new Error('Upload cancelled.');
      err.name = 'AbortError';
      return err;
    }
  };

  if (signal?.aborted) {
    throw makeAbortError();
  }

  const targetUrl = resolveApiUrl('/api/history/import/spotify');

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let settled = false;

    const cleanup = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (data) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(data);
    };

    const onAbort = () => {
      try {
        xhr.abort();
      } catch {
        // Ignore abort races
      }
      fail(makeAbortError());
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.open('POST', targetUrl, true);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }

    xhr.upload.onprogress = (event) => {
      if (typeof onProgress !== 'function') return;
      const total = event.lengthComputable && event.total > 0 ? event.total : file.size || 0;
      const loaded = Math.max(0, event.loaded || 0);
      const percent = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
      onProgress({ loaded, total, percent, lengthComputable: event.lengthComputable, phase: 'uploading' });
    };

    xhr.upload.onload = () => {
      if (typeof onProgress !== 'function') return;
      onProgress({
        loaded: file.size || 0,
        total: file.size || 0,
        percent: 100,
        lengthComputable: true,
        phase: 'processing',
      });
    };

    xhr.onload = () => {
      let data = {};
      try {
        data = xhr.responseText ? JSON.parse(xhr.responseText) : {};
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (!isSpotifyHistoryImportResult(data)) {
          const err = new Error('The server did not return a valid import summary. The import status could not be confirmed.');
          err.status = xhr.status;
          err.code = 'INVALID_IMPORT_RESPONSE';
          fail(err);
          return;
        }
        succeed(data);
        return;
      }
      const err = new Error(data?.error || data?.error_message || `Import failed (${xhr.status})`);
      err.status = xhr.status;
      err.payload = data;
      err.code = data?.code || '';
      fail(err);
    };

    xhr.onerror = () => {
      const err = new Error('Network error while uploading history file.');
      err.status = 0;
      err.payload = {};
      err.code = 'NETWORK_ERROR';
      fail(err);
    };

    xhr.onabort = () => {
      fail(makeAbortError());
    };

    xhr.send(file);
  });
}

export function setSpotifyHistorySync(enabled, token, signal) {
  return request('/api/history/spotify-sync', {
    method: 'PUT',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ enabled: Boolean(enabled) }),
    ...(signal ? { signal } : {}),
  });
}

export function deleteImportedListeningHistory(token, { scope = 'all' } = {}, signal) {
  return request('/api/history/imported', {
    method: 'DELETE',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: JSON.stringify({ confirm: true, scope }),
    ...(signal ? { signal } : {}),
  });
}

export function fetchMilestones(token, { limit, cursor } = {}, signal) {
  const params = new URLSearchParams();
  if (limit != null) params.set('limit', String(limit));
  if (cursor) params.set('cursor', String(cursor));
  const qs = params.toString() ? `?${params.toString()}` : '';
  return request(`/api/milestones${qs}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal ? { signal } : {}),
  });
}

export function fetchListeningAtlas(token, { scope, provider, genre_id, q, cursor, limit, recent_days } = {}, signal) {
  const params = new URLSearchParams();
  if (scope) params.set('scope', String(scope));
  if (provider) params.set('provider', String(provider));
  if (genre_id != null && genre_id !== '') params.set('genre_id', String(genre_id));
  if (q) params.set('q', String(q));
  if (cursor) params.set('cursor', String(cursor));
  if (limit != null) params.set('limit', String(limit));
  if (recent_days != null) params.set('recent_days', String(recent_days));
  const qs = params.toString() ? `?${params.toString()}` : '';
  return request(`/api/atlas${qs}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    ...(signal ? { signal } : {}),
  });
}
