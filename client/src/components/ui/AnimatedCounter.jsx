import { useEffect, useRef, useState } from 'react';
import { useReducedMotion } from 'motion/react';
import { formatCount } from '../../lib/format';
import { resolveCounterTransition } from '../../lib/counterMotion';

const COUNTER_DURATION_MS = 180;

export default function AnimatedCounter({ value, format = formatCount, className = '' }) {
  const reduceMotion = useReducedMotion();
  const formatted = format(value);
  const mountedRef = useRef(false);
  const prevValueRef = useRef(value);
  const prevFormattedRef = useRef(formatted);
  const timerRef = useRef(0);
  const [transition, setTransition] = useState(null); // { prevText, direction, seq }
  const seqRef = useRef(0);

  useEffect(() => {
    const decision = resolveCounterTransition({
      prevValue: prevValueRef.current,
      nextValue: value,
      hasMounted: mountedRef.current,
      reduceMotion,
    });
    const prevText = prevFormattedRef.current;

    mountedRef.current = true;
    prevValueRef.current = value;
    prevFormattedRef.current = formatted;

    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = 0;
    }

    if (!decision.animate || prevText === formatted) {
      setTransition(null);
      return undefined;
    }

    const seq = ++seqRef.current;
    setTransition({ prevText, direction: decision.direction, seq });
    timerRef.current = window.setTimeout(() => {
      setTransition((current) => (current?.seq === seq ? null : current));
      timerRef.current = 0;
    }, COUNTER_DURATION_MS + 40);

    return () => {
      if (timerRef.current) {
        window.clearTimeout(timerRef.current);
        timerRef.current = 0;
      }
    };
  }, [value, formatted, reduceMotion]);

  if (reduceMotion) {
    return <span className={`animated-counter tabular ${className}`.trim()}>{formatted}</span>;
  }

  const sizerText =
    transition && transition.prevText.length > formatted.length
      ? transition.prevText
      : formatted;
  const dirClass = transition ? (transition.direction === 'down' ? 'is-down' : 'is-up') : '';

  return (
    <span className={`animated-counter tabular ${className}`.trim()}>
      <span className="animated-counter-sizer" aria-hidden="true">
        {sizerText}
      </span>
      {transition && (
        <span
          key={`out-${transition.seq}`}
          className={`animated-counter-ghost ${dirClass}`}
          aria-hidden="true"
        >
          {transition.prevText}
        </span>
      )}
      <span
        key={transition ? `in-${transition.seq}` : 'steady'}
        className={`animated-counter-value ${transition ? `is-rolling ${dirClass}` : ''}`.trim()}
      >
        {formatted}
      </span>
    </span>
  );
}
