export const DEFAULT_HOLD_DURATION_MS = 700;
export const DEFAULT_MOVE_TOLERANCE_PX = 12;

export function createHoldToConfirmController({
  durationMs = DEFAULT_HOLD_DURATION_MS,
  moveTolerancePx = DEFAULT_MOVE_TOLERANCE_PX,
  disabled = false,
  resetKey = '',
  onStateChange,
  onConfirm,
  onCancel,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  let state = {
    status: 'idle', // 'idle' | 'holding' | 'confirmed' | 'cancelled'
    method: null, // 'pointer' | 'keyboard' | 'explicit' | 'click' | null
    reason: null,
    suppressNextClick: false,
  };
  let isDisabled = Boolean(disabled);
  let disposed = false;
  let hasConfirmed = false;
  let currentResetKey = resetKey;
  let timerId = null;
  let activePointerId = null;
  let startX = 0;
  let startY = 0;

  function emit(patch) {
    state = { ...state, ...patch };
    onStateChange?.({ ...state });
  }

  function stopTimer() {
    if (timerId != null) {
      clearTimer(timerId);
      timerId = null;
    }
  }

  function complete(method) {
    if (disposed || isDisabled || hasConfirmed) return false;
    stopTimer();
    hasConfirmed = true;
    activePointerId = null;
    emit({ status: 'confirmed', method, reason: null });
    onConfirm?.({ method });
    return true;
  }

  function cancel(reason = 'cancelled', { clearSuppression = false } = {}) {
    const wasHolding = state.status === 'holding';
    stopTimer();
    activePointerId = null;
    if (clearSuppression) {
      state = { ...state, suppressNextClick: false };
    }
    if (!wasHolding) return false;
    emit({
      status: 'cancelled',
      reason,
      ...(clearSuppression ? { suppressNextClick: false } : {}),
    });
    onCancel?.({ reason, method: state.method });
    return true;
  }

  function startHold(method, pointerInfo = null) {
    if (disposed || isDisabled || hasConfirmed || state.status === 'holding') return false;
    stopTimer();
    if (pointerInfo) {
      activePointerId = pointerInfo.pointerId ?? null;
      startX = Number(pointerInfo.clientX) || 0;
      startY = Number(pointerInfo.clientY) || 0;
    } else {
      activePointerId = null;
    }
    emit({
      status: 'holding',
      method,
      reason: null,
      suppressNextClick: true,
    });
    timerId = setTimer(() => {
      timerId = null;
      complete(method);
    }, durationMs);
    return true;
  }

  function pointerDown(event) {
    if (disposed || isDisabled || hasConfirmed) return false;
    if (event?.button != null && event.button !== 0) return false;
    return startHold('pointer', {
      pointerId: event?.pointerId,
      clientX: event?.clientX,
      clientY: event?.clientY,
    });
  }

  function pointerMove(event) {
    if (state.status !== 'holding' || state.method !== 'pointer') return false;
    if (activePointerId != null && event?.pointerId != null && event.pointerId !== activePointerId) {
      return false;
    }
    const dx = (Number(event?.clientX) || 0) - startX;
    const dy = (Number(event?.clientY) || 0) - startY;
    if (Math.hypot(dx, dy) > moveTolerancePx) {
      return cancel('moved');
    }
    return false;
  }

  function pointerUp(event) {
    if (activePointerId != null && event?.pointerId != null && event.pointerId !== activePointerId) {
      return false;
    }
    if (state.status === 'holding' && state.method === 'pointer') {
      return cancel('pointerup');
    }
    activePointerId = null;
    return false;
  }

  function pointerCancel(event) {
    if (activePointerId != null && event?.pointerId != null && event.pointerId !== activePointerId) {
      return false;
    }
    return cancel('pointercancel');
  }

  function lostPointerCapture(event) {
    if (activePointerId != null && event?.pointerId != null && event.pointerId !== activePointerId) {
      return false;
    }
    return cancel('lostpointercapture');
  }

  function keyDown(event) {
    const key = event?.key;
    if (key === 'Escape') {
      if (state.status === 'holding') {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        return cancel('escape');
      }
      return false;
    }
    if (key !== ' ' && key !== 'Spacebar' && key !== 'Enter') return false;
    if (event?.repeat) {
      event?.preventDefault?.();
      return false;
    }
    if (disposed || isDisabled || hasConfirmed) return false;
    event?.preventDefault?.();
    if (state.status === 'holding') return false;
    return startHold('keyboard');
  }

  function keyUp(event) {
    const key = event?.key;
    if (key !== ' ' && key !== 'Spacebar' && key !== 'Enter') return false;
    if (state.status === 'holding' && state.method === 'keyboard') {
      return cancel('keyup');
    }
    return false;
  }

  function blur() {
    return cancel('blur');
  }

  function click(event) {
    if (state.suppressNextClick) {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      emit({ suppressNextClick: false });
      return false;
    }
    if (disposed || isDisabled || hasConfirmed || state.status === 'holding') return false;
    // Native screenreader / AT bare click (no preceding pointer/key hold gesture)
    return complete('click');
  }

  function confirmExplicit() {
    return complete('explicit');
  }

  function setDisabled(nextDisabled) {
    const next = Boolean(nextDisabled);
    isDisabled = next;
    if (next && state.status === 'holding') {
      cancel('disabled');
    }
  }

  function reset(nextResetKey = currentResetKey) {
    const wasHolding = state.status === 'holding';
    stopTimer();
    currentResetKey = nextResetKey;
    activePointerId = null;
    hasConfirmed = false;
    if (wasHolding) {
      onCancel?.({ reason: 'reset', method: state.method });
    }
    emit({
      status: 'idle',
      method: null,
      reason: null,
      suppressNextClick: false,
    });
  }

  function setResetKey(nextResetKey) {
    if (Object.is(nextResetKey, currentResetKey)) return false;
    reset(nextResetKey);
    return true;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (state.status === 'holding') {
      cancel('unmount', { clearSuppression: true });
    } else {
      stopTimer();
      activePointerId = null;
    }
  }

  return {
    getState: () => ({ ...state }),
    getDurationMs: () => durationMs,
    getMoveTolerancePx: () => moveTolerancePx,
    pointerDown,
    pointerMove,
    pointerUp,
    pointerCancel,
    lostPointerCapture,
    keyDown,
    keyUp,
    blur,
    click,
    confirmExplicit,
    cancel,
    setDisabled,
    setResetKey,
    reset,
    dispose,
  };
}
