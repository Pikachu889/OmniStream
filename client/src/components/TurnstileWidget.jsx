import { useEffect, useRef, useState } from 'react';

let scriptPromise;

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-omnistream-turnstile]');
    const script = existing || document.createElement('script');
    const cleanup = () => { scriptPromise = null; };
    script.addEventListener('load', () => {
      if (window.turnstile) resolve(window.turnstile);
      else { cleanup(); reject(new Error('Security check failed to load.')); }
    }, { once: true });
    script.addEventListener('error', () => {
      cleanup();
      reject(new Error('Security check failed to load.'));
    }, { once: true });
    if (!existing) {
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.defer = true;
      script.dataset.omnistreamTurnstile = 'true';
      document.head.appendChild(script);
    }
  });
  return scriptPromise;
}

export default function TurnstileWidget({ action, resetVersion = 0, onToken, onError }) {
  const containerRef = useRef(null);
  const widgetIdRef = useRef(null);
  const callbacksRef = useRef({ onToken, onError });
  callbacksRef.current = { onToken, onError };
  const [loadError, setLoadError] = useState('');
  const siteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY || '';

  useEffect(() => {
    let cancelled = false;
    if (!siteKey || !containerRef.current) return undefined;
    setLoadError('');
    callbacksRef.current.onToken('');
    loadTurnstile()
      .then((turnstile) => {
        if (cancelled || !containerRef.current) return;
        widgetIdRef.current = turnstile.render(containerRef.current, {
          sitekey: siteKey,
          action,
          theme: 'dark',
          callback: (token) => { if (!cancelled) callbacksRef.current.onToken(token); },
          'expired-callback': () => { if (!cancelled) callbacksRef.current.onToken(''); },
          'timeout-callback': () => { if (!cancelled) callbacksRef.current.onToken(''); },
          'error-callback': () => {
            if (cancelled) return;
            callbacksRef.current.onToken('');
            setLoadError('Security check failed. Retry the widget or reload the page.');
            callbacksRef.current.onError?.('Security check failed. Retry the widget or reload the page.');
          },
        });
      })
      .catch((error) => {
        if (cancelled) return;
        setLoadError(error.message || 'Security check failed to load.');
        callbacksRef.current.onError?.(error.message || 'Security check failed to load.');
      });
    return () => {
      cancelled = true;
      if (widgetIdRef.current != null && window.turnstile) {
        window.turnstile.remove(widgetIdRef.current);
        widgetIdRef.current = null;
      }
    };
  }, [siteKey, action, resetVersion]);

  if (!siteKey) {
    return <p role="alert" className="field-hint text-demo">Security verification is not configured for this frontend.</p>;
  }
  return (
    <div className="form-row">
      <span className="field-label">Security check</span>
      <div ref={containerRef} className="turnstile-widget" aria-live="polite" />
      {loadError && <p role="alert" className="field-hint text-demo">{loadError}</p>}
    </div>
  );
}
