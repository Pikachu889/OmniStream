function normalizeArtistName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function containsArtistPhrase(value, artistName) {
  const normalizedValue = ` ${normalizeArtistName(value)} `;
  const normalizedArtist = normalizeArtistName(artistName);
  return Boolean(normalizedArtist && normalizedValue.includes(` ${normalizedArtist} `));
}

export function isPlayableArtistSearchResult(track, artistName) {
  if (track?.playable !== true) return false;
  const artistCredits = Array.isArray(track?.artists)
    ? track.artists
    : String(track?.artists || '').split(',');
  if (artistCredits.some((credit) => normalizeArtistName(credit) === normalizeArtistName(artistName))) {
    return true;
  }

  if (track?.provider !== 'YouTube') return false;
  return artistCredits.some((credit) => containsArtistPhrase(credit, artistName))
    || containsArtistPhrase(track?.title, artistName);
}
