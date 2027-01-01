function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

export function computeContextMenuPlacement({
  triggerRect,
  menuWidth = 200,
  menuHeight = 200,
  viewportWidth = 1024,
  viewportHeight = 768,
  align = 'right',
  margin = 8,
  gap = 4,
} = {}) {
  const safeVW = Math.max(1, Number(viewportWidth) || 1);
  const safeVH = Math.max(1, Number(viewportHeight) || 1);
  const safeMargin = Math.max(0, Number(margin) || 0);
  const safeGap = Math.max(0, Number(gap) || 0);

  const rect = {
    top: Number(triggerRect?.top) || 0,
    right: Number(triggerRect?.right) || 0,
    bottom: Number(triggerRect?.bottom) || 0,
    left: Number(triggerRect?.left) || 0,
    width: triggerRect?.width != null
      ? Number(triggerRect.width) || 0
      : (Number(triggerRect?.right) || 0) - (Number(triggerRect?.left) || 0),
  };

  const maxWidth = Math.max(48, safeVW - safeMargin * 2);
  const preferredMinWidth = Math.min(176, maxWidth);
  const effectiveWidth = Math.min(
    Math.max(Number(menuWidth) || 200, preferredMinWidth),
    maxWidth
  );
  const naturalHeight = Math.max(1, Number(menuHeight) || 200);

  const maxViewportHeight = Math.max(48, safeVH - safeMargin * 2);
  const roomBelow = Math.max(safeVH - rect.bottom - safeMargin - safeGap, 0);
  const roomAbove = Math.max(rect.top - safeMargin - safeGap, 0);
  const openUp = naturalHeight > roomBelow && roomAbove > roomBelow;

  const sideRoom = openUp ? roomAbove : roomBelow;
  const availableHeight = sideRoom >= 48
    ? Math.min(sideRoom, maxViewportHeight)
    : maxViewportHeight;
  const clampedHeight = Math.min(naturalHeight, availableHeight);

  let left = align === 'left' ? rect.left : rect.right - effectiveWidth;
  left = clamp(left, safeMargin, Math.max(safeMargin, safeVW - effectiveWidth - safeMargin));

  let top = openUp ? rect.top - clampedHeight - safeGap : rect.bottom + safeGap;
  top = clamp(top, safeMargin, Math.max(safeMargin, safeVH - clampedHeight - safeMargin));

  const roundedLeft = Math.round(left);
  const roundedTop = Math.round(top);
  const roundedWidth = Math.round(effectiveWidth);
  const roundedClampedHeight = Math.round(clampedHeight);

  const triggerCenterX = rect.left + rect.width / 2;
  const triggerAnchorY = openUp ? rect.top : rect.bottom;
  const originX = Math.round(clamp(triggerCenterX - roundedLeft, 0, Math.max(0, roundedWidth)));
  const originY = Math.round(clamp(triggerAnchorY - roundedTop, 0, Math.max(0, roundedClampedHeight)));

  return {
    top: roundedTop,
    left: roundedLeft,
    maxWidth: Math.round(maxWidth),
    maxHeight: naturalHeight > availableHeight ? Math.round(availableHeight) : null,
    openUp,
    originX,
    originY,
    transformOrigin: `${originX}px ${originY}px`,
  };
}
