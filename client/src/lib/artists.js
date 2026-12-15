import { isDbTrue } from './format.js';

export function buildArtistDiscographies(tracks = [], starterTracks = []) {
  const byName = new Map();

  function isUsableArtwork(url) {
    return typeof url === 'string' && url.trim() && !url.includes('cdn.omnistream.local');
  }

  function addTrackForArtist(artistName, track) {
    const clean = String(artistName || '').trim();
    if (!clean || clean === 'Unknown artist') return;
    const key = clean.toLowerCase();
    if (!byName.has(key)) {
      byName.set(key, {
        name: clean,
        tracks: [],
        albums: new Set(),
        genres: new Set(),
        artwork_url: null,
        hasPlayable: false,
      });
    }
    const entry = byName.get(key);
    entry.tracks.push(track);
    if (track.album_title) entry.albums.add(track.album_title);
    if (track.genre_name) entry.genres.add(track.genre_name);
    if (!entry.artwork_url) {
      const primaryArtist = String(track.primary_artist_name || '').trim().toLowerCase();
      const artistImageMatches = !primaryArtist || primaryArtist === key;
      if (artistImageMatches && isUsableArtwork(track.artist_image_url)) {
        entry.artwork_url = track.artist_image_url;
      } else if (isUsableArtwork(track.artwork_url)) {
        entry.artwork_url = track.artwork_url;
      } else if (isUsableArtwork(track.cover_art_url)) {
        entry.artwork_url = track.cover_art_url;
      }
    }
    if (track._kind === 'live' || (Number(track.available_sources) || 0) > 0 || !isDbTrue(track.is_demo)) {
      entry.hasPlayable = true;
    }
  }

  for (const item of starterTracks) {
    const liveTrack = {
      ...item,
      ...(item.sources?.[0] || {}),
      _kind: 'live',
      provider: item.sources?.[0]?.platform || 'Spotify',
      playable: true,
    };
    const names = String(item.artists || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const name of names) {
      addTrackForArtist(name, liveTrack);
    }
  }

  for (const track of tracks) {
    const names = String(track.artists || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const name of names) {
      addTrackForArtist(name, track);
    }
  }

  return Array.from(byName.values())
    .map((entry) => ({
      ...entry,
      albums: Array.from(entry.albums),
      genres: Array.from(entry.genres),
      trackCount: entry.tracks.length,
    }))
    .sort((a, b) => {
      if (a.hasPlayable !== b.hasPlayable) return a.hasPlayable ? -1 : 1;
      if (b.trackCount !== a.trackCount) return b.trackCount - a.trackCount;
      return a.name.localeCompare(b.name);
    });
}
