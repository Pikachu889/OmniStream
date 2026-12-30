const DEFAULT_PLAYBACK_DURATION_TOLERANCE_MS = 8000;

const VERSION_TAG_PATTERNS = [
  { tag: 'live', re: /\b(?:live|in\s+concert|unplugged)\b/i },
  { tag: 'remix', re: /\b(?:remix|rmx|rework|bootleg|club\s+mix|dub\s+mix)\b/i },
  { tag: 'karaoke', re: /\bkaraoke\b/i },
  { tag: 'instrumental', re: /\binstrumental\b/i },
  { tag: 'acoustic', re: /\bacoustic\b/i },
  { tag: 'cover', re: /\bcover\b/i },
  { tag: 'sped_up', re: /\b(?:sped[\s-]*up|speed[\s-]*up|nightcore)\b/i },
  { tag: 'slowed', re: /\bslowed(?:\s*(?:\+|&|and)?\s*reverb)?\b/i },
  { tag: 'tribute', re: /\btribute\b/i },
];

const ARTIST_VERSION_TAG_PATTERNS = [
  { tag: 'karaoke', re: /\bkaraoke\b/i },
  { tag: 'tribute', re: /\btribute\b/i },
  { tag: 'cover', re: /\bcover\b/i },
];

const PROVIDER_TIE_ORDER = {
  Spotify: 1,
  YouTube: 2,
  SoundCloud: 3,
  Local_Upload: 4,
};

function stripDiacritics(value) {
  if (!value || typeof value !== 'string') return '';
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function normalizeText(value) {
  if (!value || typeof value !== 'string') return '';
  return stripDiacritics(value)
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

function getPlaybackDurationToleranceMs() {
  const raw = Number(process.env.PLAYBACK_FALLBACK_DURATION_TOLERANCE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_PLAYBACK_DURATION_TOLERANCE_MS;
}

function normalizeArtistList(artists) {
  if (Array.isArray(artists)) {
    return artists
      .flatMap((entry) => String(entry || '').split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bx\b)\s*/i))
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (typeof artists === 'string') {
    return artists
      .split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*/i)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function cleanArtistName(name) {
  if (!name || typeof name !== 'string') return '';
  let text = stripDiacritics(name).trim();
  if (!text) return '';

  // Remove trailing YouTube auto-generated / official channel suffixes while preserving camelCase words (e.g. TheWeekndVEVO -> The Weeknd).
  text = text.replace(/\s*[-–—]\s*topic$/i, '');
  text = text.replace(/vevo$/i, '');
  text = text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  text = text.replace(
    /\s+(?:topic|official(?:\s+(?:music|channel|artist|audio|video))?|music|records|channel|tv)$/i,
    ''
  );
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractVersionTags(title) {
  const text = stripDiacritics(String(title || ''));
  const tags = new Set();
  for (const { tag, re } of VERSION_TAG_PATTERNS) {
    if (re.test(text)) tags.add(tag);
  }
  return tags;
}

function extractArtistVersionTags(artists) {
  const text = stripDiacritics(
    Array.isArray(artists) ? artists.join(' ') : String(artists || '')
  );
  const tags = new Set();
  for (const { tag, re } of ARTIST_VERSION_TAG_PATTERNS) {
    if (re.test(text)) tags.add(tag);
  }
  return tags;
}

function hasVersionMismatch(target, candidate) {
  const targetTags = extractVersionTags(target?.title);
  const candTags = new Set([
    ...extractVersionTags(candidate?.title),
    ...extractArtistVersionTags(candidate?.artists),
  ]);
  if (targetTags.size !== candTags.size) return true;
  for (const tag of targetTags) {
    if (!candTags.has(tag)) return true;
  }
  return false;
}

function stripFeaturedSegment(title) {
  const text = stripDiacritics(String(title || ''));
  const featured = [];
  let cleaned = text.replace(/\(([^)]*)\)|\[([^\]]*)\]/g, (full, p1, p2) => {
    const inner = p1 || p2 || '';
    const featMatch = inner.match(/^(?:feat\.?|ft\.?|featuring)\s+(.+)$/i);
    if (featMatch) {
      featured.push(featMatch[1].trim());
      return ' ';
    }
    return full;
  });
  const inlineFeat = cleaned.match(/\s+(?:feat\.?|ft\.?|featuring)\s+(.+)$/i);
  if (inlineFeat) {
    featured.push(inlineFeat[1].trim());
    cleaned = cleaned.slice(0, inlineFeat.index);
  }
  return {
    title: cleaned.trim(),
    featuredArtists: featured.flatMap((chunk) => normalizeArtistList(chunk)),
  };
}

function splitArtistTitle(rawTitle) {
  const text = String(rawTitle || '').trim();
  const match = text.match(/^(.+?)\s+[-–—|]\s+(.+)$/);
  if (!match) return null;
  const left = match[1].trim();
  const right = match[2].trim();
  if (!left || !right) return null;
  return { left, right };
}

function computeArtistSimilarity(targetArtists, candidateArtists) {
  const cleanTarget = targetArtists.map(cleanArtistName).filter(Boolean);
  const cleanCand = candidateArtists.map(cleanArtistName).filter(Boolean);
  if (cleanTarget.length === 0 || cleanCand.length === 0) return 0;

  // Compact match catches concatenated channel names like "daftpunk" vs "daft punk".
  const targetCompacts = cleanTarget.map((a) => a.replace(/\s+/g, '')).filter((s) => s.length >= 3);
  const candCompacts = cleanCand.map((a) => a.replace(/\s+/g, '')).filter((s) => s.length >= 3);
  if (targetCompacts.length === 1) {
    const primary = targetCompacts[0];
    if (candCompacts.some((c) => c === primary)) {
      return 1;
    }
  }

  const targetTokens = new Set(cleanTarget.flatMap((a) => a.split(' ')).filter(Boolean));
  const candTokens = new Set(cleanCand.flatMap((a) => a.split(' ')).filter(Boolean));
  if (targetTokens.size === 0 || candTokens.size === 0) return 0;

  let shared = 0;
  for (const token of targetTokens) {
    if (candTokens.has(token)) shared += 1;
  }
  const jaccardMax = shared / Math.max(targetTokens.size, candTokens.size);
  const recall = shared / targetTokens.size;
  if (recall >= 0.999) {
    const precision = shared / candTokens.size;
    return Math.min(1, Math.max(jaccardMax, 0.75 + 0.25 * precision));
  }
  return jaccardMax;
}

function computeNormalizedTitleSimilarity(targetTitle, candidateTitle) {
  const a = normalizeText(stripFeaturedSegment(targetTitle).title);
  const b = normalizeText(stripFeaturedSegment(candidateTitle).title);
  if (!a || !b) return 0;
  if (a === b) return 1;
  return tokenOverlapRatio(a, b);
}

function normalizeIsrc(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function scorePlaybackCandidate(target, candidate, options = {}) {
  if (!target || !candidate) {
    return { eligible: false, score: 0, durationDiffMs: Infinity, isrcAgreed: false, reason: 'missing_data' };
  }
  if (candidate.is_demo || candidate.playable === false) {
    return { eligible: false, score: 0, durationDiffMs: Infinity, isrcAgreed: false, reason: 'unplayable_or_demo' };
  }
  if (hasVersionMismatch(target, candidate)) {
    return { eligible: false, score: 0, durationDiffMs: Infinity, isrcAgreed: false, reason: 'version_mismatch' };
  }

  const toleranceMs = Number.isFinite(Number(options.durationToleranceMs)) && Number(options.durationToleranceMs) > 0
    ? Number(options.durationToleranceMs)
    : getPlaybackDurationToleranceMs();

  const targetFeat = stripFeaturedSegment(target.title);
  const candFeat = stripFeaturedSegment(candidate.title);
  const targetArtists = [...new Set([...normalizeArtistList(target.artists), ...targetFeat.featuredArtists])];
  const baseCandArtists = [...new Set([...normalizeArtistList(candidate.artists), ...candFeat.featuredArtists])];

  // Evaluate direct title and YouTube-style "Artist - Title" split.
  let bestTitleSim = computeNormalizedTitleSimilarity(target.title, candidate.title);
  let effectiveCandArtists = baseCandArtists;

  const split = splitArtistTitle(candidate.title);
  if (split) {
    const leftArtistSim = targetArtists.length > 0
      ? computeArtistSimilarity(targetArtists, normalizeArtistList(split.left))
      : 0;
    const rightTitleSim = computeNormalizedTitleSimilarity(target.title, split.right);
    if (leftArtistSim >= 0.5 && rightTitleSim >= bestTitleSim) {
      bestTitleSim = rightTitleSim;
      effectiveCandArtists = [...new Set([...baseCandArtists, ...normalizeArtistList(split.left)])];
    } else if (rightTitleSim > bestTitleSim && leftArtistSim >= 0.35) {
      bestTitleSim = rightTitleSim;
      effectiveCandArtists = [...new Set([...baseCandArtists, ...normalizeArtistList(split.left)])];
    }
  }

  const artistSim = targetArtists.length > 0
    ? computeArtistSimilarity(targetArtists, effectiveCandArtists)
    : 0;

  const targetIsrc = normalizeIsrc(target.isrc || target.isrc_code);
  const candIsrc = normalizeIsrc(candidate.isrc || candidate.isrc_code);
  const exactIsrcMatch = Boolean(targetIsrc && candIsrc && targetIsrc === candIsrc);

  const targetMs = Number(target.duration_ms) || (Number(target.duration_seconds) || 0) * 1000;
  const candMs = Number(candidate.duration_ms) || (Number(candidate.duration_seconds) || 0) * 1000;
  const durationDiffMs = targetMs > 0 && candMs > 0 ? Math.abs(targetMs - candMs) : Infinity;

  if (candMs <= 0 && !exactIsrcMatch) {
    return { eligible: false, score: 0, durationDiffMs: Infinity, isrcAgreed: false, reason: 'missing_duration' };
  }
  if (targetMs > 0 && candMs > 0 && durationDiffMs > toleranceMs) {
    return { eligible: false, score: 0, durationDiffMs, isrcAgreed: false, reason: 'duration_mismatch' };
  }

  if (bestTitleSim < 0.6) {
    return { eligible: false, score: 0, durationDiffMs, isrcAgreed: false, reason: 'title_mismatch' };
  }
  if (targetArtists.length > 0 && artistSim < 0.35) {
    return { eligible: false, score: 0, durationDiffMs, isrcAgreed: false, reason: 'artist_mismatch' };
  }

  const titlePoints = bestTitleSim >= 0.999 ? 55 : Math.round(bestTitleSim * 50);
  const artistPoints = targetArtists.length > 0 ? Math.round(artistSim * 30) : 0;
  let durationPoints = 0;
  if (targetMs > 0 && candMs > 0) {
    if (durationDiffMs <= 2000) durationPoints = 15;
    else if (durationDiffMs <= 5000) durationPoints = 12;
    else durationPoints = 10;
  } else if (exactIsrcMatch) {
    durationPoints = 10;
  }

  let score = Math.min(100, titlePoints + artistPoints + durationPoints);
  let isrcAgreed = false;

  if (exactIsrcMatch) {
    isrcAgreed = true;
    score = 100;
  } else {
    if (targetArtists.length === 0) {
      score = Math.min(score, 75);
    }
    if (targetMs <= 0) {
      score = Math.min(score, 80);
    }
  }

  return {
    eligible: true,
    score,
    durationDiffMs: Number.isFinite(durationDiffMs) ? durationDiffMs : 0,
    isrcAgreed,
    reason: 'scored',
  };
}

function findBestPlaybackMatch(target, candidates = [], options = {}) {
  const minConfidence = Number.isFinite(Number(options.minConfidence)) ? Number(options.minConfidence) : 85;
  const qualified = [];

  for (const candidate of candidates) {
    const scored = scorePlaybackCandidate(target, candidate, options);
    if (scored.eligible && scored.score >= minConfidence) {
      qualified.push({ ...scored, candidate });
    }
  }

  if (qualified.length === 0) {
    return { matched: false, candidate: null, score: 0, durationDiffMs: Infinity, isrcAgreed: false, reason: 'no_qualified_match' };
  }

  qualified.sort((a, b) => {
    if (a.isrcAgreed !== b.isrcAgreed) return a.isrcAgreed ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    if (a.durationDiffMs !== b.durationDiffMs) return a.durationDiffMs - b.durationDiffMs;
    const orderA = PROVIDER_TIE_ORDER[a.candidate.provider] || 99;
    const orderB = PROVIDER_TIE_ORDER[b.candidate.provider] || 99;
    return orderA - orderB;
  });

  if (qualified.length >= 2) {
    const [first, second] = qualified;
    if (
      !first.isrcAgreed &&
      first.candidate.provider === second.candidate.provider &&
      first.candidate.external_id !== second.candidate.external_id &&
      first.score - second.score <= 2 &&
      Math.abs(first.durationDiffMs - second.durationDiffMs) <= 1000 &&
      first.score < 95
    ) {
      return {
        matched: false,
        candidate: null,
        score: first.score,
        durationDiffMs: first.durationDiffMs,
        isrcAgreed: false,
        reason: 'ambiguous_tie',
      };
    }
  }

  const winner = qualified[0];
  return {
    matched: true,
    candidate: winner.candidate,
    score: winner.score,
    durationDiffMs: winner.durationDiffMs,
    isrcAgreed: winner.isrcAgreed,
    reason: 'matched',
  };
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
  DEFAULT_PLAYBACK_DURATION_TOLERANCE_MS,
  getPlaybackDurationToleranceMs,
  stripDiacritics,
  normalizeText,
  tokenOverlapRatio,
  cleanArtistName,
  extractVersionTags,
  hasVersionMismatch,
  scorePlaybackCandidate,
  findBestPlaybackMatch,
  scoreCandidate,
  findBestCandidateMatch,
  lookupMusicBrainzByIsrc,
};
