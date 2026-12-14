import { useEffect, useRef, useState } from 'react';
import { MoreIcon } from './Icons';

export default function ContextMenu({ label, items, align = 'right' }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);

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
          className={`context-menu ${align === 'left' ? 'is-left' : 'is-right'}`}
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
