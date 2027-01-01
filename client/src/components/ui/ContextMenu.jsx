import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useReducedMotion } from 'motion/react';
import { MoreIcon } from './Icons';
import { isTopOverlay, registerOverlay } from '../../lib/overlayStack';
import { computeContextMenuPlacement } from '../../lib/contextMenuPosition';

const VIEWPORT_MARGIN = 8;

export default function ContextMenu({ label, items, align = 'right' }) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState(null);
  const [entering, setEntering] = useState(false);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const hasEnteredRef = useRef(false);
  const overlayId = useId();
  const reduceMotion = useReducedMotion();

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      setEntering(false);
      hasEnteredRef.current = false;
      return undefined;
    }

    function updatePlacement() {
      const trigger = triggerRef.current;
      const menu = menuRef.current;
      if (!trigger || !menu) return;

      const tRect = trigger.getBoundingClientRect();
      const vw = window.visualViewport?.width || document.documentElement.clientWidth;
      const vh = window.visualViewport?.height || document.documentElement.clientHeight;
      const mRect = menu.getBoundingClientRect();

      const placement = computeContextMenuPlacement({
        triggerRect: tRect,
        menuWidth: menu.offsetWidth || mRect.width || 200,
        menuHeight: menu.offsetHeight || mRect.height || 200,
        viewportWidth: vw,
        viewportHeight: vh,
        align,
        margin: VIEWPORT_MARGIN,
        gap: 4,
      });

      setCoords(placement);
      if (!hasEnteredRef.current) {
        hasEnteredRef.current = true;
        if (!reduceMotion) {
          setEntering(true);
        }
      }
    }

    updatePlacement();
    const rafId = window.requestAnimationFrame(updatePlacement);
    const visualViewport = window.visualViewport;
    window.addEventListener('resize', updatePlacement);
    visualViewport?.addEventListener('resize', updatePlacement);
    document.addEventListener('scroll', updatePlacement, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updatePlacement);
      visualViewport?.removeEventListener('resize', updatePlacement);
      document.removeEventListener('scroll', updatePlacement, true);
    };
  }, [open, align, items.length, reduceMotion]);

  useEffect(() => {
    if (!entering) return undefined;
    const timer = window.setTimeout(() => setEntering(false), 110);
    return () => window.clearTimeout(timer);
  }, [entering]);

  useEffect(() => {
    if (!open) return undefined;

    const unregister = registerOverlay(overlayId);
    const getButtons = () => Array.from(menuRef.current?.querySelectorAll('[role="menuitem"]:not([disabled])') || []);
    const focusTimer = window.requestAnimationFrame(() => {
      getButtons()[0]?.focus();
    });

    function closeAndRestore() {
      setOpen(false);
      triggerRef.current?.focus();
    }

    function handleOutside(event) {
      if (
        rootRef.current?.contains(event.target) ||
        menuRef.current?.contains(event.target)
      ) {
        return;
      }
      setOpen(false);
    }

    function handleKeyDown(event) {
      if (!isTopOverlay(overlayId)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeAndRestore();
        return;
      }
      const buttons = getButtons();
      if (!buttons.length) return;
      const currentIdx = buttons.indexOf(document.activeElement);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        buttons[(currentIdx + 1) % buttons.length]?.focus();
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        buttons[(currentIdx - 1 + buttons.length) % buttons.length]?.focus();
      } else if (event.key === 'Home') {
        event.preventDefault();
        buttons[0]?.focus();
      } else if (event.key === 'End') {
        event.preventDefault();
        buttons[buttons.length - 1]?.focus();
      } else if (event.key === 'Tab') {
        closeAndRestore();
      }
    }

    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKeyDown, true);
      unregister();
    };
  }, [open, overlayId]);

  const portalTarget = typeof document !== 'undefined' ? document.body : null;

  return (
    <div ref={rootRef} className="context-menu-root">
      <button
        ref={triggerRef}
        type="button"
        className="icon-btn icon-btn-sm context-menu-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((prev) => !prev);
        }}
      >
        <MoreIcon />
      </button>

      {open && portalTarget && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={label}
          className={`context-menu is-portaled ${entering && !reduceMotion ? 'is-entering' : ''}`.trim()}
          style={{
            position: 'fixed',
            top: coords ? `${coords.top}px` : '-9999px',
            left: coords ? `${coords.left}px` : '-9999px',
            zIndex: 120,
            visibility: coords ? 'visible' : 'hidden',
            transformOrigin: coords ? coords.transformOrigin : undefined,
            maxWidth: coords ? `${coords.maxWidth}px` : undefined,
            ...(coords?.maxHeight ? { maxHeight: `${coords.maxHeight}px`, overflowY: 'auto' } : {}),
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              className={`context-menu-item ${item.danger ? 'is-danger' : ''}`.trim()}
              onClick={() => {
                setOpen(false);
                triggerRef.current?.focus();
                item.onSelect?.();
              }}
            >
              {item.icon && <span className="context-menu-icon" aria-hidden="true">{item.icon}</span>}
              <span>{item.label}</span>
            </button>
          ))}
        </div>,
        portalTarget
      )}
    </div>
  );
}
