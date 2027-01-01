import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { HeartIcon } from './Icons';
import { getLikeKey, likesStore, useLikeState } from '../../lib/likes';
import { shouldTriggerLikeBurst } from '../../lib/likeBurst';

export default function LikeButton({
  track,
  authToken = '',
  onRequireAuth,
  onError,
  size = 15,
  className = '',
  showLabel = false,
}) {
  const key = getLikeKey(track);
  const { liked, pending } = useLikeState(track);
  const reduceMotion = useReducedMotion();
  const [burstSeq, setBurstSeq] = useState(0);
  const burstTimerRef = useRef(0);

  useEffect(() => {
    setBurstSeq(0);
    if (burstTimerRef.current) {
      window.clearTimeout(burstTimerRef.current);
      burstTimerRef.current = 0;
    }
  }, [key]);

  useEffect(() => {
    if (!liked || reduceMotion) {
      setBurstSeq(0);
      if (burstTimerRef.current) {
        window.clearTimeout(burstTimerRef.current);
        burstTimerRef.current = 0;
      }
    }
  }, [liked, reduceMotion]);

  useEffect(() => () => {
    if (burstTimerRef.current) {
      window.clearTimeout(burstTimerRef.current);
      burstTimerRef.current = 0;
    }
  }, []);

  if (!track || !key) return null;

  const titleText = track.title || 'track';
  const label = liked
    ? `Remove ${titleText} from Liked Songs`
    : `Save ${titleText} to Liked Songs`;

  async function handleClick(event) {
    event.stopPropagation();
    if (!authToken) {
      onRequireAuth?.();
      return;
    }
    const wasLiked = liked;
    const wasPending = pending;
    try {
      const promise = likesStore.toggleLike(track, {
        token: authToken,
        onError: (err) => {
          setBurstSeq(0);
          onError?.(err?.message || 'Could not update like state.');
        },
      });
      const acceptedOptimistically = likesStore.getLiked(track) === true;
      if (
        shouldTriggerLikeBurst({
          wasLiked,
          hasAuthToken: Boolean(authToken),
          isPending: wasPending,
          reduceMotion,
          acceptedOptimistically,
        })
      ) {
        setBurstSeq((prev) => prev + 1);
        if (burstTimerRef.current) window.clearTimeout(burstTimerRef.current);
        burstTimerRef.current = window.setTimeout(() => {
          setBurstSeq(0);
          burstTimerRef.current = 0;
        }, 420);
      } else {
        setBurstSeq(0);
      }
      await promise;
    } catch (err) {
      setBurstSeq(0);
      if (err?.code === 'AUTH_REQUIRED') {
        onRequireAuth?.();
      }
    }
  }

  const showBurst = burstSeq > 0 && liked && !reduceMotion;

  return (
    <button
      type="button"
      onClick={handleClick}
      disabled={pending}
      aria-pressed={liked}
      aria-label={label}
      title={liked ? 'Liked' : 'Like'}
      className={`like-btn ${liked ? 'is-liked' : ''} ${pending ? 'is-pending' : ''} ${className}`.trim()}
    >
      <span
        key={showBurst ? `burst-${burstSeq}` : 'steady'}
        className={`like-btn-glyph${showBurst ? ' is-bursting' : ''}`}
        onAnimationEnd={() => setBurstSeq(0)}
      >
        {showBurst && (
          <svg
            className="like-burst-ring"
            viewBox="0 0 32 32"
            width={size + 14}
            height={size + 14}
            aria-hidden="true"
            focusable="false"
          >
            <circle cx="16" cy="16" r="10" fill="none" stroke="currentColor" strokeWidth="1.5" />
            <path d="M16 2v4M16 26v4M2 16h4M26 16h4M6.1 6.1l2.8 2.8M23.1 23.1l2.8 2.8M25.9 6.1l-2.8 2.8M8.9 23.1l-2.8 2.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        )}
        <HeartIcon width={size} height={size} filled={liked} />
      </span>
      {showLabel && <span>{liked ? 'Liked' : 'Like'}</span>}
    </button>
  );
}
