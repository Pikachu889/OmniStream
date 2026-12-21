import { useEffect, useState } from 'react';

function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export default function StartupIntro() {
  const [visible, setVisible] = useState(() => !prefersReducedMotion());

  useEffect(() => {
    if (!visible) return undefined;
    const timeout = window.setTimeout(() => setVisible(false), 8000);
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') setVisible(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(timeout);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [visible]);

  if (!visible) return null;

  return (
    <div className="startup-intro" role="presentation">
      <video
        className="startup-intro-video"
        autoPlay
        muted
        playsInline
        preload="auto"
        aria-hidden="true"
        tabIndex={-1}
        onEnded={() => setVisible(false)}
        onError={() => setVisible(false)}
      >
        <source src="/omnistream-startup.mp4" type="video/mp4" />
      </video>
      <button
        type="button"
        className="startup-intro-skip"
        onClick={() => setVisible(false)}
        aria-label="Skip startup animation"
      >
        Skip intro
      </button>
    </div>
  );
}
