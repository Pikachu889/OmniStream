export function shouldTriggerLikeBurst({
  wasLiked = false,
  hasAuthToken = false,
  isPending = false,
  reduceMotion = false,
  acceptedOptimistically = false,
} = {}) {
  return Boolean(
    !wasLiked &&
    hasAuthToken &&
    !isPending &&
    !reduceMotion &&
    acceptedOptimistically
  );
}
