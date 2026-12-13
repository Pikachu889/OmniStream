const PROVIDERS = {
  Spotify: { key: 'spotify', label: 'Spotify', short: 'S' },
  YouTube: { key: 'youtube', label: 'YouTube', short: 'Y' },
  SoundCloud: { key: 'soundcloud', label: 'SoundCloud', short: 'SC' },
  Local_Upload: { key: 'local', label: 'Local upload', short: 'L' },
};

export function providerLabel(platform) {
  return PROVIDERS[platform]?.label || platform || 'Source';
}

export default function ProviderMark({ platform, showLabel = true, className = '' }) {
  const info = PROVIDERS[platform];
  if (!info) return null;
  return (
    <span className={`provider provider-${info.key} ${className}`.trim()}>
      <span className="provider-tile" aria-hidden="true">
        {info.short}
      </span>
      {showLabel ? <span>{info.label}</span> : <span className="visually-hidden">{info.label}</span>}
    </span>
  );
}
