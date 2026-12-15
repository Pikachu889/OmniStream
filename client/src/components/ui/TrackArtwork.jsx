import { useEffect, useState } from 'react';
import { MusicIcon } from './Icons';

function hashString(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) | 0;
  }
  return Math.abs(hash);
}

const TONE_CLASSES = [
  'art-tone-signal',
  'art-tone-indigo',
  'art-tone-coral',
  'art-tone-amber',
  'art-tone-emerald',
  'art-tone-violet',
  'art-tone-crimson',
  'art-tone-slate',
];

function isPlaceholderUrl(url) {
  if (!url || typeof url !== 'string') return true;
  const trimmed = url.trim();
  if (!trimmed) return true;
  return trimmed.includes('cdn.omnistream.local');
}

export default function TrackArtwork({
  src,
  title = '',
  artists = '',
  size = 40,
  className = '',
  active = false,
  circle = false,
}) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const validSrc = !failed && !isPlaceholderUrl(src);
  const seed = `${title}|${artists}`;
  const toneClass = TONE_CLASSES[hashString(seed) % TONE_CLASSES.length];
  const initial = (String(title || artists || 'O').trim().charAt(0) || 'O').toUpperCase();

  return (
    <span
      className={`track-art ${toneClass} ${active ? 'is-active' : ''} ${circle ? 'is-circle' : ''} ${className}`.trim()}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {validSrc ? (
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="track-art-fallback">
          <svg className="track-art-rings" viewBox="0 0 48 48" fill="none">
            <circle cx="24" cy="24" r="19" stroke="currentColor" strokeOpacity="0.18" strokeWidth="1" />
            <circle cx="24" cy="24" r="12" stroke="currentColor" strokeOpacity="0.12" strokeWidth="1" />
          </svg>
          <span className="track-art-glyph">
            {size >= 72 ? <MusicIcon width={Math.round(size * 0.34)} height={Math.round(size * 0.34)} /> : initial}
          </span>
        </span>
      )}
    </span>
  );
}

export function PlaylistMosaic({
  tracks = [],
  title = '',
  owner = '',
  coverArtUrl = null,
  size = 180,
  className = '',
}) {
  const slices = tracks.slice(0, 4);
  if (slices.length >= 4) {
    return (
      <span
        className={`playlist-mosaic ${className}`.trim()}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        {slices.map((t, i) => (
          <TrackArtwork
            key={`${t.master_track_id || t.title}-${i}`}
            src={t.cover_art_url || t.artwork_url}
            title={t.title}
            artists={t.artists}
            size={Math.floor(size / 2)}
            className="mosaic-tile"
          />
        ))}
      </span>
    );
  }
  return (
    <TrackArtwork
      src={coverArtUrl || slices[0]?.cover_art_url || slices[0]?.artwork_url}
      title={title}
      artists={owner}
      size={size}
      className={`shadow-art ${className}`.trim()}
    />
  );
}
