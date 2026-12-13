function formatDuration(seconds) {
  const mins = Math.floor((seconds || 0) / 60);
  const secs = String((seconds || 0) % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

export default function TrackList({
  tracks,
  loading,
  error,
  activeTrackId,
  onPlayTrack,
}) {
  if (loading) {
    return (
      <div className="surface rounded-lg p-6 text-sm text-muted">
        Loading unified track library...
      </div>
    );
  }

  if (error) {
    return (
      <div className="surface rounded-lg p-6 text-sm text-rose-400 border border-rose-500/30">
        Failed to load tracks: {error}
      </div>
    );
  }

  if (!tracks.length) {
    return (
      <div className="surface rounded-lg p-6 text-sm text-muted">
        No active tracks in library.
      </div>
    );
  }

  return (
    <section aria-label="Track library" className="surface rounded-lg">
      <div className="flex items-center justify-between border-b border-border-subtle/60 px-4 py-3">
        <h2 className="text-sm font-medium text-primary">
          Unified Library ({tracks.length})
        </h2>
        <span className="hidden text-xs text-muted sm:inline">Resolve source</span>
      </div>
      <div className="divide-y divide-border-subtle/40">
        {tracks.map((track) => {
          const isActive = track.master_track_id === activeTrackId;
          return (
            <div
              key={track.master_track_id}
              className={`relative row-base px-3 sm:px-4 ${
                isActive ? 'row-active' : 'row-hover'
              }`}
            >
              {isActive && (
                <span
                  aria-hidden="true"
                  className="absolute left-0 top-1/2 h-7 w-0.5 -translate-y-1/2 rounded-r bg-signal-cyan"
                />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate font-medium text-primary">{track.title}</span>
                  {Boolean(track.is_demo) && (
                    <span className="badge badge-demo shrink-0">Demo</span>
                  )}
                  {track.genre_name && (
                    <span className="badge badge-source shrink-0">{track.genre_name}</span>
                  )}
                </div>
                <div className="mt-0.5 truncate text-xs text-muted">
                  {track.artists || 'Unknown Artist'}
                  {track.album_title ? ` · ${track.album_title}` : ''}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-2 sm:gap-4">
                <span className="hidden text-xs text-muted md:inline">
                  {track.available_sources ?? 0} source(s)
                </span>
                <span className="hidden w-10 text-right font-mono text-xs text-muted sm:inline">
                  {formatDuration(track.duration_seconds)}
                </span>
                <button
                  type="button"
                  onClick={() => onPlayTrack(track)}
                  className="btn-primary min-h-8 px-2.5 text-xs sm:px-3"
                >
                  {isActive ? 'Playing' : 'Play'}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
