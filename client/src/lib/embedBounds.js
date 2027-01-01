function normalizeRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const left = Number(rect.left);
  const top = Number(rect.top);
  const width = rect.width != null ? Number(rect.width) : (Number(rect.right) - left);
  const height = rect.height != null ? Number(rect.height) : (Number(rect.bottom) - top);
  if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return null;
  }
  const safeW = Math.max(0, width);
  const safeH = Math.max(0, height);
  return {
    top,
    left,
    width: safeW,
    height: safeH,
    right: left + safeW,
    bottom: top + safeH,
  };
}

function intersectRects(a, b) {
  if (!a || !b) return null;
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  if (right <= left || bottom <= top) return null;
  return {
    top,
    left,
    right,
    bottom,
    width: right - left,
    height: bottom - top,
  };
}

function subtractOccluder(visible, occluder) {
  const overlap = intersectRects(visible, occluder);
  if (!overlap) return visible;

  const candidates = [
    // Keep area below occluder (occluder sits at top, e.g. header)
    overlap.bottom < visible.bottom
      ? { top: overlap.bottom, left: visible.left, right: visible.right, bottom: visible.bottom }
      : null,
    // Keep area above occluder (occluder sits at bottom, e.g. player dock / mobile nav)
    overlap.top > visible.top
      ? { top: visible.top, left: visible.left, right: visible.right, bottom: overlap.top }
      : null,
    // Keep area to the right of occluder (e.g. left drawer)
    overlap.right < visible.right
      ? { top: visible.top, left: overlap.right, right: visible.right, bottom: visible.bottom }
      : null,
    // Keep area to the left of occluder (e.g. right drawer)
    overlap.left > visible.left
      ? { top: visible.top, left: visible.left, right: overlap.left, bottom: visible.bottom }
      : null,
  ].filter(Boolean);

  if (candidates.length === 0) return null;

  let best = null;
  let bestArea = -1;
  for (const c of candidates) {
    const w = Math.max(0, c.right - c.left);
    const h = Math.max(0, c.bottom - c.top);
    const area = w * h;
    if (area > bestArea) {
      bestArea = area;
      best = { top: c.top, left: c.left, right: c.right, bottom: c.bottom, width: w, height: h };
    }
  }
  return best && best.width > 0 && best.height > 0 ? best : null;
}

export function getProviderStageDimensions({
  platform = '',
  expanded = false,
  containerWidth = 320,
} = {}) {
  const safeWidth = Number.isFinite(Number(containerWidth)) && Number(containerWidth) > 0
    ? Math.max(120, Math.round(Number(containerWidth)))
    : 320;

  if (platform === 'YouTube') {
    const rawHeight = Math.round((safeWidth * 9) / 16);
    const minH = 120;
    const maxH = expanded ? 504 : 320;
    const height = Math.min(Math.max(rawHeight, minH), maxH);
    return {
      width: safeWidth,
      height,
      minHeight: height,
      aspectRatio: '16 / 9',
    };
  }

  if (platform === 'Spotify') {
    const height = expanded ? 352 : 152;
    return {
      width: safeWidth,
      height,
      minHeight: height,
      aspectRatio: null,
    };
  }

  if (platform === 'SoundCloud') {
    const height = expanded ? 220 : 166;
    return {
      width: safeWidth,
      height,
      minHeight: height,
      aspectRatio: null,
    };
  }

  if (platform === 'Local_Upload') {
    return {
      width: safeWidth,
      height: 84,
      minHeight: 84,
      aspectRatio: null,
    };
  }

  const fallbackHeight = platform ? 124 : 96;
  return {
    width: safeWidth,
    height: fallbackHeight,
    minHeight: fallbackHeight,
    aspectRatio: null,
  };
}

export function computeEmbedHostBounds({
  anchorRect,
  scrollContainerRect = null,
  viewportRect = null,
  occluderRects = [],
  hasBlockingOverlay = false,
  expanded = false,
  isNarrowOverlayPanel = false,
  minVisibleWidth = 120,
  minVisibleHeight = 24,
} = {}) {
  const zIndex = expanded ? 66 : (isNarrowOverlayPanel ? 59 : 35);

  if (hasBlockingOverlay) {
    return {
      parked: true,
      reason: 'blocking_overlay',
      top: 0,
      left: -9999,
      width: 340,
      height: 192,
      visibleRect: null,
      clipPath: 'none',
      zIndex: 0,
    };
  }

  const anchor = normalizeRect(anchorRect);
  if (!anchor || anchor.width <= 0 || anchor.height <= 0) {
    return {
      parked: true,
      reason: 'missing_anchor',
      top: 0,
      left: -9999,
      width: 340,
      height: 192,
      visibleRect: null,
      clipPath: 'none',
      zIndex: 0,
    };
  }

  let visible = { ...anchor };

  const scrollRect = normalizeRect(scrollContainerRect);
  if (scrollRect) {
    visible = intersectRects(visible, scrollRect);
  }

  const vpRect = normalizeRect(viewportRect);
  if (visible && vpRect) {
    visible = intersectRects(visible, vpRect);
  }

  if (visible && Array.isArray(occluderRects)) {
    for (const rawOcc of occluderRects) {
      const occ = normalizeRect(rawOcc);
      if (!occ || occ.width <= 0 || occ.height <= 0) continue;
      visible = subtractOccluder(visible, occ);
      if (!visible) break;
    }
  }

  const safeMinW = Math.max(1, Number(minVisibleWidth) || 120);
  const safeMinH = Math.max(1, Number(minVisibleHeight) || 24);
  if (!visible || visible.width < safeMinW || visible.height < safeMinH) {
    return {
      parked: true,
      reason: 'clipped_out',
      top: 0,
      left: -9999,
      width: 340,
      height: 192,
      visibleRect: visible,
      clipPath: 'none',
      zIndex: 0,
    };
  }

  const insetTop = Math.max(0, Math.round(visible.top - anchor.top));
  const insetRight = Math.max(0, Math.round(anchor.right - visible.right));
  const insetBottom = Math.max(0, Math.round(anchor.bottom - visible.bottom));
  const insetLeft = Math.max(0, Math.round(visible.left - anchor.left));
  const isClipped = insetTop > 0 || insetRight > 0 || insetBottom > 0 || insetLeft > 0;
  const clipPath = isClipped
    ? `inset(${insetTop}px ${insetRight}px ${insetBottom}px ${insetLeft}px round 10px)`
    : 'none';

  return {
    parked: false,
    reason: isClipped ? 'clipped' : 'visible',
    top: Math.round(anchor.top),
    left: Math.round(anchor.left),
    width: Math.round(anchor.width),
    height: Math.round(anchor.height),
    visibleRect: {
      top: Math.round(visible.top),
      left: Math.round(visible.left),
      right: Math.round(visible.right),
      bottom: Math.round(visible.bottom),
      width: Math.round(visible.width),
      height: Math.round(visible.height),
    },
    clipPath,
    zIndex,
  };
}
