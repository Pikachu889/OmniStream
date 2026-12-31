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
      <path d="M5 19V5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" opacity="0.55" />
      <path d="M9 16.5a5 5 0 0 1 0-9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M13 19a8 8 0 0 0 0-14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" opacity="0.7" />
      <circle cx="5" cy="19" r="1.6" fill="currentColor" />
      <circle cx="5" cy="5" r="1.1" fill="currentColor" opacity="0.7" />
    </svg>
  );
}

export function HomeIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <path d="M3.5 10.5 12 3.5l8.5 7v9a1.5 1.5 0 0 1-1.5 1.5h-4.5v-6h-5v6H5a1.5 1.5 0 0 1-1.5-1.5v-9Z" />
    </svg>
  );
}

export function LibraryIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <path d="M5 5v14M10 5v14M15 5.5l4 13.5" />
      <path d="M4 19h16" opacity="0.4" />
    </svg>
  );
}

export function SidebarIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M9.5 4.5v15" />
    </svg>
  );
}

export function QueueIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <path d="M4 6h16M4 11h10M4 16h8" />
      <path d="m16 13.5 5 3-5 3v-6Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function ListPlusIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <path d="M4 6h14M4 11h10M4 16h8" />
      <path d="M17 13v6M14 16h6" />
    </svg>
  );
}

export function PanelRightIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2" />
      <path d="M14.5 4.5v15" />
    </svg>
  );
}

export function ExpandIcon(props) {
  return (
    <svg {...svgProps} {...props} width={15} height={15}>
      <path d="M15 4h5v5M9 20H4v-5M20 4l-6 6M4 20l6-6" />
    </svg>
  );
}

export function CollapseIcon(props) {
  return (
    <svg {...svgProps} {...props} width={15} height={15}>
      <path d="M14 10h5V5M10 14H5v5M14 10l6-6M10 14l-6 6" />
    </svg>
  );
}

export function SkipBackIcon(props) {
  return (
    <svg {...svgProps} {...props} width={16} height={16}>
      <path d="M6 5v14" />
      <path d="M18 5.5 9.5 12 18 18.5V5.5Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function SkipForwardIcon(props) {
  return (
    <svg {...svgProps} {...props} width={16} height={16}>
      <path d="M18 5v14" />
      <path d="M6 5.5 14.5 12 6 18.5V5.5Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function MoreIcon(props) {
  return (
    <svg {...svgProps} {...props} width={16} height={16}>
      <circle cx="5.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <circle cx="18.5" cy="12" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function MusicIcon(props) {
  return (
    <svg {...svgProps} {...props}>
      <path d="M9 18V6l10-2v12" />
      <circle cx="6.5" cy="18" r="2.5" />
      <circle cx="16.5" cy="16" r="2.5" />
    </svg>
  );
}

export function TrashIcon(props) {
  return (
    <svg {...svgProps} {...props} width={15} height={15}>
      <path d="M4.5 7h15M9.5 4h5M7 7v12a1.5 1.5 0 0 0 1.5 1.5h7A1.5 1.5 0 0 0 17 19V7" />
    </svg>
  );
}

export function PlusIcon(props) {
  return (
    <svg {...svgProps} {...props} width={15} height={15}>
      <path d="M12 5v14M5 12h14" />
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

export function PauseIcon(props) {
  return (
    <svg {...svgProps} {...props} width={14} height={14} fill="currentColor" stroke="none">
      <path d="M6 5h4v14H6zM14 5h4v14h-4z" />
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

export function HistoryIcon(props) {
  return (
    <svg {...svgProps} {...props} width={18} height={18}>
      <path d="M4 12a8 8 0 1 0 2.4-5.7L4 8.5" />
      <path d="M4 4.5V8.5H8" />
      <path d="M12 8v4.2l2.7 1.8" />
    </svg>
  );
}

export function ReviewIcon(props) {
  return (
    <svg {...svgProps} {...props} width={18} height={18}>
      <path d="M12 3.5 5 6.2v5.4c0 4 2.8 7.4 7 8.9 4.2-1.5 7-4.9 7-8.9V6.2L12 3.5Z" />
      <path d="m8.8 12 2.1 2.1 4.4-4.4" />
    </svg>
  );
}

export function DataIcon(props) {
  return (
    <svg {...svgProps} {...props} width={18} height={18}>
      <ellipse cx="12" cy="6" rx="7" ry="3" />
      <path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6" />
      <path d="M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6" />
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

export function SignalBars() {
  return (
    <span className="signal-bars" aria-hidden="true">
      <span className="signal-bar" />
      <span className="signal-bar" />
      <span className="signal-bar" />
    </span>
  );
}

export function ArrowLeftIcon(props) {
  return (
    <svg {...svgProps} {...props} width={16} height={16}>
      <path d="m15 18-6-6 6-6" />
    </svg>
  );
}

export function ArrowRightIcon(props) {
  return (
    <svg {...svgProps} {...props} width={16} height={16}>
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

export function HeartIcon({ filled = false, ...props }) {
  return (
    <svg
      {...svgProps}
      {...props}
      width={props.width || 16}
      height={props.height || 16}
      fill={filled ? 'currentColor' : 'none'}
    >
      <path d="M12 20.25s-7.25-4.35-9.3-8.65A5.45 5.45 0 0 1 12 6.3a5.45 5.45 0 0 1 9.3 5.3c-2.05 4.3-9.3 8.65-9.3 8.65Z" />
    </svg>
  );
}

export function RepeatIcon({ mode = 'off', ...props }) {
  return (
    <svg {...svgProps} {...props} width={props.width || 15} height={props.height || 15}>
      <path d="m17 2 4 4-4 4" />
      <path d="M3 11V9a3 3 0 0 1 3-3h15" />
      <path d="m7 22-4-4 4-4" />
      <path d="M21 13v2a3 3 0 0 1-3 3H3" />
      {mode === 'one' && (
        <text x="12" y="14.5" textAnchor="middle" fontSize="8" fontWeight="700" fill="currentColor" stroke="none">
          1
        </text>
      )}
    </svg>
  );
}

export function ShuffleIcon(props) {
  return (
    <svg {...svgProps} {...props} width={props.width || 15} height={props.height || 15}>
      <path d="m18 4 3 3-3 3" />
      <path d="m18 14 3 3-3 3" />
      <path d="M3 7h3.5l10 10H21" />
      <path d="M3 17h3.5l3-3" />
      <path d="M14.5 9.5 16.5 7H21" />
    </svg>
  );
}

export function VolumeIcon({ muted = false, low = false, ...props }) {
  return (
    <svg {...svgProps} {...props} width={props.width || 16} height={16}>
      <path d="M11 5 6 9H3v6h3l5 4V5Z" />
      {muted ? (
        <path d="m16 9 5 6M21 9l-5 6" />
      ) : low ? (
        <path d="M15.5 9.5a3.5 3.5 0 0 1 0 5" />
      ) : (
        <>
          <path d="M15.5 9.5a3.5 3.5 0 0 1 0 5" />
          <path d="M18.5 6.8a7.2 7.2 0 0 1 0 10.4" />
        </>
      )}
    </svg>
  );
}

export function DriftIcon(props) {
  return (
    <svg {...svgProps} {...props} width={props.width || 16} height={16}>
      <path d="M4 7h10M4 12h16M4 17h8" />
      <circle cx="18" cy="7" r="2.2" />
      <circle cx="16" cy="17" r="2.2" />
    </svg>
  );
}

export function AlbumIcon(props) {
  return (
    <svg {...svgProps} {...props} width={props.width || 16} height={16}>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="2.5" />
    </svg>
  );
}

export function ArtistIcon(props) {
  return (
    <svg {...svgProps} {...props} width={props.width || 16} height={16}>
      <circle cx="12" cy="8.5" r="3.5" />
      <path d="M5 19.5a7 7 0 0 1 14 0" />
    </svg>
  );
}
