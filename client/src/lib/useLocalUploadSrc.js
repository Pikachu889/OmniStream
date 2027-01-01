import { useEffect, useRef, useState } from 'react';
import { createStreamTicket, resolveApiUrl } from '../api';

export function useLocalUploadSrc(track, stream, authToken, userId = null, retryNonce = 0) {
  const [localAudioSrc, setLocalAudioSrc] = useState(null);
  const [localNotice, setLocalNotice] = useState('');
  const loadedRef = useRef({
    userKey: '',
    uploadId: '',
    streamUri: '',
    retryNonce: 0,
    src: null,
  });

  useEffect(() => {
    let cancelled = false;

    if (!track || stream?.platform !== 'Local_Upload' || !stream?.stream_uri) {
      loadedRef.current = { userKey: '', uploadId: '', streamUri: '', retryNonce: 0, src: null };
      setLocalAudioSrc(null);
      setLocalNotice('');
      return undefined;
    }

    const userKey = userId != null && String(userId).trim() !== '' ? String(userId).trim() : '';
    const uploadMatch = stream.stream_uri.match(/^\/api\/uploads\/(\d+)\/stream$/);
    if (!uploadMatch) {
      const directSrc = resolveApiUrl(stream.stream_uri);
      loadedRef.current = { userKey, uploadId: '', streamUri: stream.stream_uri, retryNonce, src: directSrc };
      setLocalAudioSrc(directSrc);
      setLocalNotice('');
      return undefined;
    }

    const uploadId = uploadMatch[1];

    // Preserve already-loaded local audio src across same-account authToken refreshes
    const prev = loadedRef.current;
    if (
      prev.src &&
      prev.uploadId === uploadId &&
      prev.streamUri === stream.stream_uri &&
      prev.userKey === userKey &&
      prev.retryNonce === retryNonce
    ) {
      return undefined;
    }

    loadedRef.current = { userKey, uploadId, streamUri: stream.stream_uri, retryNonce, src: null };
    setLocalAudioSrc(null);
    setLocalNotice('');

    if (!authToken) {
      setLocalNotice('Sign in to stream this upload from your library.');
      return undefined;
    }

    createStreamTicket(uploadId, authToken)
      .then((res) => {
        if (!cancelled && res?.ticket) {
          const nextSrc = `${resolveApiUrl(stream.stream_uri)}?ticket=${encodeURIComponent(res.ticket)}`;
          loadedRef.current = { userKey, uploadId, streamUri: stream.stream_uri, retryNonce, src: nextSrc };
          setLocalAudioSrc(nextSrc);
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
  }, [track?.master_track_id, track?.external_id, stream?.platform, stream?.stream_uri, userId, retryNonce, authToken]);

  const loaded = loadedRef.current;
  const userKey = userId != null ? String(userId).trim() : '';
  const matchesCurrentSource = track && stream?.platform === 'Local_Upload'
    && loaded.userKey === userKey && loaded.streamUri === stream.stream_uri
    && loaded.retryNonce === retryNonce;
  return {
    localAudioSrc: matchesCurrentSource && loaded.src === localAudioSrc ? localAudioSrc : null,
    localNotice: matchesCurrentSource ? localNotice : '',
  };
}
