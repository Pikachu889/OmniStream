import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreIcon } from './Icons';
import { isTopOverlay, registerOverlay } from '../../lib/overlayStack';

const VIEWPORT_MARGIN = 8;

export default function ContextMenu({ label, items, align = 'right' }) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState(null);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const overlayId = useId();

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return undefined;
    }

    function updatePlacement() {
      const trigger = triggerRef.current;
      const menu = menuRef.current;
      if (!trigger || !menu) return;

      const tRect = trigger.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      const maxWidth = Math.max(160, vw - VIEWPORT_MARGIN * 2);

      const mRect = menu.getBoundingClientRect();
      const menuWidth = Math.min(Math.max(mRect.width || 200, 176), maxWidth);
      const naturalHeight = mRect.height || 200;

      const roomBelow = Math.max(vh - tRect.bottom - VIEWPORT_MARGIN - 4, 0);
      const roomAbove = Math.max(tRect.top - VIEWPORT_MARGIN - 4, 0);
      const openUp = naturalHeight > roomBelow && roomAbove > roomBelow;
      const availableHeight = Math.max(88, openUp ? roomAbove : roomBelow);
      const clampedHeight = Math.min(naturalHeight, availableHeight);

      let left = align === 'left' ? tRect.left : tRect.right - menuWidth;
      left = Math.min(Math.max(VIEWPORT_MARGIN, left), Math.max(VIEWPORT_MARGIN, vw - menuWidth - VIEWPORT_MARGIN));

      let top = openUp ? tRect.top - clampedHeight - 4 : tRect.bottom + 4;
      top = Math.min(Math.max(VIEWPORT_MARGIN, top), Math.max(VIEWPORT_MARGIN, vh - clampedHeight - VIEWPORT_MARGIN));

      setCoords({
        top: Math.round(top),
        left: Math.round(left),
        maxHeight: naturalHeight > availableHeight ? Math.round(availableHeight) : null,
        maxWidth: Math.round(maxWidth),
      });
    }

    updatePlacement();
    const rafId = window.requestAnimationFrame(updatePlacement);
    window.addEventListener('resize', updatePlacement);
    document.addEventListener('scroll', updatePlacement, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', updatePlacement);
      document.removeEventListener('scroll', updatePlacement, true);
    };
  }, [open, align, items.length]);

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

    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.cancelAnimationFrame(focusTimer);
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
          className="context-menu is-portaled"
          style={{
            position: 'fixed',
            top: coords ? `${coords.top}px` : '-9999px',
            left: coords ? `${coords.left}px` : '-9999px',
            zIndex: 120,
            visibility: coords ? 'visible' : 'hidden',
            maxWidth: coords ? `${coords.maxWidth}px` : undefined,
            ...(coords?.maxHeight ? { maxHeight: `${coords.maxHeight}px`, overflowY: 'auto' } : {}),
          }}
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
