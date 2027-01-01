import { useEffect, useId, useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import { deriveAccordionPanelState } from '../../lib/accordionMotion';
import { ChevronIcon } from './Icons';

export default function DisclosureAccordion({
  title,
  badge = null,
  headerAction = null,
  defaultOpen = false,
  className = '',
  children,
}) {
  const reduceMotion = useReducedMotion();
  const [isOpen, setIsOpen] = useState(Boolean(defaultOpen));
  const [isVisible, setIsVisible] = useState(Boolean(defaultOpen));
  const triggerId = useId();
  const panelId = useId();

  useEffect(() => {
    if (isOpen) {
      setIsVisible(true);
    } else if (reduceMotion) {
      setIsVisible(false);
    }
  }, [isOpen, reduceMotion]);

  const panelState = deriveAccordionPanelState({ isOpen, reduceMotion });

  function handleToggle() {
    setIsOpen((prev) => {
      const next = !prev;
      if (next) setIsVisible(true);
      else if (reduceMotion) setIsVisible(false);
      return next;
    });
  }

  return (
    <div className={`disclosure-accordion ${isOpen ? 'is-open' : ''} ${className}`.trim()}>
      <div className="disclosure-accordion-head">
        <button
          type="button"
          id={triggerId}
          className="disclosure-accordion-trigger"
          aria-expanded={isOpen}
          aria-controls={panelId}
          onClick={handleToggle}
        >
          <span className="disclosure-accordion-title-wrap">
            <span className="disclosure-accordion-title">{title}</span>
            {badge != null && badge !== '' && (
              <span className="badge badge-muted tabular">{badge}</span>
            )}
          </span>
          <ChevronIcon className={`disclosure-accordion-chevron${isOpen ? ' is-open' : ''}`} />
        </button>
        {headerAction && (
          <div className="disclosure-accordion-action">{headerAction}</div>
        )}
      </div>

      <motion.div
        id={panelId}
        role="region"
        aria-labelledby={triggerId}
        initial={false}
        animate={{
          height: panelState.targetHeight,
          opacity: panelState.targetOpacity,
        }}
        transition={
          reduceMotion
            ? { duration: 0 }
            : { duration: panelState.duration, ease: [0.22, 1, 0.36, 1] }
        }
        style={{
          overflow: 'hidden',
          visibility: isVisible ? 'visible' : 'hidden',
        }}
        inert={panelState.inert}
        aria-hidden={panelState.ariaHidden}
        onAnimationComplete={() => {
          if (!isOpen) setIsVisible(false);
        }}
      >
        <div className="disclosure-accordion-body">{children}</div>
      </motion.div>
    </div>
  );
}
