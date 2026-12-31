const db = require('../config/db');
const { normalizeArtworkUrl } = require('../providers');
const { normalizeText } = require('./trackMatcher');

const DEFAULT_LIMIT = 12;
const MIN_LIMIT = 1;
const MAX_LIMIT = 24;
const HALF_LIFE_DAYS = 21;
const MAX_LOOKBACK_DAYS = 90;
const MAX_PER_ARTIST_PER_SHELF = 2;

function clampLimit(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.max(Math.floor(num), MIN_LIMIT), MAX_LIMIT);
}

function recencyDecay(timestamp) {
  if (!timestamp) return 0.5;
  const ts = timestamp instanceof Date ? timestamp.getTime() : Date.parse(String(timestamp));
  if (!Number.isFinite(ts)) return 0.5;
  const ageDays = Math.max(0, Math.min((Date.now() - ts) / 86_400_000, MAX_LOOKBACK_DAYS));
  return Math.pow(0.5, ageDays / HALF_LIFE_DAYS);
}

function clamp(val, min, max) {
  return Math.min(Math.max(val, min), max);
}

function normalizeIsrc(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return cleaned.length >= 10 ? cleaned : '';
}

function primaryArtistKey(track) {
  const raw = track.primary_artist_name
    || (Array.isArray(track.artists) ? track.artists[0] : String(track.artists || '').split(',')[0])
    || '';
  return normalizeText(raw) || `track:${track.master_track_id}`;
}

function identityKeysForTrack(track) {
  const keys = [`mt:${track.master_track_id}`];
  const isrc = normalizeIsrc(track.isrc);
  if (isrc) keys.push(`isrc:${isrc}`);
  const normTitle = normalizeText(track.title);
  const normArtist = normalizeText(
    track.primary_artist_name
    || (Array.isArray(track.artists) ? track.artists[0] : String(track.artists || '').split(',')[0])
  );
  if (normTitle && normArtist) {
    keys.push(`ta:${normTitle}|${normArtist}`);
  }
  return keys;
}

function formatCandidateTrack(row) {
  const artistsStr = String(row.artists || '').trim();
  const artistsList = artistsStr ? artistsStr.split(', ').map((s) => s.trim()).filter(Boolean) : [];
  const durationSeconds = Number(row.duration_seconds) || 0;
  const artworkUrl = normalizeArtworkUrl(row.cover_art_url || row.artwork_url);
  const platforms = typeof row.available_platforms === 'string' && row.available_platforms.trim()
    ? row.available_platforms.split(',').map((p) => p.trim()).filter(Boolean)
    : [];

  return {
    _kind: 'local',
    master_track_id: Number(row.master_track_id),
    title: String(row.title || 'Untitled Track'),
    artists: artistsStr,
    artist_list: artistsList,
    primary_artist_name: row.primary_artist_name ? String(row.primary_artist_name) : (artistsList[0] || ''),
    album_title: row.album_title ? String(row.album_title) : null,
    genre_id: row.genre_id != null ? Number(row.genre_id) : null,
    genre_name: row.genre_name ? String(row.genre_name) : null,
    duration_seconds: durationSeconds,
    duration_ms: durationSeconds * 1000,
    isrc: row.isrc_code ? String(row.isrc_code) : null,
    artwork_url: artworkUrl,
    cover_art_url: artworkUrl,
    total_plays: Number(row.total_plays) || 0,
    available_sources: Number(row.available_sources) || platforms.length,
    available_platforms: platforms,
    playable: true,
  };
}

function toWireTrack(formatted) {
  return {
    _kind: formatted._kind,
    master_track_id: formatted.master_track_id,
    title: formatted.title,
    artists: formatted.artists,
    album_title: formatted.album_title,
    genre_name: formatted.genre_name,
    duration_seconds: formatted.duration_seconds,
    duration_ms: formatted.duration_ms,
    isrc: formatted.isrc,
    artwork_url: formatted.artwork_url,
    cover_art_url: formatted.cover_art_url,
    available_sources: formatted.available_sources,
    playable: formatted.playable,
  };
}

function selectDiverseItems(scoredEntries, limit, maxPerArtist = MAX_PER_ARTIST_PER_SHELF) {
  const chosen = [];
  const seenIdentity = new Set();
  const artistCounts = new Map();

  for (const entry of scoredEntries) {
    if (chosen.length >= limit) break;
    const idKeys = identityKeysForTrack(entry.track);
    if (idKeys.some((k) => seenIdentity.has(k))) continue;

    const artistKey = primaryArtistKey(entry.track);
    const currentCount = artistCounts.get(artistKey) || 0;
    if (currentCount >= maxPerArtist) continue;

    idKeys.forEach((k) => seenIdentity.add(k));
    artistCounts.set(artistKey, currentCount + 1);
    chosen.push(entry);
  }

  return chosen;
}

function spaceAdjacentArtists(entries) {
  if (entries.length <= 2) return entries;
  const remaining = [...entries];
  const ordered = [];

  while (remaining.length > 0) {
    const lastArtist = ordered.length > 0 ? primaryArtistKey(ordered[ordered.length - 1].track) : null;
    const nextIdx = remaining.findIndex((e) => primaryArtistKey(e.track) !== lastArtist);
    const pickIdx = nextIdx !== -1 ? nextIdx : 0;
    ordered.push(remaining.splice(pickIdx, 1)[0]);
  }
  return ordered;
}

async function fetchUserSignals(userId) {
  const [historyRows, feedbackRows, likedRows, savedRows, playlistRows, artistInterestRows] = await Promise.all([
    db.query(
      `SELECT lh.master_track_id, lh.source_used, lh.duration_listened_seconds, lh.played_at,
              lh.occurrence_id, mt.genre_id, g.genre_name
       FROM Listening_History lh
       LEFT JOIN Master_Tracks mt ON mt.master_track_id = lh.master_track_id
       LEFT JOIN Genres g ON g.genre_id = mt.genre_id
       WHERE lh.user_id = ?
         AND lh.played_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)
       ORDER BY lh.played_at DESC
       LIMIT 400`,
      [userId]
    ).catch(() => []),
    db.query(
      `SELECT pf.master_track_id, pf.outcome, pf.source_used, pf.measured_seconds, pf.duration_seconds, pf.created_at
       FROM Playback_Feedback pf
       WHERE pf.user_id = ?
         AND pf.created_at >= DATE_SUB(NOW(), INTERVAL 90 DAY)
       ORDER BY pf.created_at DESC
       LIMIT 400`,
      [userId]
    ).catch(() => []),
    db.query(
      `SELECT master_track_id, liked_at
       FROM User_Liked_Tracks
       WHERE user_id = ?
       ORDER BY liked_at DESC
       LIMIT 200`,
      [userId]
    ).catch(() => []),
    db.query(
      `SELECT master_track_id, saved_at
       FROM User_Saved_Tracks
       WHERE user_id = ?
       ORDER BY saved_at DESC
       LIMIT 200`,
      [userId]
    ).catch(() => []),
    db.query(
      `SELECT DISTINCT pt.master_track_id, p.playlist_type, pt.added_at
       FROM Playlists p
       LEFT JOIN Playlist_Collaborators pc
         ON pc.playlist_id = p.playlist_id AND pc.user_id = ?
       INNER JOIN Playlist_Tracks pt ON pt.playlist_id = p.playlist_id
       WHERE p.owner_id = ? OR pc.user_id IS NOT NULL
       ORDER BY pt.added_at DESC
       LIMIT 250`,
      [userId, userId]
    ).catch(() => []),
    db.query(
      `SELECT uai.artist_id, a.name
       FROM User_Artist_Interests uai
       INNER JOIN Artists a ON a.artist_id = uai.artist_id
       WHERE uai.user_id = ?
       LIMIT 100`,
      [userId]
    ).catch(() => []),
  ]);

  return {
    historyRows: Array.isArray(historyRows) ? historyRows : [],
    feedbackRows: Array.isArray(feedbackRows) ? feedbackRows : [],
    likedRows: Array.isArray(likedRows) ? likedRows : [],
    savedRows: Array.isArray(savedRows) ? savedRows : [],
    playlistRows: Array.isArray(playlistRows) ? playlistRows : [],
    artistInterestRows: Array.isArray(artistInterestRows) ? artistInterestRows : [],
  };
}

async function fetchSignalTrackMetadata(trackIds, userId) {
  const uniqueIds = [...new Set(trackIds.filter((id) => Number.isInteger(id) && id > 0))].slice(0, 300);
  if (uniqueIds.length === 0) return new Map();

  const placeholders = uniqueIds.map(() => '?').join(', ');
  const rows = await db.query(
    `SELECT mt.master_track_id, mt.genre_id, g.genre_name,
            GROUP_CONCAT(DISTINCT CONCAT(a.artist_id, '::', a.name) SEPARATOR '||') AS artist_pairs
     FROM Master_Tracks mt
     LEFT JOIN Genres g ON g.genre_id = mt.genre_id
     LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
     LEFT JOIN Artists a ON a.artist_id = ta.artist_id
     WHERE mt.master_track_id IN (${placeholders})
       AND mt.status = 'Active'
       AND mt.is_demo = FALSE
       AND NOT EXISTS (
         SELECT 1 FROM Local_Uploads lu
         WHERE lu.master_track_id = mt.master_track_id
           AND lu.owner_id <> ?
       )
     GROUP BY mt.master_track_id, mt.genre_id, g.genre_name`,
    [...uniqueIds, userId]
  ).catch(() => []);

  const map = new Map();
  for (const row of rows) {
    const artists = [];
    if (typeof row.artist_pairs === 'string' && row.artist_pairs.trim()) {
      for (const pair of row.artist_pairs.split('||')) {
        const sep = pair.indexOf('::');
        if (sep === -1) continue;
        const id = Number(pair.slice(0, sep));
        const name = pair.slice(sep + 2).trim();
        if (Number.isInteger(id) && id > 0 && name) {
          artists.push({ artist_id: id, name });
        }
      }
    }
    map.set(Number(row.master_track_id), {
      genre_id: row.genre_id != null ? Number(row.genre_id) : null,
      genre_name: row.genre_name ? String(row.genre_name) : null,
      artists,
    });
  }
  return map;
}

async function fetchCandidatePool({ userId, topArtistIds = [], topGenreIds = [], signalTrackIds = [], limit = 150 }) {
  const safeUserId = userId != null ? Number(userId) : null;
  const filters = [];
  const filterParams = [];

  if (topArtistIds.length > 0) {
    const ph = topArtistIds.map(() => '?').join(', ');
    filters.push(`EXISTS (SELECT 1 FROM Track_Artists ta_f WHERE ta_f.master_track_id = mt.master_track_id AND ta_f.artist_id IN (${ph}))`);
    filterParams.push(...topArtistIds);
  }
  if (topGenreIds.length > 0) {
    const ph = topGenreIds.map(() => '?').join(', ');
    filters.push(`mt.genre_id IN (${ph})`);
    filterParams.push(...topGenreIds);
  }
  if (signalTrackIds.length > 0) {
    const ph = signalTrackIds.map(() => '?').join(', ');
    filters.push(`mt.master_track_id IN (${ph})`);
    filterParams.push(...signalTrackIds);
  }

  const baseSelect = `
    SELECT mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.total_plays,
           mt.genre_id, g.genre_name, al.title AS album_title,
           COALESCE(al.cover_art_url, mt.artwork_url) AS cover_art_url,
           mt.artwork_url,
           COALESCE(MAX(CASE WHEN ta.role = 'Primary' THEN a.name END), MAX(a.name)) AS primary_artist_name,
           GROUP_CONCAT(DISTINCT a.name ORDER BY CASE WHEN ta.role = 'Primary' THEN 0 ELSE 1 END, a.name SEPARATOR ', ') AS artists,
           GROUP_CONCAT(DISTINCT a.artist_id ORDER BY a.artist_id SEPARATOR ',') AS artist_ids,
           GROUP_CONCAT(DISTINCT ps.platform ORDER BY ps.platform SEPARATOR ',') AS available_platforms,
           COUNT(DISTINCT ps.source_id) AS available_sources
    FROM Master_Tracks mt
    INNER JOIN Genres g ON g.genre_id = mt.genre_id
    LEFT JOIN Albums al ON al.album_id = mt.album_id
    LEFT JOIN Track_Artists ta ON ta.master_track_id = mt.master_track_id
    LEFT JOIN Artists a ON a.artist_id = ta.artist_id
    INNER JOIN Platform_Sources ps
      ON ps.master_track_id = mt.master_track_id
      AND ps.is_available = TRUE
      AND ps.platform IN ('Spotify', 'YouTube', 'SoundCloud')
    WHERE mt.status = 'Active'
      AND mt.is_demo = FALSE
      AND NOT EXISTS (
        SELECT 1 FROM Local_Uploads lu
        WHERE lu.master_track_id = mt.master_track_id
      )
  `;

  const byId = new Map();

  if (filters.length > 0 && safeUserId != null) {
    const affinityRows = await db.query(
      `${baseSelect}
        AND (${filters.join(' OR ')})
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.total_plays,
                mt.genre_id, g.genre_name, al.title, al.cover_art_url, mt.artwork_url
       ORDER BY mt.total_plays DESC, mt.master_track_id DESC
       LIMIT ?`,
      [...filterParams, limit]
    ).catch(() => []);
    for (const row of affinityRows) {
      byId.set(Number(row.master_track_id), row);
    }
  }

  if (byId.size < limit) {
    const popularRows = await db.query(
      `${baseSelect}
       GROUP BY mt.master_track_id, mt.title, mt.duration_seconds, mt.isrc_code, mt.total_plays,
                mt.genre_id, g.genre_name, al.title, al.cover_art_url, mt.artwork_url
       ORDER BY mt.total_plays DESC, mt.master_track_id DESC
       LIMIT ?`,
      [limit]
    ).catch(() => []);
    for (const row of popularRows) {
      const id = Number(row.master_track_id);
      if (!byId.has(id)) byId.set(id, row);
    }
  }

  return [...byId.values()];
}

async function getRecommendations({ userId = null, limit = DEFAULT_LIMIT } = {}) {
  const safeLimit = clampLimit(limit);

  if (!userId) {
    const popularRows = await fetchCandidatePool({ userId: null, limit: Math.max(safeLimit * 4, 48) });
    const coldEntries = popularRows.map((row) => ({
      track: formatCandidateTrack(row),
      score: Number(row.total_plays) || 0,
      reasons: [{ kind: 'catalog_popular', label: 'Popular in OmniStream catalog' }],
    }));

    const popularItems = selectDiverseItems(coldEntries, safeLimit);
    const autoQueueItems = spaceAdjacentArtists(popularItems).slice(0, safeLimit);

    return {
      mode: 'cold_start',
      shelves: popularItems.length > 0
        ? [
            {
              id: 'popular_catalog',
              title: 'Popular on OmniStream',
              subtitle: 'Top playable tracks from the catalog',
              items: popularItems.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
            },
          ]
        : [],
      autoQueue: autoQueueItems.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
    };
  }

  const signals = await fetchUserSignals(userId);

  const positiveSignalCount =
    signals.historyRows.length
    + signals.feedbackRows.filter((r) => r.outcome === 'completed').length
    + signals.likedRows.length
    + signals.savedRows.length
    + signals.playlistRows.length
    + signals.artistInterestRows.length;

  if (positiveSignalCount === 0) {
    const popularRows = await fetchCandidatePool({ userId, limit: Math.max(safeLimit * 4, 48) });
    const coldEntries = popularRows.map((row) => ({
      track: formatCandidateTrack(row),
      score: Number(row.total_plays) || 0,
      reasons: [{ kind: 'catalog_popular', label: 'Popular in OmniStream catalog' }],
    }));

    const popularItems = selectDiverseItems(coldEntries, safeLimit);
    const autoQueueItems = spaceAdjacentArtists(popularItems).slice(0, safeLimit);

    return {
      mode: 'cold_start',
      shelves: popularItems.length > 0
        ? [
            {
              id: 'popular_catalog',
              title: 'Popular on OmniStream',
              subtitle: 'Start playing or liking tracks to personalize your shelves',
              items: popularItems.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
            },
          ]
        : [],
      autoQueue: autoQueueItems.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
    };
  }

  // Gather all track IDs referenced by signals so we can compute artist/genre affinities
  const signalTrackIds = [];
  for (const row of signals.historyRows) {
    if (row.master_track_id != null) signalTrackIds.push(Number(row.master_track_id));
  }
  for (const row of signals.feedbackRows) {
    if (row.master_track_id != null) signalTrackIds.push(Number(row.master_track_id));
  }
  for (const row of signals.likedRows) signalTrackIds.push(Number(row.master_track_id));
  for (const row of signals.savedRows) signalTrackIds.push(Number(row.master_track_id));
  for (const row of signals.playlistRows) signalTrackIds.push(Number(row.master_track_id));

  const trackMetaMap = await fetchSignalTrackMetadata(signalTrackIds, userId);

  const artistAffinity = new Map(); // artistId -> { score, name, followed, fromPlays, fromCompletions }
  const genreAffinity = new Map(); // genreId -> { score, name }
  const providerAffinity = new Map(); // provider -> score
  const trackScoreBias = new Map(); // masterTrackId -> { positive, penalty, liked, saved, playlist, blend, completed, skipped }

  const ensureTrackBias = (mtId) => {
    let entry = trackScoreBias.get(mtId);
    if (!entry) {
      entry = {
        positive: 0,
        penalty: 0,
        liked: false,
        saved: false,
        playlist: false,
        blend: false,
        completed: false,
        skipped: false,
      };
      trackScoreBias.set(mtId, entry);
    }
    return entry;
  };

  const addArtistScore = (artistId, name, delta, flags = {}) => {
    if (!Number.isInteger(artistId) || artistId <= 0) return;
    let entry = artistAffinity.get(artistId);
    if (!entry) {
      entry = { score: 0, name: name || '', followed: false, fromPlays: false, fromCompletions: false };
      artistAffinity.set(artistId, entry);
    }
    if (name && !entry.name) entry.name = name;
    entry.score = clamp(entry.score + delta, -6, 18);
    if (flags.followed) entry.followed = true;
    if (flags.fromPlays) entry.fromPlays = true;
    if (flags.fromCompletions) entry.fromCompletions = true;
  };

  const addGenreScore = (genreId, name, delta) => {
    if (!Number.isInteger(genreId) || genreId <= 0) return;
    if (String(name || '').toLowerCase() === 'unclassified') return;
    let entry = genreAffinity.get(genreId);
    if (!entry) {
      entry = { score: 0, name: name || '' };
      genreAffinity.set(genreId, entry);
    }
    if (name && !entry.name) entry.name = name;
    entry.score = clamp(entry.score + delta, -4, 14);
  };

  const addProviderScore = (provider, delta) => {
    if (!provider || provider === 'Local_Upload') return;
    const prev = providerAffinity.get(provider) || 0;
    providerAffinity.set(provider, clamp(prev + delta, -4, 12));
  };

  // 1. Followed artists
  for (const row of signals.artistInterestRows) {
    addArtistScore(Number(row.artist_id), String(row.name || '').trim(), 3.0, { followed: true });
  }

  // 2. Listening history (90d recency decay)
  for (const row of signals.historyRows) {
    const decay = recencyDecay(row.played_at);
    const qualified = Number(row.duration_listened_seconds) >= 30 || Boolean(row.occurrence_id);
    const weight = (qualified ? 1.2 : 0.4) * decay;
    addProviderScore(row.source_used, weight * 0.5);

    const mtId = row.master_track_id != null ? Number(row.master_track_id) : null;
    if (mtId) {
      const bias = ensureTrackBias(mtId);
      bias.positive = clamp(bias.positive + weight, 0, 6);
      const meta = trackMetaMap.get(mtId);
      if (meta) {
        addGenreScore(meta.genre_id, meta.genre_name, weight * 0.7);
        for (const artist of meta.artists) {
          addArtistScore(artist.artist_id, artist.name, weight * 0.9, { fromPlays: true });
        }
      } else if (row.genre_id != null) {
        addGenreScore(Number(row.genre_id), row.genre_name, weight * 0.7);
      }
    }
  }

  // 3. Playback feedback (90d recency decay: completed positive, skipped negative)
  for (const row of signals.feedbackRows) {
    const decay = recencyDecay(row.created_at);
    const mtId = row.master_track_id != null ? Number(row.master_track_id) : null;
    const isCompleted = row.outcome === 'completed';
    const isSkipped = row.outcome === 'skipped';

    if (isCompleted) {
      addProviderScore(row.source_used, 0.8 * decay);
      if (mtId) {
        const bias = ensureTrackBias(mtId);
        bias.completed = true;
        bias.positive = clamp(bias.positive + 2.5 * decay, 0, 8);
        const meta = trackMetaMap.get(mtId);
        if (meta) {
          addGenreScore(meta.genre_id, meta.genre_name, 1.1 * decay);
          for (const artist of meta.artists) {
            addArtistScore(artist.artist_id, artist.name, 1.5 * decay, { fromCompletions: true });
          }
        }
      }
    } else if (isSkipped) {
      if (mtId) {
        const bias = ensureTrackBias(mtId);
        bias.skipped = true;
        bias.penalty = clamp(bias.penalty + 2.4 * decay, 0, 9);
        const meta = trackMetaMap.get(mtId);
        if (meta) {
          addGenreScore(meta.genre_id, meta.genre_name, -0.35 * decay);
          for (const artist of meta.artists) {
            addArtistScore(artist.artist_id, artist.name, -0.4 * decay);
          }
        }
      }
    }
  }

  // 4. Liked tracks
  for (const row of signals.likedRows) {
    const mtId = Number(row.master_track_id);
    const bias = ensureTrackBias(mtId);
    bias.liked = true;
    bias.positive = clamp(bias.positive + 3.5, 0, 10);
    const meta = trackMetaMap.get(mtId);
    if (meta) {
      addGenreScore(meta.genre_id, meta.genre_name, 1.4);
      for (const artist of meta.artists) {
        addArtistScore(artist.artist_id, artist.name, 1.8, { fromPlays: true });
      }
    }
  }

  // 5. Saved tracks
  for (const row of signals.savedRows) {
    const mtId = Number(row.master_track_id);
    const bias = ensureTrackBias(mtId);
    bias.saved = true;
    bias.positive = clamp(bias.positive + 2.0, 0, 10);
    const meta = trackMetaMap.get(mtId);
    if (meta) {
      addGenreScore(meta.genre_id, meta.genre_name, 0.9);
      for (const artist of meta.artists) {
        addArtistScore(artist.artist_id, artist.name, 1.1, { fromPlays: true });
      }
    }
  }

  // 6. Playlists & Blends
  for (const row of signals.playlistRows) {
    const mtId = Number(row.master_track_id);
    const isBlend = row.playlist_type === 'Blend';
    const bias = ensureTrackBias(mtId);
    bias.playlist = true;
    if (isBlend) bias.blend = true;
    bias.positive = clamp(bias.positive + (isBlend ? 2.2 : 1.8), 0, 10);
    const meta = trackMetaMap.get(mtId);
    if (meta) {
      addGenreScore(meta.genre_id, meta.genre_name, isBlend ? 1.0 : 0.8);
      for (const artist of meta.artists) {
        addArtistScore(artist.artist_id, artist.name, isBlend ? 1.2 : 0.9, { fromPlays: true });
      }
    }
  }

  const topArtistIds = [...artistAffinity.entries()]
    .filter(([, v]) => v.score > 0)
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 20)
    .map(([id]) => id);

  const topGenreIds = [...genreAffinity.entries()]
    .filter(([, v]) => v.score > 0)
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 10)
    .map(([id]) => id);

  const preferredProviderEntry = [...providerAffinity.entries()]
    .filter(([, score]) => score >= 1.5)
    .sort((a, b) => b[1] - a[1])[0] || null;

  const candidateRows = await fetchCandidatePool({
    userId,
    topArtistIds,
    topGenreIds,
    signalTrackIds: [...new Set(signalTrackIds)].slice(0, 100),
    limit: 150,
  });

  const scoredCandidates = [];
  for (const row of candidateRows) {
    const track = formatCandidateTrack(row);
    const candidateArtistIds = typeof row.artist_ids === 'string' && row.artist_ids.trim()
      ? row.artist_ids.split(',').map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
      : [];

    let score = 0;
    const reasons = [];

    // Artist affinity
    let bestArtistMatch = null;
    for (const aId of candidateArtistIds) {
      const aff = artistAffinity.get(aId);
      if (aff && aff.score > 0 && (!bestArtistMatch || aff.score > bestArtistMatch.score)) {
        bestArtistMatch = aff;
      }
    }
    if (bestArtistMatch) {
      score += bestArtistMatch.score * 1.4;
      if (bestArtistMatch.followed) {
        reasons.push({ kind: 'followed_artist', label: `Because you follow ${bestArtistMatch.name}` });
      } else if (bestArtistMatch.fromCompletions) {
        reasons.push({ kind: 'completed_recently', label: `Because you finished tracks by ${bestArtistMatch.name}` });
      } else {
        reasons.push({ kind: 'artist_affinity', label: `Because you listen to ${bestArtistMatch.name}` });
      }
    }

    // Genre affinity
    const gAff = track.genre_id != null ? genreAffinity.get(track.genre_id) : null;
    if (gAff && gAff.score > 0 && gAff.name) {
      score += gAff.score * 0.9;
      reasons.push({ kind: 'genre_affinity', label: `Matches your ${gAff.name} listening` });
    }

    // Track-level positive & negative signals
    const bias = trackScoreBias.get(track.master_track_id);
    let heavilySkipped = false;
    if (bias) {
      score += bias.positive * 0.65;
      score -= bias.penalty * 1.5;
      if (bias.penalty >= 2.0 && bias.penalty > bias.positive) {
        heavilySkipped = true;
      }
      if (bias.completed) {
        reasons.push({ kind: 'completed_recently', label: 'Recently completed playback' });
      } else if (bias.liked) {
        reasons.push({ kind: 'liked_library', label: 'In your liked tracks' });
      } else if (bias.blend) {
        reasons.push({ kind: 'playlist_blend', label: 'From your shared blends' });
      } else if (bias.playlist) {
        reasons.push({ kind: 'playlist_blend', label: 'From your playlists' });
      } else if (bias.saved) {
        reasons.push({ kind: 'liked_library', label: 'In your saved library' });
      }
    }

    // Provider preference
    if (preferredProviderEntry && track.available_platforms.includes(preferredProviderEntry[0])) {
      score += 0.75;
      if (reasons.length < 2) {
        reasons.push({ kind: 'provider_preference', label: `Available on ${preferredProviderEntry[0]}` });
      }
    }

    // Modest catalog popularity tie-breaker
    score += Math.log10(Math.max(1, track.total_plays + 1)) * 0.35;

    if (reasons.length === 0) {
      reasons.push({ kind: 'catalog_popular', label: 'Popular in OmniStream catalog' });
    }

    // Deduplicate reason kinds and cap to 2 crisp reasons
    const uniqueReasons = [];
    const seenKinds = new Set();
    for (const r of reasons) {
      if (!seenKinds.has(r.kind)) {
        seenKinds.add(r.kind);
        uniqueReasons.push(r);
      }
      if (uniqueReasons.length >= 2) break;
    }

    scoredCandidates.push({
      track,
      score,
      reasons: uniqueReasons,
      heavilySkipped,
      hasArtistSignal: Boolean(bestArtistMatch),
      hasLibrarySignal: Boolean(bias && (bias.liked || bias.saved || bias.playlist || bias.blend || bias.completed)),
    });
  }

  scoredCandidates.sort((a, b) => b.score - a.score || b.track.total_plays - a.track.total_plays || a.track.master_track_id - b.track.master_track_id);

  const nonSkipped = scoredCandidates.filter((c) => !c.heavilySkipped);
  const forYouEntries = selectDiverseItems(nonSkipped.length > 0 ? nonSkipped : scoredCandidates, safeLimit);

  const artistEntries = selectDiverseItems(
    nonSkipped.filter((c) => c.hasArtistSignal),
    safeLimit
  );

  const libraryEntries = selectDiverseItems(
    nonSkipped.filter((c) => c.hasLibrarySignal),
    safeLimit
  );

  const shelves = [];
  if (forYouEntries.length > 0) {
    shelves.push({
      id: 'for_you',
      title: 'Recommended For You',
      subtitle: 'Ranked from your recent listening, completions, likes, and follows',
      items: forYouEntries.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
    });
  }
  if (artistEntries.length > 0) {
    shelves.push({
      id: 'artist_picks',
      title: 'From Artists You Follow & Play',
      subtitle: 'Playable catalog tracks from artists in your taste profile',
      items: artistEntries.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
    });
  }
  if (libraryEntries.length > 0) {
    shelves.push({
      id: 'from_library_and_blends',
      title: 'From Your Library & Blends',
      subtitle: 'Favorites from your liked tracks, playlists, and blends',
      items: libraryEntries.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
    });
  }

  const autoQueueEntries = spaceAdjacentArtists(
    selectDiverseItems(nonSkipped.length > 0 ? nonSkipped : scoredCandidates, safeLimit, MAX_PER_ARTIST_PER_SHELF)
  );

  return {
    mode: 'personalized',
    shelves,
    autoQueue: autoQueueEntries.map((e) => ({ track: toWireTrack(e.track), reasons: e.reasons })),
  };
}

module.exports = {
  clampLimit,
  recencyDecay,
  getRecommendations,
};
