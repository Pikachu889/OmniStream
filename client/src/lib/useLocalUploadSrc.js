import { useEffect, useState } from 'react';
import { createStreamTicket, resolveApiUrl } from '../api';

export function useLocalUploadSrc(track, stream, authToken) {
  const [localAudioSrc, setLocalAudioSrc] = useState(null);
  const [localNotice, setLocalNotice] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLocalAudioSrc(null);
    setLocalNotice('');

    if (!track || stream?.platform !== 'Local_Upload' || !stream?.stream_uri) {
      return undefined;
    }

    const uploadMatch = stream.stream_uri.match(/^\/api\/uploads\/(\d+)\/stream$/);
    if (!uploadMatch) {
      setLocalAudioSrc(resolveApiUrl(stream.stream_uri));
      return undefined;
    }

    if (!authToken) {
      setLocalNotice('Sign in to stream this upload from your library.');
      return undefined;
    }

    createStreamTicket(uploadMatch[1], authToken)
      .then((res) => {
        if (!cancelled && res?.ticket) {
          setLocalAudioSrc(
            `${resolveApiUrl(stream.stream_uri)}?ticket=${encodeURIComponent(res.ticket)}`
          );
        } else if (!cancelled) {
          setLocalNotice('A temporary stream key could not be created for this upload.');
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLocalNotice(err.message || 'This upload could not be prepared for playback.');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [track, stream?.platform, stream?.stream_uri, authToken]);

  return { localAudioSrc, localNotice };
}
