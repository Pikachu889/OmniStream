function ProviderGlyph({ platform }) {
  if (platform === 'Spotify') {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <path d="M5 9.2c4.5-1.4 9.7-1.1 14 .9" />
        <path d="M6.4 13.2c3.7-1.1 7.9-.8 11.4.8" />
        <path d="M7.8 17c2.9-.8 6.1-.5 8.8.7" />
      </svg>
    );
  }
  if (platform === 'YouTube') {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="3" y="6" width="18" height="12" rx="3" />
        <path d="m10 9.5 5 2.5-5 2.5v-5Z" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (platform === 'SoundCloud') {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 15v-2M6 16v-5M9 16V9" />
        <path d="M12 16h6.2a2.8 2.8 0 0 0 .3-5.6 4.2 4.2 0 0 0-6.5-2.1V16Z" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 15V5M8.5 8.5 12 5l3.5 3.5" />
      <path d="M5 16v2.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V16" />
    </svg>
  );
}

const PROVIDERS = {
  Spotify: { key: 'spotify', label: 'Spotify' },
  YouTube: { key: 'youtube', label: 'YouTube' },
  SoundCloud: { key: 'soundcloud', label: 'SoundCloud' },
  Local_Upload: { key: 'local', label: 'Local upload' },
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
        <ProviderGlyph platform={platform} />
      </span>
      {showLabel ? <span>{info.label}</span> : <span className="visually-hidden">{info.label}</span>}
    </span>
  );
}
