const svgProps = {
  width: 18,
  height: 18,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': 'true',
  focusable: 'false',
};

export function SignalMark({ size = 24, className = '' }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <path d="M5 19V5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" opacity="0.55" />
      <path d="M9 16.5a5 5 0 0 1 0-9" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
      <path d="M13 19a8 8 0 0 0 0-14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" opacity="0.7" />
      <circle cx="5" cy="19" r="1.6" fill="currentColor" />
      <circle cx="5" cy="5" r="1.1" fill="currentColor" opacity="0.7" />
    </svg>
  );
}

export function SearchIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m20 20-3.6-3.6" />
    </svg>
  );
}

export function PlayIcon(props) {
  return (
    <svg {...svgProps} {...props} width={14} height={14} fill="currentColor" stroke="none">
      <path d="M8 5.4v13.2L19 12 8 5.4Z" />
    </svg>
  );
}

export function CloseIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <path d="m6 6 12 12M18 6 6 18" />
    </svg>
  );
}

export function CheckIcon(props) {
  return (
    <svg {...svgProps} {...props} width={14} height={14}>
      <path d="m4 12.5 5 5L20 6.5" />
    </svg>
  );
}

export function UploadIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <path d="M12 16V4" />
      <path d="m7.5 8.5 4.5-4.5 4.5 4.5" />
      <path d="M5 15.5v3A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5v-3" />
    </svg>
  );
}

export function BlendIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <circle cx="6" cy="7" r="2.4" />
      <circle cx="18" cy="7" r="2.4" />
      <circle cx="12" cy="17.5" r="2.4" />
      <path d="m7.8 8.8 2.6 6.1M16.2 8.8l-2.6 6.1M8.4 7h7.2" />
    </svg>
  );
}

export function SyncIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <path d="M20 7.5A8 8 0 0 0 5.2 7.1L3.5 9" />
      <path d="M3.5 4.5V9H8" />
      <path d="M4 16.5a8 8 0 0 0 14.8.4l1.7-1.9" />
      <path d="M20.5 19.5V15H16" />
    </svg>
  );
}

export function ChevronIcon(props) {
  return (
    <svg {...svgProps} {...props} width={14} height={14}>
      <path d="m9 5 7 7-7 7" />
    </svg>
  );
}

export function ExternalIcon(props) {
  return (
    <svg {...svgProps} {...props} width={13} height={13}>
      <path d="M14 4h6v6" />
      <path d="M20 4 11 13" />
      <path d="M18 14v4.5A1.5 1.5 0 0 1 16.5 20h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10" />
    </svg>
  );
}

export function RefreshIcon(props) {
  return (
    <svg {...svgProps} {...props} width={15} height={15}>
      <path d="M20 5v5h-5" />
      <path d="M19.4 10a7.5 7.5 0 1 0 .1 4" />
    </svg>
  );
}

export function SparkIcon(props) {
  return (
    <svg {...svgProps} {...props} width={15} height={15}>
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

export function AlertIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <path d="M12 8v5" />
      <path d="M12 16.5v.01" />
      <circle cx="12" cy="12" r="8.5" />
    </svg>
  );
}

export function EyeIcon({ hidden = false, ...props }) {
  return (
    <svg {...svgProps} {...props} width={15} height={15}>
      <path d="M2.5 12S6 5.8 12 5.8 21.5 12 21.5 12 18 18.2 12 18.2 2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.6" />
      {hidden && <path d="M4 4 20 20" />}
    </svg>
  );
}
