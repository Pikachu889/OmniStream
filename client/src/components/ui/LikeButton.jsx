import { HeartIcon } from './Icons';
import { getLikeKey, likesStore, useLikeState } from '../../lib/likes';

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
    try {
      await likesStore.toggleLike(track, {
        token: authToken,
        onError: (err) => onError?.(err?.message || 'Could not update like state.'),
      });
    } catch (err) {
      if (err?.code === 'AUTH_REQUIRED') {
        onRequireAuth?.();
      }
    }
  }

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
      <HeartIcon width={size} height={size} filled={liked} />
      {showLabel && <span>{liked ? 'Liked' : 'Like'}</span>}
    </button>
  );
}
