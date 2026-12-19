function normalizeText(value) {
  if (!value || typeof value !== 'string') return '';
  return value
    .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenOverlapRatio(aStr, bStr) {
  const aTokens = new Set(normalizeText(aStr).split(' ').filter(Boolean));
  const bTokens = new Set(normalizeText(bStr).split(' ').filter(Boolean));
  if (aTokens.size === 0 || bTokens.size === 0) return 0;
  let shared = 0;
  for (const t of aTokens) {
    if (bTokens.has(t)) shared += 1;
  }
  return shared / Math.max(aTokens.size, bTokens.size);
}

function scoreCandidate(incoming, candidate) {
  const normInTitle = normalizeText(incoming.title);
  const normCandTitle = normalizeText(candidate.title);
  if (!normInTitle || !normCandTitle) {
    return { score: 0 };
  }

  let score = 0;
  if (normInTitle === normCandTitle) {
    score += 55;
  } else {
    const titleRatio = tokenOverlapRatio(incoming.title, candidate.title);
    score += Math.round(titleRatio * 50);
  }

  const inArtists = Array.isArray(incoming.artists)
    ? incoming.artists.join(' ')
    : String(incoming.artists || '');
  const candArtists = String(candidate.artists || '');
  const artistRatio = tokenOverlapRatio(inArtists, candArtists);
  score += Math.round(artistRatio * 30);

  const inMs = Number(incoming.duration_ms) || 0;
  const candMs = (Number(candidate.duration_seconds) || 0) * 1000;
  if (inMs > 0 && candMs > 0) {
    const diffMs = Math.abs(inMs - candMs);
    if (diffMs <= 3000) score += 15;
    else if (diffMs <= 8000) score += 8;
    else if (diffMs > 20000) score -= 15;
  }

  return { score: Math.max(0, Math.min(100, score)) };
}

function findBestCandidateMatch(incoming, candidates = []) {
  let best = null;
  let bestScore = 0;

  for (const cand of candidates) {
    if (cand.is_demo) continue; // Never merge real provider tracks into demo fixtures
    const { score } = scoreCandidate(incoming, cand);
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  if (!best || bestScore < 60) {
    return { outcome: 'no_match', master_track_id: null, match_score: bestScore };
  }
  if (bestScore >= 90) {
    return { outcome: 'auto_match', master_track_id: best.master_track_id, match_score: bestScore };
  }
  return { outcome: 'ambiguous', master_track_id: best.master_track_id, match_score: bestScore };
}

async function lookupMusicBrainzByIsrc(isrc) {
  if (!isrc || typeof isrc !== 'string') return null;
  try {
    const res = await fetch(
      `https://musicbrainz.org/ws/2/recording?query=isrc:${encodeURIComponent(isrc.trim())}&fmt=json&limit=1`,
      {
        headers: {
          'User-Agent': 'OmniStream/1.0 (https://omnistream.local; academic-project)',
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(4000),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const rec = data.recordings?.[0];
    if (!rec) return null;
    return {
      mbid: rec.id,
      title: rec.title,
      length_ms: rec.length || null,
    };
  } catch {
    return null;
  }
}

module.exports = {
  normalizeText,
  tokenOverlapRatio,
  scoreCandidate,
  findBestCandidateMatch,
  lookupMusicBrainzByIsrc,
};
