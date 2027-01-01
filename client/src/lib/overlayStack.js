const overlayStack = [];
const overlayListeners = new Set();
let nextOverlaySeq = 1;
let bodyLockCount = 0;
let savedBodyOverflow = '';

function notifyOverlayListeners() {
  const size = overlayStack.length;
  for (const listener of Array.from(overlayListeners)) {
    try {
      listener(size);
    } catch {
      // Listener errors must never break overlay stack bookkeeping.
    }
  }
}

export function subscribeOverlayStack(listener) {
  if (typeof listener !== 'function') return () => {};
  overlayListeners.add(listener);
  return () => {
    overlayListeners.delete(listener);
  };
}

export function registerOverlay(id) {
  const token = id || `overlay-${nextOverlaySeq++}`;
  if (!overlayStack.includes(token)) {
    overlayStack.push(token);
    notifyOverlayListeners();
  }
  return () => {
    const idx = overlayStack.lastIndexOf(token);
    if (idx >= 0) {
      overlayStack.splice(idx, 1);
      notifyOverlayListeners();
    }
  };
}

export function isTopOverlay(id) {
  if (!id || overlayStack.length === 0) return false;
  return overlayStack[overlayStack.length - 1] === id;
}

export function getTopOverlayId() {
  return overlayStack.length > 0 ? overlayStack[overlayStack.length - 1] : null;
}

export function getOverlayStackSize() {
  return overlayStack.length;
}

export function acquireBodyScrollLock(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc?.body) return () => {};
  if (bodyLockCount === 0) {
    savedBodyOverflow = doc.body.style.overflow;
    doc.body.style.overflow = 'hidden';
  }
  bodyLockCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    bodyLockCount = Math.max(0, bodyLockCount - 1);
    if (bodyLockCount === 0 && doc?.body) {
      doc.body.style.overflow = savedBodyOverflow;
      savedBodyOverflow = '';
    }
  };
}

export function releaseBodyScrollLock(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc?.body) return;
  bodyLockCount = Math.max(0, bodyLockCount - 1);
  if (bodyLockCount === 0) {
    doc.body.style.overflow = savedBodyOverflow;
    savedBodyOverflow = '';
  }
}

export function getBodyScrollLockCount() {
  return bodyLockCount;
}

export function resetOverlayStackForTests() {
  overlayStack.length = 0;
  bodyLockCount = 0;
  savedBodyOverflow = '';
  notifyOverlayListeners();
}
