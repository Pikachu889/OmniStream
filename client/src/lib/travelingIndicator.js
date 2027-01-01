export function measureIndicatorRect(containerEl, activeEl) {
  if (!containerEl || !activeEl) return null;

  let left = 0;
  let top = 0;
  let width = 0;
  let height = 0;

  const offsetParent = activeEl.offsetParent;
  const hasOffsetMetrics =
    typeof activeEl.offsetWidth === 'number' &&
    typeof activeEl.offsetHeight === 'number' &&
    typeof activeEl.offsetLeft === 'number' &&
    typeof activeEl.offsetTop === 'number';

  if (hasOffsetMetrics && offsetParent === containerEl) {
    left = activeEl.offsetLeft;
    top = activeEl.offsetTop;
    width = activeEl.offsetWidth;
    height = activeEl.offsetHeight;
  } else if (
    typeof containerEl.getBoundingClientRect === 'function' &&
    typeof activeEl.getBoundingClientRect === 'function'
  ) {
    const containerRect = containerEl.getBoundingClientRect();
    const activeRect = activeEl.getBoundingClientRect();
    const scrollLeft = Number(containerEl.scrollLeft) || 0;
    const scrollTop = Number(containerEl.scrollTop) || 0;
    left = activeRect.left - containerRect.left + scrollLeft;
    top = activeRect.top - containerRect.top + scrollTop;
    width = activeRect.width;
    height = activeRect.height;
  } else if (hasOffsetMetrics) {
    left = activeEl.offsetLeft;
    top = activeEl.offsetTop;
    width = activeEl.offsetWidth;
    height = activeEl.offsetHeight;
  } else {
    return null;
  }

  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null;
  }

  return {
    left: Math.round(left * 100) / 100,
    top: Math.round(top * 100) / 100,
    width: Math.round(width * 100) / 100,
    height: Math.round(height * 100) / 100,
  };
}

export function shouldAnimateIndicator({
  prevKey,
  nextKey,
  hasMeasured,
  reduceMotion,
  reason,
} = {}) {
  if (!hasMeasured || reduceMotion) return false;
  if (reason !== 'selection') return false;
  if (prevKey == null || nextKey == null) return false;
  return String(prevKey) !== String(nextKey);
}
