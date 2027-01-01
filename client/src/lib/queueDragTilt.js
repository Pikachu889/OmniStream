export const MAX_QUEUE_DRAG_TILT_DEG = 3;

export function isTiltEligiblePointer(pointerType) {
  return pointerType === 'mouse' || pointerType === 'pen';
}

export function computeQueueDragTilt({
  deltaY = 0,
  deltaTimeMs = 16,
  pointerType = '',
  reduceMotion = false,
  prevTiltDeg = 0,
} = {}) {
  if (reduceMotion || !isTiltEligiblePointer(pointerType)) return 0;

  const dy = Number(deltaY);
  const dt = Number(deltaTimeMs);
  const prev = Number.isFinite(Number(prevTiltDeg)) ? Number(prevTiltDeg) : 0;

  if (!Number.isFinite(dy) || !Number.isFinite(dt) || dt <= 0) {
    return Math.abs(prev * 0.65) < 0.08 ? 0 : Math.round(prev * 0.65 * 100) / 100;
  }

  // Convert px/ms velocity into a restrained, damped angle capped to [-3, 3] deg
  const velocityPxPerMs = dy / Math.max(dt, 8);
  const target = Math.max(
    -MAX_QUEUE_DRAG_TILT_DEG,
    Math.min(MAX_QUEUE_DRAG_TILT_DEG, velocityPxPerMs * 1.4)
  );
  const blended = prev * 0.45 + target * 0.55;
  const clamped = Math.max(
    -MAX_QUEUE_DRAG_TILT_DEG,
    Math.min(MAX_QUEUE_DRAG_TILT_DEG, blended)
  );

  if (Math.abs(clamped) < 0.08) return 0;
  return Math.round(clamped * 100) / 100;
}
