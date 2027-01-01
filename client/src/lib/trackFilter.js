export const MAX_SEARCH_QUERY_CHARS = 100;
export const MAX_QUERY_TOKENS = 8;
export const MAX_CANDIDATE_TOKENS = 24;
export const MAX_SCANNED_CANDIDATES = 500;

const LATIN_FOLD_MAP = {
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
};

// Matches src/backend/services/trackMatcher.js VERSION_TAG_PATTERNS
export const VERSION_TAG_PATTERNS = [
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

export function foldSearchText(value) {
  if (value == null) return '';
  return String(value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[øłđßæœ]/g, (ch) => LATIN_FOLD_MAP[ch] || ch)
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeSearchText(value) {
  const folded = foldSearchText(value);
  if (!folded) return '';
  return folded
    .replace(/(?<=[\p{L}\p{N}\p{M}])['’](?=[\p{L}\p{N}\p{M}])/gu, '')
    .replace(/(?<![\p{L}\p{N}\p{M}])(?:feat\.?|ft\.?|featuring)(?![\p{L}\p{N}\p{M}])/gu, 'feat')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractCoreSearchTokens(value, maxTokens = MAX_CANDIDATE_TOKENS) {
  const normalized = normalizeSearchText(value);
  if (!normalized) return [];
  const tokens = normalized.split(' ').filter((token) => token && token !== 'feat');
  return tokens.slice(0, maxTokens);
}

export function extractVersionTags(value) {
  const text = foldSearchText(value);
  const tags = new Set();
  if (!text) return tags;
  for (const { tag, re } of VERSION_TAG_PATTERNS) {
    if (re.test(text)) tags.add(tag);
  }
  return tags;
}

function stripBracketedVersionText(value) {
  return String(value || '')
    .replace(/\(([^)]*)\)|\[([^\]]*)\]/g, (match, paren, bracket) => {
      const inner = paren || bracket || '';
      return extractVersionTags(inner).size > 0 ? ' ' : match;
    })
    .replace(/\s+[-–—]\s+(.+)$/, (match, suffix) => (extractVersionTags(suffix).size > 0 ? ' ' : match));
}

export function damerauLevenshtein(a, b, maxDistance = Infinity) {
  const s = Array.from(String(a || ''));
  const t = Array.from(String(b || ''));
  const m = s.length;
  const n = t.length;

  if (m === 0) return n <= maxDistance ? n : maxDistance + 1;
  if (n === 0) return m <= maxDistance ? m : maxDistance + 1;
  if (Math.abs(m - n) > maxDistance) return maxDistance + 1;

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) dp[i][0] = i;
  for (let j = 0; j <= n; j += 1) dp[0][j] = j;

  for (let i = 1; i <= m; i += 1) {
    let rowMin = Infinity;
    for (let j = 1; j <= n; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      let best = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        best = Math.min(best, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > maxDistance) return maxDistance + 1;
  }

  return dp[m][n];
}

function tokenDistanceBudget(len) {
  if (len <= 2) return 0;
  if (len <= 5) return 1;
  return 2;
}

function matchTokensWithBudget(queryTokens, candidateTokens, allowTypos) {
  if (queryTokens.length === 0 || candidateTokens.length === 0) return null;
  const maxTotalEdits = Math.min(3, queryTokens.length + 1);
  let totalEdits = 0;
  let exactCount = 0;
  let prefixCount = 0;

  for (const qt of queryTokens) {
    let bestEdit = Infinity;
    let bestKind = null;
    const budget = tokenDistanceBudget(Array.from(qt).length);

    for (const ct of candidateTokens) {
      if (ct === qt) {
        bestEdit = 0;
        bestKind = 'exact';
        break;
      }
      if (ct.startsWith(qt)) {
        if (bestKind !== 'prefix') {
          bestEdit = 0;
          bestKind = 'prefix';
        }
        continue;
      }
      if (allowTypos && budget > 0 && bestKind !== 'exact' && bestKind !== 'prefix') {
        const dist = damerauLevenshtein(qt, ct, Math.min(budget, bestEdit - 1));
        if (dist <= budget && dist < bestEdit) {
          bestEdit = dist;
          bestKind = 'fuzzy';
        }
      }
    }

    if (bestKind == null) return null;
    totalEdits += bestEdit;
    if (totalEdits > maxTotalEdits) return null;
    if (bestKind === 'exact') exactCount += 1;
    else if (bestKind === 'prefix') prefixCount += 1;
  }

  return { totalEdits, exactCount, prefixCount };
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function hasAllTags(candidateTags, requiredTags) {
  for (const tag of requiredTags) {
    if (!candidateTags.has(tag)) return false;
  }
  return true;
}

export function scoreTrackFilterMatch(rawQuery, track, allowTypos = true) {
  const cappedQuery = String(rawQuery || '').slice(0, MAX_SEARCH_QUERY_CHARS);
  const foldedQuery = foldSearchText(cappedQuery);
  const normQuery = normalizeSearchText(cappedQuery);
  if (!normQuery) return 0;

  const queryCoreTokens = extractCoreSearchTokens(cappedQuery, MAX_QUERY_TOKENS);
  if (queryCoreTokens.length === 0) return 0;
  const queryVersionTags = extractVersionTags(cappedQuery);
  const isVersionQuery = queryVersionTags.size > 0;
  const queryCoreNoTags = isVersionQuery
    ? extractCoreSearchTokens(stripBracketedVersionText(cappedQuery), MAX_QUERY_TOKENS)
        .filter((token) => !VERSION_TAG_PATTERNS.some(({ re }) => re.test(token)))
    : queryCoreTokens;

  const rawTitle = String(track?.title || '');
  const rawArtists = Array.isArray(track?.artists) ? track.artists.join(' ') : String(track?.artists || '');
  const rawAlbum = String(track?.album_title || '');
  const rawGenre = String(track?.genre_name || '');

  const foldedTitle = foldSearchText(rawTitle);
  const normTitle = normalizeSearchText(rawTitle);
  const normBaseTitle = normalizeSearchText(stripBracketedVersionText(rawTitle));
  const titleTags = extractVersionTags(rawTitle);
  const isVersionedTrack = titleTags.size > 0;

  const normArtists = normalizeSearchText(rawArtists);
  const normAlbum = normalizeSearchText(rawAlbum);
  const normGenre = normalizeSearchText(rawGenre);

  const titleTokens = extractCoreSearchTokens(rawTitle, MAX_CANDIDATE_TOKENS);
  const baseTitleTokens = extractCoreSearchTokens(stripBracketedVersionText(rawTitle), MAX_CANDIDATE_TOKENS);
  const artistTokens = extractCoreSearchTokens(rawArtists, MAX_CANDIDATE_TOKENS);
  const albumTokens = extractCoreSearchTokens(rawAlbum, MAX_CANDIDATE_TOKENS);
  const genreTokens = extractCoreSearchTokens(rawGenre, 8);
  const combinedTokens = [...new Set([
    ...titleTokens,
    ...artistTokens,
    ...albumTokens,
    ...genreTokens,
  ])].slice(0, MAX_CANDIDATE_TOKENS);

  const normQueryCore = queryCoreTokens.join(' ');
  const normTitleCore = titleTokens.join(' ');
  const normBaseTitleCore = baseTitleTokens.join(' ');
  const normQueryBase = queryCoreNoTags.join(' ');

  let baseScore = 0;

  if (isVersionQuery) {
    const allReqTagsPresent = hasAllTags(titleTags, queryVersionTags);
    const exactTagMatch = setsEqual(titleTags, queryVersionTags);

    if (foldedTitle === foldedQuery) baseScore = 1000;
    else if (normTitle === normQuery) baseScore = 960;
    else if (normQueryBase && normBaseTitleCore === normQueryBase && exactTagMatch) baseScore = 940;
    else if (normQueryBase && normBaseTitleCore === normQueryBase && allReqTagsPresent) baseScore = 900;
    else if (normQueryCore && normTitleCore === normQueryCore) baseScore = 880;
    else if (normQueryBase && normBaseTitle.startsWith(normQueryBase) && allReqTagsPresent) baseScore = 840;
    else if (normTitle.startsWith(normQuery)) baseScore = 800;
    else {
      const titleMatch = matchTokensWithBudget(queryCoreTokens, titleTokens, allowTypos);
      if (titleMatch) {
        baseScore = 760 - titleMatch.totalEdits * 25;
      } else {
        const baseMatch = queryCoreNoTags.length > 0
          ? matchTokensWithBudget(queryCoreNoTags, baseTitleTokens, allowTypos)
          : null;
        if (baseMatch && allReqTagsPresent) {
          baseScore = 740 - baseMatch.totalEdits * 25;
        } else {
          const combinedMatch = matchTokensWithBudget(queryCoreTokens, combinedTokens, allowTypos);
          if (combinedMatch) {
            baseScore = 520 - combinedMatch.totalEdits * 30;
          } else if (allowTypos && normQueryBase && normQueryBase.length >= 4 && allReqTagsPresent) {
            const phraseDist = damerauLevenshtein(normQueryBase, normBaseTitle, 2);
            if (phraseDist <= 2) {
              baseScore = 460 - phraseDist * 40;
            }
          }
        }
      }
    }

    if (baseScore === 0) return 0;
    // Version query: tracks matching all requested version tags MUST outrank plain and mismatched variants
    if (exactTagMatch) return baseScore + 400;
    if (allReqTagsPresent) return baseScore + 300;
    return Math.max(10, baseScore - 200);
  }

  // Plain query (no version tag in query)
  if (!isVersionedTrack && foldedTitle === foldedQuery) {
    baseScore = 1000;
  } else if (!isVersionedTrack && normTitle === normQuery) {
    baseScore = 950;
  } else if (!isVersionedTrack && normTitleCore === normQueryCore) {
    baseScore = 920;
  } else if (!isVersionedTrack && normBaseTitle === normQuery) {
    baseScore = 900;
  } else if (!isVersionedTrack && normBaseTitleCore === normQueryCore) {
    baseScore = 880;
  } else if (isVersionedTrack && (foldedTitle === foldedQuery || normBaseTitle === normQuery || normBaseTitleCore === normQueryCore)) {
    baseScore = 820;
  } else if (!isVersionedTrack && normTitle.startsWith(normQuery)) {
    baseScore = 760;
  } else if (isVersionedTrack && normTitle.startsWith(normQuery)) {
    baseScore = 720;
  } else if (normArtists === normQuery || artistTokens.join(' ') === normQueryCore) {
    baseScore = 660;
  } else if (normArtists.startsWith(normQuery)) {
    baseScore = 620;
  } else if (normAlbum === normQuery || albumTokens.join(' ') === normQueryCore) {
    baseScore = 560;
  } else if (normAlbum.startsWith(normQuery)) {
    baseScore = 520;
  } else if (
    normTitle.includes(normQuery) ||
    normArtists.includes(normQuery) ||
    normAlbum.includes(normQuery) ||
    normGenre.includes(normQuery)
  ) {
    baseScore = isVersionedTrack ? 440 : 480;
  } else {
    const tokenMatch = matchTokensWithBudget(queryCoreTokens, combinedTokens, allowTypos);
    if (tokenMatch) {
      if (tokenMatch.totalEdits === 0) {
        baseScore = (isVersionedTrack ? 400 : 430) + Math.min(30, tokenMatch.exactCount * 8);
      } else {
        baseScore = (isVersionedTrack ? 300 : 340) - tokenMatch.totalEdits * 35;
      }
    } else if (allowTypos && normQuery.length >= 4) {
      const titlePhraseDist = damerauLevenshtein(normQuery, normTitle, 2);
      const basePhraseDist = normBaseTitle !== normTitle
        ? damerauLevenshtein(normQuery, normBaseTitle, 2)
        : titlePhraseDist;
      const bestDist = Math.min(titlePhraseDist, basePhraseDist);
      if (bestDist <= 2) {
        baseScore = (isVersionedTrack ? 220 : 260) - bestDist * 40;
      }
    }
  }

  return Math.max(0, baseScore);
}

export function filterAndRankTracks(rawQuery, tracks = [], tieBreak = null) {
  const cappedQuery = String(rawQuery || '').slice(0, MAX_SEARCH_QUERY_CHARS);
  if (!normalizeSearchText(cappedQuery)) {
    return Array.isArray(tracks) ? [...tracks] : [];
  }

  const limit = Array.isArray(tracks) ? tracks.length : 0;
  const scored = [];
  for (let i = 0; i < limit; i += 1) {
    const track = tracks[i];
    const score = scoreTrackFilterMatch(cappedQuery, track, i < MAX_SCANNED_CANDIDATES);
    if (score > 0) {
      scored.push({ track, score, index: i });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (typeof tieBreak === 'function') {
      const cmp = tieBreak(a.track, b.track);
      if (cmp !== 0) return cmp;
    }
    return a.index - b.index;
  });

  return scored.map((entry) => entry.track);
}
