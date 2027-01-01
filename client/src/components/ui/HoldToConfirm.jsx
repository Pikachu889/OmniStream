import { useEffect, useId, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import {
  createHoldToConfirmController,
  DEFAULT_HOLD_DURATION_MS,
  DEFAULT_MOVE_TOLERANCE_PX,
} from '../../lib/holdToConfirm';
import {
  getOverlayStackSize,
  isTopOverlay,
  registerOverlay,
} from '../../lib/overlayStack';

export default function HoldToConfirm({
  holdLabel = 'Hold to disconnect',
  holdingLabel = 'Keep holding…',
  confirmingLabel = 'Disconnecting…',
  explicitLabel = 'Confirm without holding',
  cancelLabel = 'Cancel',
  instructions = 'Press and hold for 0.7 seconds, press and hold Space or Enter, or choose Confirm without holding.',
  durationMs = DEFAULT_HOLD_DURATION_MS,
  moveTolerancePx = DEFAULT_MOVE_TOLERANCE_PX,
  disabled = false,
  confirming = false,
  resetKey = '',
  className = '',
  buttonClassName = 'btn btn-danger btn-sm',
  autoFocusHold = false,
  onConfirm,
  onDismiss,
}) {
  const reduceMotion = useReducedMotion();
  const hintId = useId();
  const holdOverlayId = useId();
  const holdBtnRef = useRef(null);
  const onConfirmRef = useRef(onConfirm);
  const onDismissRef = useRef(onDismiss);
  const isDisabled = disabled || confirming;

  onConfirmRef.current = onConfirm;
  onDismissRef.current = onDismiss;

  const [holdState, setHoldState] = useState({
    status: 'idle',
    method: null,
    reason: null,
    suppressNextClick: false,
  });

  const controllerRef = useRef(null);
  if (!controllerRef.current) {
    controllerRef.current = createHoldToConfirmController({
      durationMs,
      moveTolerancePx,
      disabled: isDisabled,
      resetKey,
      onStateChange: (next) => setHoldState(next),
      onConfirm: (meta) => onConfirmRef.current?.(meta),
    });
  }

  useEffect(() => {
    controllerRef.current?.setDisabled(isDisabled);
  }, [isDisabled]);

  useEffect(() => {
    controllerRef.current?.setResetKey(resetKey);
  }, [resetKey]);

  useEffect(() => {
    if (autoFocusHold) {
      holdBtnRef.current?.focus?.();
    }
  }, [autoFocusHold]);

  useEffect(() => () => {
    controllerRef.current?.dispose();
  }, []);

  const isHolding = holdState.status === 'holding';

  useEffect(() => {
    if (!isHolding) return undefined;

    const unregister = registerOverlay(holdOverlayId);

    function handleHoldKeyDown(event) {
      if (event.key !== 'Escape') return;
      if (!isTopOverlay(holdOverlayId)) return;
      event.preventDefault();
      event.stopPropagation();
      controllerRef.current?.cancel('escape');
    }

    document.addEventListener('keydown', handleHoldKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleHoldKeyDown, true);
      unregister();
    };
  }, [isHolding, holdOverlayId]);

  const statusMessage = confirming
    ? confirmingLabel
    : isHolding
      ? 'Holding to confirm. Release early or press Escape to cancel.'
      : holdState.status === 'cancelled'
        ? 'Hold cancelled. Provider remains connected.'
        : '';

  function releaseCapture(event) {
    if (event?.pointerId == null) return;
    try {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    } catch {
      // Ignore release races
    }
  }

  function handleContainerKeyDown(event) {
    if (event.key !== 'Escape') return;
    if (isHolding) {
      if (!isTopOverlay(holdOverlayId)) return;
      controllerRef.current?.keyDown(event);
      return;
    }
    if (getOverlayStackSize() > 0) return;
    event.preventDefault();
    event.stopPropagation();
    onDismissRef.current?.();
  }

  return (
    <div
      className={`hold-confirm ${isHolding ? 'is-holding' : ''} ${reduceMotion ? 'is-reduced-motion' : ''} ${className}`.trim()}
      onKeyDown={handleContainerKeyDown}
    >
      <div className="hold-confirm-controls">
        <button
          ref={holdBtnRef}
          type="button"
          className={`${buttonClassName} hold-confirm-btn ${isHolding ? 'is-holding' : ''}`.trim()}
          disabled={isDisabled}
          aria-describedby={hintId}
          aria-busy={confirming || undefined}
          onPointerDown={(event) => {
            if (isDisabled) return;
            const started = controllerRef.current?.pointerDown(event);
            if (started && event.pointerId != null) {
              try {
                event.currentTarget.setPointerCapture?.(event.pointerId);
              } catch {
                // Pointer capture unavailable in some environments
              }
            }
          }}
          onPointerMove={(event) => controllerRef.current?.pointerMove(event)}
          onPointerUp={(event) => {
            releaseCapture(event);
            controllerRef.current?.pointerUp(event);
          }}
          onPointerCancel={(event) => {
            releaseCapture(event);
            controllerRef.current?.pointerCancel(event);
          }}
          onLostPointerCapture={(event) => controllerRef.current?.lostPointerCapture(event)}
          onKeyDown={(event) => controllerRef.current?.keyDown(event)}
          onKeyUp={(event) => controllerRef.current?.keyUp(event)}
          onBlur={() => controllerRef.current?.blur()}
          onClick={(event) => controllerRef.current?.click(event)}
        >
          <span className="hold-confirm-label">
            {confirming ? confirmingLabel : isHolding ? holdingLabel : holdLabel}
          </span>
          <span
            className={`hold-confirm-progress ${isHolding || confirming ? 'is-active' : ''}`.trim()}
            aria-hidden="true"
            style={
              isHolding && !reduceMotion
                ? { transitionDuration: `${durationMs}ms` }
                : undefined
            }
          />
        </button>

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={isDisabled}
          onClick={() => controllerRef.current?.confirmExplicit()}
        >
          {explicitLabel}
        </button>

        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={confirming}
          onClick={() => {
            controllerRef.current?.cancel('dismissed', { clearSuppression: true });
            onDismissRef.current?.();
          }}
        >
          {cancelLabel}
        </button>
      </div>

      <p id={hintId} className="field-hint hold-confirm-hint">
        {instructions}
      </p>

      <p className="field-hint hold-confirm-status" role="status" aria-live="polite">
        {statusMessage}
      </p>
    </div>
  );
}
