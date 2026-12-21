import { useCallback, useEffect, useRef, useState } from 'react';

const INTRO_CUTOFF_SECONDS = 1.84;
const FADE_OUT_MS = 360;

function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export default function StartupIntro() {
  const [visible, setVisible] = useState(() => !prefersReducedMotion());
  const [exiting, setExiting] = useState(false);
  const finished = useRef(false);
  const removeTimer = useRef(null);
  const videoRef = useRef(null);

  const finish = useCallback(() => {
    if (finished.current) return;
    finished.current = true;
    setExiting(true);
    removeTimer.current = window.setTimeout(() => setVisible(false), FADE_OUT_MS);
  }, []);

  const startPlayback = useCallback((event) => {
    try {
      const playback = event.currentTarget.play();
      if (playback?.catch) playback.catch(finish);
    } catch {
      finish();
    }
  }, [finish]);

  useEffect(() => {
    if (!visible) return undefined;
    const timeout = window.setTimeout(finish, 8000);
    let frameId;
    const stopBeforeMockScene = () => {
      const video = videoRef.current;
      if (video && video.currentTime >= INTRO_CUTOFF_SECONDS) {
        video.pause();
        video.currentTime = INTRO_CUTOFF_SECONDS;
        finish();
        return;
      }
      frameId = window.requestAnimationFrame(stopBeforeMockScene);
    };
    frameId = window.requestAnimationFrame(stopBeforeMockScene);
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') finish();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(timeout);
      window.cancelAnimationFrame(frameId);
      if (removeTimer.current) window.clearTimeout(removeTimer.current);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [finish, visible]);

  if (!visible) return null;

  return (
    <div className={`startup-intro${exiting ? ' is-exiting' : ''}`} role="presentation">
      <video
        ref={videoRef}
        className="startup-intro-video"
        autoPlay
        muted
        playsInline
        preload="auto"
        aria-hidden="true"
        tabIndex={-1}
        onEnded={finish}
        onError={finish}
        onCanPlay={startPlayback}
      >
        <source src="/omnistream-startup.mp4" type="video/mp4" />
      </video>
      <button
        type="button"
        className="startup-intro-skip"
        onClick={finish}
        aria-label="Skip startup animation"
      >
        Skip intro
      </button>
    </div>
  );
}
