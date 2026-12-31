import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MoreIcon } from './Icons';

export default function ContextMenu({ label, items, align = 'right' }) {
  const [open, setOpen] = useState(false);
  const [opensUpward, setOpensUpward] = useState(false);
  const [menuMaxHeight, setMenuMaxHeight] = useState(null);
  const [horizontalShift, setHorizontalShift] = useState(0);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);

  useLayoutEffect(() => {
    if (!open) {
      setOpensUpward(false);
      setMenuMaxHeight(null);
      setHorizontalShift(0);
      return undefined;
    }

    function updatePlacement() {
      const root = rootRef.current;
      const menu = menuRef.current;
      if (!root || !menu) return;

      const triggerRect = root.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      let clipTop = 0;
      let clipBottom = document.documentElement.clientHeight;
      let ancestor = root.parentElement;

      while (ancestor && ancestor !== document.body) {
        const overflowY = window.getComputedStyle(ancestor).overflowY;
        if (/(auto|scroll|hidden|clip)/.test(overflowY)) {
          const rect = ancestor.getBoundingClientRect();
          clipTop = Math.max(clipTop, rect.top);
          clipBottom = Math.min(clipBottom, rect.bottom);
        }
        ancestor = ancestor.parentElement;
      }

      const roomBelow = Math.max(clipBottom - triggerRect.bottom - 8, 0);
      const roomAbove = Math.max(triggerRect.top - clipTop - 8, 0);
      const upward = menuRect.height > roomBelow && roomAbove > roomBelow;
      const availableRoom = upward ? roomAbove : roomBelow;

      // Clamp horizontally inside viewport for narrow mobile screens (e.g. 320px).
      const vw = document.documentElement.clientWidth;
      let shift = 0;
      if (menuRect.left < 8) {
        shift = 8 - menuRect.left;
      } else if (menuRect.right > vw - 8) {
        shift = (vw - 8) - menuRect.right;
      }

      setOpensUpward(upward);
      setMenuMaxHeight(menuRect.height > availableRoom ? Math.max(80, availableRoom) : null);
      setHorizontalShift(shift);
    }

    updatePlacement();
    window.addEventListener('resize', updatePlacement);
    document.addEventListener('scroll', updatePlacement, true);
    return () => {
      window.removeEventListener('resize', updatePlacement);
      document.removeEventListener('scroll', updatePlacement, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;

    const buttons = Array.from(menuRef.current?.querySelectorAll('[role="menuitem"]:not([disabled])') || []);
    buttons[0]?.focus();

    function handleOutside(event) {
      if (rootRef.current && !rootRef.current.contains(event.target)) {
        setOpen(false);
      }
    }

    function handleKeyDown(event) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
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
        setOpen(false);
      }
    }

    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [open]);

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

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={label}
          className={`context-menu ${align === 'left' ? 'is-left' : 'is-right'} ${opensUpward ? 'is-up' : ''}`.trim()}
          style={{
            ...(menuMaxHeight ? { maxHeight: `${menuMaxHeight}px`, overflowY: 'auto' } : {}),
            ...(horizontalShift ? { transform: `translateX(${horizontalShift}px)` } : {}),
          }}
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
                item.onSelect?.();
              }}
            >
              {item.icon && <span className="context-menu-icon" aria-hidden="true">{item.icon}</span>}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
