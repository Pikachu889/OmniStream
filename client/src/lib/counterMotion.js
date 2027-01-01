export function resolveCounterTransition({
  prevValue,
  nextValue,
  hasMounted = false,
  reduceMotion = false,
} = {}) {
  if (!hasMounted || reduceMotion) {
    return { animate: false, direction: 'none' };
  }
  const prev = Number(prevValue);
  const next = Number(nextValue);
  if (!Number.isFinite(prev) || !Number.isFinite(next) || prev === next) {
    return { animate: false, direction: 'none' };
  }
  return {
    animate: true,
    direction: next > prev ? 'up' : 'down',
  };
}
