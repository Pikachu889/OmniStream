export default function SignalLoader({ label = 'Resolving a source', compact = false }) {
  const size = compact ? 18 : 24;
  return (
    <span
      className={`signal-loader ${compact ? 'is-compact' : ''}`.trim()}
      role="status"
      aria-live="polite"
    >
      <svg
        className="signal-loader-mark"
        viewBox="0 0 32 32"
        width={size}
        height={size}
        aria-hidden="true"
        focusable="false"
      >
        <circle className="signal-loader-orbit" cx="16" cy="16" r="12.5" />
        <path className="signal-loader-sweep" d="M16 5.5a10.5 10.5 0 0 1 10.5 10.5" />
        <circle className="signal-loader-core" cx="16" cy="16" r="2.4" />
      </svg>
      <span className="signal-loader-label">{label}</span>
    </span>
  );
}
