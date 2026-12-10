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
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-6 text-sm text-slate-400">
        Loading unified track library...
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-xl border border-rose-900/60 bg-rose-950/30 p-6 text-sm text-rose-300">
        Failed to load tracks: {error}
      </div>
    );
  }

  if (!tracks.length) {
    return (
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-6 text-sm text-slate-400">
        No active tracks in library.
      </div>
    );
  }

  return (
    <section aria-label="Track library" className="rounded-xl border border-slate-800 bg-slate-900/60">
      <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
        <h2 className="text-sm font-semibold tracking-wide text-slate-200 uppercase">
          Unified Library ({tracks.length})
        </h2>
        <span className="text-xs text-slate-400">Click any track to resolve stream</span>
      </div>
      <div className="divide-y divide-slate-800/80">
        {tracks.map((track) => {
          const isActive = track.master_track_id === activeTrackId;
          return (
            <div
              key={track.master_track_id}
              className={`flex items-center justify-between gap-4 px-4 py-3 transition ${
                isActive ? 'bg-emerald-950/30' : 'hover:bg-slate-800/40'
              }`}
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate font-medium text-slate-100">{track.title}</span>
                  {Boolean(track.is_demo) && (
                    <span className="shrink-0 rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                      Demo
                    </span>
                  )}
                  <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[11px] text-slate-300">
                    {track.genre_name}
                  </span>
                </div>
                <div className="mt-0.5 truncate text-xs text-slate-400">
                  {track.artists || 'Unknown Artist'}
                  {track.album_title ? ` · ${track.album_title}` : ''}
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-4">
                <span className="hidden text-xs text-slate-400 sm:inline">
                  {track.available_sources ?? 0} source(s)
                </span>
                <span className="w-10 text-right font-mono text-xs text-slate-400">
                  {formatDuration(track.duration_seconds)}
                </span>
                <button
                  type="button"
                  onClick={() => onPlayTrack(track)}
                  className="rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500 focus:outline-none focus:ring-2 focus:ring-emerald-400"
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
